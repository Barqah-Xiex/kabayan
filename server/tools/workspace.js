import fs from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerTool } from './registry.js';
import { unifiedDiff } from '../diff.js';
import * as store from '../storage/service.js';

// Workspace tools - file operations sandboxed to workspaces/{userId}/.
// The agent can only touch files inside the caller's own workspace;
// all paths are resolved and checked against traversal.

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKSPACES = process.env.KABAYAN_WORKSPACES || path.join(PROJECT_ROOT, 'workspaces');
const MAX_FILE_BYTES = 256 * 1024;
const MAX_LIST = 500;

function workspaceDir(userId) {
  return path.join(WORKSPACES, String(userId).replace(/[^a-zA-Z0-9_-]/g, '_'));
}

// The user's project root: settings.projectPath if it points at a real
// directory, otherwise the per-user sandbox workspace.
export async function projectDir(userId) {
  try {
    const s = await store.getUserSettings(userId);
    const p = s?.projectPath;
    if (p && typeof p === 'string') {
      const abs = path.resolve(p);
      const st = await fs.stat(abs);
      if (st.isDirectory()) return abs;
    }
  } catch { /* fall through to sandbox */ }
  return workspaceDir(userId);
}

// Resolve a user-supplied relative path inside the project root.
async function safePath(userId, rel) {
  const dir = await projectDir(userId);
  const clean = String(rel || '.').replace(/\\/g, '/');
  if (clean.includes('..') || clean.startsWith('/')) throw new Error('Path must stay inside the project');
  const abs = path.resolve(dir, clean);
  if (abs !== dir && !abs.startsWith(dir + path.sep)) throw new Error('Path escapes the project');
  await fs.mkdir(dir, { recursive: true });
  return { abs, root: dir };
}

async function readIfExists(abs) {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE_BYTES) throw new Error(`File too large (>${MAX_FILE_BYTES / 1024}KB)`);
    return await fs.readFile(abs, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function emitFile(ctx, root, abs, action, oldText, newText) {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  const diff = unifiedDiff(oldText ?? '', newText ?? '');
  ctx.emit?.({ type: 'file', path: rel, action, diff });
  return { path: rel, action, added: diff.added, removed: diff.removed };
}

registerTool({
  name: 'list_files',
  description: 'List files and directories in the workspace (optionally under a subdirectory). Returns paths, types, sizes.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
  },
  handler: async ({ path: rel = '.' }, { userId }) => {
    const { abs: dir } = await safePath(userId, rel);
    const out = [];
    async function walk(d, prefix, depth) {
      if (depth > 4 || out.length >= MAX_LIST) return;
      let ents;
      try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents.sort((x, y) => x.name.localeCompare(y.name))) {
        if (out.length >= MAX_LIST) break;
        if (e.name === 'node_modules' || e.name === '.git') continue;
        if (e.name.startsWith('.') && e.name !== '.env.example') continue;
        const abs = path.join(d, e.name);
        const relPath = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out.push({ path: relPath + '/', type: 'dir' });
          await walk(abs, relPath, depth + 1);
        } else {
          const st = await fs.stat(abs).catch(() => null);
          out.push({ path: relPath, type: 'file', size: st?.size ?? 0 });
        }
      }
    }
    await walk(dir, rel === '.' ? '' : String(rel).replace(/\/+$/, ''), 0);
    return { root: rel, entries: out, truncated: out.length >= MAX_LIST };
  },
});

registerTool({
  name: 'read_file',
  description: 'Read a text file from the workspace. Returns content and line count.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', required: true, maxLength: 500 } },
  },
  handler: async ({ path: rel }, ctx) => {
    const { userId } = ctx;
    const { abs } = await safePath(userId, rel);
    const content = await readIfExists(abs);
    if (content === null) throw new Error(`File not found: ${rel}`);
    const lines = content.split('\n').length;
    ctx.emit?.({ type: 'file', path: rel, action: 'read', lines });
    return { path: rel, content, lines, truncated: content.length >= MAX_FILE_BYTES };
  },
});

registerTool({
  name: 'write_file',
  description: 'Create or overwrite a file in the workspace with the given content. Creates parent directories.',
  permission: 'sensitive',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      content: { type: 'string', required: true, maxLength: 500_000 },
    },
  },
  handler: async ({ path: rel, content }, ctx) => {
    const { userId } = ctx;
    const { abs, root } = await safePath(userId, rel);
    const oldText = await readIfExists(abs);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
    const info = emitFile(ctx, root, abs, oldText === null ? 'create' : 'write', oldText ?? '', content);
    return { ...info, bytes: Buffer.byteLength(content) };
  },
});

registerTool({
  name: 'edit_file',
  description: 'Edit a workspace file by replacing an exact string. old_string must occur exactly once unless replace_all is true. Read the file first to get exact content.',
  permission: 'sensitive',
  timeoutMs: 20000,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      old_string: { type: 'string', required: true, maxLength: 100_000 },
      new_string: { type: 'string', required: true, maxLength: 100_000 },
      replace_all: { type: 'boolean' },
    },
  },
  handler: async ({ path: rel, old_string, new_string, replace_all }, ctx) => {
    const { userId } = ctx;
    const { abs, root } = await safePath(userId, rel);
    const oldText = await readIfExists(abs);
    if (oldText === null) throw new Error(`File not found: ${rel}`);
    const count = oldText.split(old_string).length - 1;
    if (count === 0) throw new Error('old_string not found in file');
    if (count > 1 && !replace_all) throw new Error(`old_string occurs ${count} times; use replace_all or a more specific string`);
    const newText = replace_all
      ? oldText.split(old_string).join(new_string)
      : oldText.replace(old_string, new_string);
    await fs.writeFile(abs, newText, 'utf8');
    const info = emitFile(ctx, root, abs, 'edit', oldText, newText);
    return { ...info, replacements: replace_all ? count : 1 };
  },
});

registerTool({
  name: 'search_files',
  description: 'Search file contents in the workspace. Substring match by default; set regex=true for a regular expression. Returns matching lines with path and line number.',
  timeoutMs: 30000,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', required: true, maxLength: 500 },
      regex: { type: 'boolean' },
      path: { type: 'string' },
    },
  },
  handler: async ({ query, regex, path: rel = '.' }, { userId }) => {
    const { abs: base, root } = await safePath(userId, rel);
    let re = null;
    if (regex) {
      try { re = new RegExp(query, 'i'); } catch { throw new Error('Invalid regex'); }
    }
    const q = String(query).toLowerCase();
    const matches = [];
    async function walk(d) {
      if (matches.length >= 50) return;
      let ents;
      try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (matches.length >= 50) break;
        const abs = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== 'node_modules' && !e.name.startsWith('.')) await walk(abs);
        } else {
          const st = await fs.stat(abs).catch(() => null);
          if (!st || st.size > MAX_FILE_BYTES) continue;
          const content = await fs.readFile(abs, 'utf8').catch(() => null);
          if (content === null) continue;
          const relPath = path.relative(root, abs).split(path.sep).join('/');
          const lines = content.split('\n');
          for (let i = 0; i < lines.length && matches.length < 50; i++) {
            const hit = re ? re.test(lines[i]) : lines[i].toLowerCase().includes(q);
            if (hit) matches.push({ path: relPath, line: i + 1, text: lines[i].slice(0, 300) });
          }
        }
      }
    }
    await walk(base);
    return { query, matches, truncated: matches.length >= 50 };
  },
});

// --- run_command: shell execution inside the user's workspace ---
registerTool({
  name: 'run_command',
  description: 'Run a shell command in the workspace directory (npm test, git status, python script.py, ls, etc). Returns stdout+stderr, exit code, duration. Commands CAN access paths outside the workspace - use responsibly.',
  permission: 'sensitive',
  timeoutMs: 130000,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', required: true, maxLength: 4000 },
      timeout_ms: { type: 'integer' },
    },
  },
  handler: async ({ command, timeout_ms }, ctx) => {
    const { userId } = ctx;
    const { abs: dir } = await safePath(userId, '.');
    const timeout = Math.min(Math.max(timeout_ms || 30000, 1000), 120000);
    ctx.emit?.({ type: 'command', command, status: 'running' });
    const started = Date.now();
    return await new Promise((resolve) => {
      exec(command, {
        cwd: dir,
        timeout,
        maxBuffer: 256 * 1024,
        env: { ...process.env, WORKSPACE: dir },
      }, (err, stdout, stderr) => {
        const durationMs = Date.now() - started;
        const timedOut = !!(err && err.killed);
        const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        const output = [stdout, stderr].filter(Boolean).join('\n').slice(0, 100_000) || '(no output)';
        ctx.emit?.({
          type: 'command', command,
          status: timedOut ? 'error' : exitCode === 0 ? 'done' : 'error',
          output, exitCode, durationMs, timedOut,
        });
        resolve({ command, exitCode, timedOut, durationMs, output: output.slice(0, 30_000) });
      });
    });
  },
});
