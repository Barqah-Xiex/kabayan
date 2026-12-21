import path from 'node:path';
import { projectDir, projectBackend } from '../tools/workspace.js';

// Project context discovery - same idea as Codex (AGENTS.md), Claude Code
// (CLAUDE.md + .claude/skills), Copilot (.github/copilot-instructions.md),
// Devin (.devin/skills), Cursor (.cursorrules / .cursor/rules).
// Scans the user's project root once per run and injects what it finds into
// the system prompt. Project skills are listed with their SKILL.md path so
// the agent can load full content on demand via read_file.
// Works on both local and SSH (remote) workspace backends.

const INSTRUCTION_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.windsurfrules',
  '.github/copilot-instructions.md',
  '.github/instructions.md',
];

const SKILL_DIRS = [
  '.devin/skills',
  '.claude/skills',
  '.agents/skills',
  '.cursor/skills',
  '.github/skills',
];

const MAX_FILE_BYTES = 20 * 1024;
const MAX_TOTAL_BYTES = 30 * 1024;
const cache = new Map(); // userId -> { at, value }
const CACHE_MS = 60_000;

function parseFrontmatter(raw) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { meta, body: m[2] };
}

async function readCapped(backend, abs) {
  try {
    const st = await backend.stat(abs);
    if (!st?.file || st.size > MAX_FILE_BYTES) return null;
    return await backend.readFile(abs);
  } catch { return null; }
}

export async function discoverProjectContext(userId) {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const value = { instructions: [], skills: [], root: null, backend: null };
  try {
    const backend = await projectBackend(userId);
    value.backend = backend.kind || null;
    value.root = await projectDir(userId);
    const abs = rel => path.posix.join(backend.root, rel);
    let budget = MAX_TOTAL_BYTES;

    for (const rel of INSTRUCTION_FILES) {
      if (budget <= 0) break;
      const raw = await readCapped(backend, abs(rel));
      if (raw == null) continue;
      const slice = raw.slice(0, budget);
      budget -= slice.length;
      value.instructions.push({ path: rel, content: slice });
    }

    for (const dirRel of SKILL_DIRS) {
      const entries = await backend.readdir(abs(dirRel));
      for (const e of entries) {
        if (!e.dir) continue;
        const skillMd = abs(path.posix.join(dirRel, e.name, 'SKILL.md'));
        const raw = await readCapped(backend, skillMd);
        if (raw == null) continue;
        const { meta, body } = parseFrontmatter(raw);
        const description = meta.description
          || body.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#'))?.slice(0, 200)
          || '';
        value.skills.push({
          name: meta.name || e.name,
          description,
          path: path.posix.join(dirRel, e.name, 'SKILL.md'),
        });
      }
    }
  } catch { /* no project context */ }

  cache.set(userId, { at: Date.now(), value });
  return value;
}

export async function getProjectSkill(userId, name) {
  const ctx = await discoverProjectContext(userId);
  const s = (ctx.skills || []).find(x => x.name === String(name));
  if (!s) return null;
  const backend = await projectBackend(userId);
  const raw = await readCapped(backend, path.posix.join(backend.root, s.path));
  if (raw == null) return null;
  const { meta, body } = parseFrontmatter(raw);
  return {
    name: s.name,
    description: s.description || meta.description || '',
    body: body.replace(/^\n+/, ''),
    path: s.path,
    source: 'project',
    readonly: true,
  };
}

export function projectContextSection(ctx) {
  const sshNote = ctx?.backend === 'ssh'
    ? `Workspace backend: SSH remote host (root: ${ctx.root || 'remote'}). "This device/server/host" refers to that REMOTE machine - inspect it with run_command (hostname, uname -a, uptime, free -h, df -h, lsblk). The "device" tool only controls the local Android app and does not apply here.`
    : '';
  if (!ctx || (!ctx.instructions.length && !ctx.skills.length && !sshNote)) return '';
  const parts = ['\nProject context (files found in the mounted project - follow them):'];
  if (sshNote) parts.push(sshNote);
  for (const ins of ctx.instructions) {
    parts.push(`\n--- ${ins.path} ---\n${ins.content}`);
  }
  if (ctx.skills.length) {
    parts.push('\nProject skills (load full instructions with read_file when relevant):');
    for (const s of ctx.skills) {
      parts.push(`- ${s.name}: ${s.description} (${s.path})`);
    }
  }
  return parts.join('\n');
}

// Exposed for tests / future per-project invalidation.
export function clearProjectContextCache(userId) {
  if (userId) cache.delete(userId); else cache.clear();
}
