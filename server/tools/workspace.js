import fs from 'node:fs/promises';
import os from 'node:os';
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
// Keep listings small - a huge file list wastes the model's context window.
const MAX_LIST = 250;
const MAX_LIST_CHARS = 20 * 1024;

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

// Chat attachments live outside the project tree so they never pollute the
// user's workspace. Agents reach them via the "@uploads/<file>" path prefix.
export function uploadDir(userId) {
  return path.join(store.STORAGE_ROOT, 'uploads', String(userId).replace(/[^a-zA-Z0-9_-]/g, '_'));
}

// Resolve a user-supplied relative path inside the project root.
async function safePath(userId, rel) {
  const clean = String(rel || '.').replace(/\\/g, '/');
  if (clean.includes('..') || clean.startsWith('/')) throw new Error('Path must stay inside the project');
  if (clean.startsWith('@uploads/')) {
    const root = uploadDir(userId);
    const abs = path.resolve(root, clean.slice('@uploads/'.length));
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Path escapes the uploads dir');
    await fs.mkdir(root, { recursive: true });
    return { abs, root };
  }
  const dir = await projectDir(userId);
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

// Tracks which files were actually read via read_file, per user, so write_file
// can refuse to clobber an existing file the model never looked at.
const readLog = new Map();
function markRead(userId, abs) {
  let s = readLog.get(userId);
  if (!s) {
    if (readLog.size >= 200) readLog.delete(readLog.keys().next().value);
    s = new Set();
    readLog.set(userId, s);
  }
  s.add(abs);
}
function wasRead(userId, abs) {
  return readLog.get(userId)?.has(abs) === true;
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
    // List all siblings of a directory BEFORE descending into subdirs, so a
    // huge subdir (e.g. client/) can't exhaust MAX_LIST and hide root files.
    async function walk(d, prefix, depth) {
      if (depth > 4 || out.length >= MAX_LIST) return;
      let ents;
      try { ents = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
      const subs = [];
      for (const e of ents.sort((x, y) => x.name.localeCompare(y.name))) {
        if (out.length >= MAX_LIST) break;
        if (e.name === 'node_modules' || e.name === '.git') continue;
        if (e.name.startsWith('.') && e.name !== '.env.example') continue;
        const abs = path.join(d, e.name);
        const relPath = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out.push({ path: relPath + '/', type: 'dir' });
          subs.push([abs, relPath]);
        } else {
          const st = await fs.stat(abs).catch(() => null);
          out.push({ path: relPath, type: 'file', size: st?.size ?? 0 });
        }
      }
      for (const [a, rp] of subs) {
        if (out.length >= MAX_LIST) break;
        await walk(a, rp, depth + 1);
      }
    }
    await walk(dir, rel === '.' ? '' : String(rel).replace(/\/+$/, ''), 0);
    let outJson = '';
    try { outJson = JSON.stringify({ root: rel, entries: out, truncated: out.length >= MAX_LIST }); } catch {}
    if (outJson.length > MAX_LIST_CHARS) {
      // Serialized listing too big for the model's context - cut entries and
      // tell it to narrow the path instead of dumping everything.
      const kept = [];
      let size = 80;
      for (const e of out) {
        const s = JSON.stringify(e).length + 1;
        if (size + s > MAX_LIST_CHARS) break;
        kept.push(e); size += s;
      }
      return {
        root: rel,
        entries: kept,
        truncated: true,
        note: `Listing truncated to ${kept.length} entries (~${MAX_LIST_CHARS / 1024}KB limit). Use a narrower path or search_files instead of listing everything.`,
      };
    }
    return { root: rel, entries: out, truncated: out.length >= MAX_LIST };
  },
});

registerTool({
  name: 'read_file',
  description: 'Read a text file from the workspace. Returns content and line count. For large files use offset/limit to page through instead of reading everything at once.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', required: true, maxLength: 500 },
      offset: { type: 'integer', description: '1-based start line (default 1)' },
      limit: { type: 'integer', description: 'max lines to return (default 800, max 2000)' },
    },
  },
  handler: async ({ path: rel, offset, limit }, ctx) => {
    const { userId } = ctx;
    const { abs } = await safePath(userId, rel);
    let content = await readIfExists(abs);
    let readAbs = abs;
    // Models sometimes drop the "@" from "@uploads/..." paths - retry inside
    // the uploads dir before declaring the file missing.
    if (content === null && !String(rel).startsWith('@uploads/')) {
      const stripped = String(rel).replace(/^uploads\//, '');
      const up = await safePath(userId, `@uploads/${stripped}`);
      content = await readIfExists(up.abs);
      if (content !== null) readAbs = up.abs;
    }
    if (content === null) throw new Error(`File not found: ${rel}`);
    markRead(userId, readAbs);
    const allLines = content.split('\n');
    const totalLines = allLines.length;
    const start = Math.max(1, Math.floor(Number(offset) || 1));
    const maxLines = Math.min(Math.max(1, Math.floor(Number(limit) || 800)), 2000);
    const slice = allLines.slice(start - 1, start - 1 + maxLines);
    const shown = slice.join('\n');
    const endLine = start - 1 + slice.length;
    const hasMore = endLine < totalLines;
    ctx.emit?.({ type: 'file', path: rel, action: 'read', lines: slice.length });
    return {
      path: rel,
      content: shown,
      lines: slice.length,
      totalLines,
      offset: start,
      hasMore,
      ...(hasMore ? { nextOffset: endLine + 1, note: `Showing lines ${start}-${endLine} of ${totalLines}. Call read_file again with offset=${endLine + 1} to continue.` } : {}),
      truncated: content.length >= MAX_FILE_BYTES,
    };
  },
});

registerTool({
  name: 'write_file',
  description: 'Create a new file, or fully rewrite an existing one. If the file already exists you MUST read_file it first. For small changes prefer edit_file. Creates parent directories.',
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
    if (oldText !== null && !wasRead(userId, abs)) {
      throw new Error(`Refusing to overwrite existing file "${rel}" - it has not been read yet. Call read_file on it first, or use edit_file for a targeted change.`);
    }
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
        env: { ...process.env, HOME: process.env.HOME || os.homedir(), USER: process.env.USER || os.userInfo().username, WORKSPACE: dir },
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
