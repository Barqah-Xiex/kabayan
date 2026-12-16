import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from '../storage/service.js';
import { registerTool } from '../tools/registry.js';
import { httpError } from '../auth.js';

// Skills - markdown instruction packs the agent can load on demand.
// Built-in skills live in server/skills/<name>.md (read-only).
// User skills live in storage/system/skills/<name>.md (managed via API/UI)
// with the same frontmatter format:
//   ---
//   name: my-skill
//   description: What it does
//   ---

const BUILTIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const USER_DIR = () => path.join(store.STORAGE_ROOT, 'system', 'skills');
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/;
const MAX_CONTENT = 50 * 1024;

const skills = new Map(); // name -> {name, description, file, source, readonly}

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

function buildFile(name, description, body) {
  const desc = String(description || '').replace(/\n/g, ' ').slice(0, 300);
  return `---\nname: ${name}\ndescription: ${desc}\n---\n${String(body).replace(/^\n+/, '')}`;
}

async function scanDir(dir, source, readonly) {
  let names = [];
  try { names = await fs.readdir(dir); } catch { return; }
  for (const f of names) {
    if (!f.endsWith('.md')) continue;
    try {
      const file = path.join(dir, f);
      const raw = await fs.readFile(file, 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      const name = meta.name || f.replace(/\.md$/, '');
      // User skills override built-ins on name conflict.
      if (source === 'builtin' && skills.has(name)) continue;
      skills.set(name, {
        name,
        description: meta.description || body.split('\n').find(l => l.trim())?.slice(0, 200) || '',
        file,
        source,
        readonly,
      });
    } catch { /* skip unreadable skill */ }
  }
}

export async function loadSkills() {
  skills.clear();
  await scanDir(BUILTIN_DIR, 'builtin', true);
  await scanDir(USER_DIR(), 'user', false);
}

export function listSkills() {
  return [...skills.values()].map(s => ({
    name: s.name, description: s.description, source: s.source, readonly: s.readonly,
  }));
}

export async function getSkill(name) {
  const s = skills.get(String(name));
  if (!s) throw httpError(404, 'Skill not found');
  const raw = await fs.readFile(s.file, 'utf8');
  const { meta, body } = parseFrontmatter(raw);
  return {
    name: s.name,
    description: s.description,
    body: body.replace(/^\n+/, ''),
    source: s.source,
    readonly: s.readonly,
  };
}

export async function saveSkill({ name, description, body }, existingName) {
  const target = existingName || name;
  const s = skills.get(String(target));
  if (s?.readonly) throw httpError(403, 'Built-in skills are read-only - create a custom skill instead');
  const n = String(name || target).trim();
  if (!NAME_RE.test(n)) throw httpError(400, 'name: start with a letter, then letters/digits/_/- (max 41)');
  const content = String(body || '');
  if (!content.trim()) throw httpError(400, 'content is required');
  if (Buffer.byteLength(content) > MAX_CONTENT) throw httpError(400, 'content too large (max 50KB)');
  if (content.length > 20_000) {
    // load_skill truncates at 20k anyway; warn via description? just cap file at 50k above.
  }
  if (skills.has(n) && n !== target) throw httpError(409, `Skill "${n}" already exists`);

  const dir = USER_DIR();
  await store.ensureDir(dir);
  // Remove old file if renaming
  if (target !== n && s && !s.readonly) {
    await fs.unlink(s.file).catch(() => {});
  }
  const file = path.join(dir, `${n}.md`);
  await fs.writeFile(file, buildFile(n, description, content), 'utf8');
  await loadSkills();
  return { name: n };
}

export async function deleteSkill(name) {
  const s = skills.get(String(name));
  if (!s) throw httpError(404, 'Skill not found');
  await fs.unlink(s.file).catch(() => {});
  await loadSkills();
  return { ok: true };
}

export function skillsPromptSection() {
  if (!skills.size) return '';
  const list = [...skills.values()].map(s => `- ${s.name}: ${s.description}`).join('\n');
  return `\nAvailable skills (specialized instruction sets). If a task matches a skill, call load_skill with its name first:\n${list}`;
}

export function registerSkillTools() {
  registerTool({
    name: 'load_skill',
    description: 'Load a specialized skill instruction set by name. Check the available skills list first.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', required: true, maxLength: 64 } },
    },
    handler: async ({ name }) => {
      const s = skills.get(name);
      if (!s) return `Unknown skill: ${name}. Available: ${[...skills.keys()].join(', ') || 'none'}`;
      const raw = await fs.readFile(s.file, 'utf8');
      return raw.slice(0, 20_000);
    },
  });
}
