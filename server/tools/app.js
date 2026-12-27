import fs from 'node:fs/promises';
import path from 'node:path';
import { registerTool } from './registry.js';
import * as store from '../storage/service.js';
import { projectDir, normalizeSsh } from './workspace.js';
import { killUserSessions } from '../terminal.js';
import { listSkills, getSkill, saveSkill, deleteSkill } from '../skills/index.js';
import { listMcpServers, addMcpServer, removeMcpServer, reconnectMcpServer } from '../mcp/index.js';
import { listCustomTools, addCustomTool, removeCustomTool, testCustomTool } from './custom.js';
import { httpError } from '../auth.js';

// App control tools - let the agent inspect and change KABAYAN's own
// settings (project folder, persona prompt, tool toggles) and manage skills.

registerTool({
  name: 'app_settings',
  description: 'Read or change KABAYAN app settings: project folder (cwd for all file/command tools), custom system prompt, and enabled/disabled tools. Use action "get" to inspect, "set" to change. Changing projectPath moves the agent\'s working directory immediately.',
  permission: 'sensitive',
  timeoutMs: 15000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['get', 'set'] },
      projectPath: { type: 'string', description: 'Absolute directory path, or empty string to reset to sandbox workspace' },
      customPrompt: { type: 'string', description: 'Custom system prompt / persona instructions (max 8000 chars)' },
      disableTools: { type: 'array', items: { type: 'string' }, description: 'Tool names to disable' },
      enableTools: { type: 'array', items: { type: 'string' }, description: 'Tool names to re-enable' },
      maxIterations: { type: 'integer', description: 'Max tool-call iterations per reply (1-100, empty/null resets to default 50)' },
      ssh: { type: 'object', description: 'SSH remote workspace {host, user, port, remotePath, identityFile, password} - when set, all file/command/terminal tools run on that host. Password auth is supported (stored in settings). Pass null to disconnect.' },
    },
  },
  handler: async (args, { userId }) => {
    const { action } = args;
    if (action === 'get') {
      const settings = await store.getUserSettings(userId);
      return {
        cwd: await projectDir(userId),
        settings: {
          projectPath: settings.projectPath || null,
          ssh: settings.ssh || null,
          customPrompt: settings.customPrompt || '',
          disabledTools: settings.disabledTools || [],
          maxIterations: settings.maxIterations || null,
        },
      };
    }
    if (action !== 'set') throw httpError(400, 'action must be get or set');

    const patch = {};
    const prev = await store.getUserSettings(userId);

    if (args.projectPath !== undefined) {
      const p = String(args.projectPath || '').trim();
      if (p) {
        const abs = path.resolve(p);
        const st = await fs.stat(abs).catch(() => null);
        if (!st?.isDirectory()) throw httpError(400, `Not a directory: ${abs}`);
        patch.projectPath = abs;
      } else {
        patch.projectPath = null;
      }
    }
    if (args.customPrompt !== undefined) {
      patch.customPrompt = String(args.customPrompt || '').slice(0, 8000);
    }
    if (args.disableTools !== undefined || args.enableTools !== undefined) {
      const disabled = new Set(prev.disabledTools || []);
      for (const t of args.disableTools || []) disabled.add(String(t));
      for (const t of args.enableTools || []) disabled.delete(String(t));
      patch.disabledTools = [...disabled].slice(0, 200);
    }
    if (args.maxIterations !== undefined) {
      const n = Number(args.maxIterations);
      patch.maxIterations = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 100) : null;
    }
    if (args.ssh !== undefined) {
      try {
        patch.ssh = normalizeSsh(args.ssh);
      } catch (e) {
        throw httpError(400, e.message);
      }
    }

    if (!Object.keys(patch).length) return { ok: true, changed: [], settings: prev };

    const projectChanged = patch.projectPath !== undefined &&
      (prev.projectPath || null) !== (patch.projectPath ?? null);
    const sshChanged = patch.ssh !== undefined &&
      JSON.stringify(prev.ssh || null) !== JSON.stringify(patch.ssh);
    const settings = await store.updateUserSettings(userId, patch);
    if (projectChanged || sshChanged) killUserSessions(userId);
    return {
      ok: true,
      changed: Object.keys(patch),
      cwd: await projectDir(userId),
      settings: {
        projectPath: settings.projectPath || null,
        ssh: settings.ssh || null,
        customPrompt: settings.customPrompt || '',
        disabledTools: settings.disabledTools || [],
        maxIterations: settings.maxIterations || null,
      },
    };
  },
});

registerTool({
  name: 'skill_manage',
  description: 'Manage KABAYAN skills (markdown instruction packs the agent can load). Actions: list (all skills), get (full content of one), create, update, delete. Only user skills can be modified - built-ins are read-only.',
  permission: 'sensitive',
  timeoutMs: 15000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['list', 'get', 'create', 'update', 'delete'] },
      name: { type: 'string', description: 'Skill name: letter first, then letters/digits/_/- (max 41)' },
      description: { type: 'string', description: 'One-line description shown in the skills list' },
      content: { type: 'string', description: 'Markdown instruction body (the skill\'s actual content)' },
    },
  },
  handler: async ({ action, name, description, content }) => {
    switch (action) {
      case 'list':
        return { skills: listSkills() };
      case 'get': {
        if (!name) throw httpError(400, 'name required');
        return await getSkill(name);
      }
      case 'create':
      case 'update': {
        if (!name) throw httpError(400, 'name required');
        if (action === 'update') {
          const existing = await getSkill(name).catch(() => null);
          if (!existing) throw httpError(404, `Skill "${name}" not found`);
          return await saveSkill(
            { name, description: description ?? existing.description, body: content ?? existing.body },
            name
          );
        }
        return await saveSkill({ name, description, body: content });
      }
      case 'delete': {
        if (!name) throw httpError(400, 'name required');
        return await deleteSkill(name);
      }
      default:
        throw httpError(400, 'unknown action');
    }
  },
});

// ---------- integration control: MCP servers, custom HTTP tools, SSH ----------

registerTool({
  name: 'mcp_manage',
  description: 'Manage MCP (Model Context Protocol) servers - gives the agent extra tools from external servers. Actions: list (servers + connection state + tool count), add (connect a new server - either HTTP transport with "url"+optional "headers", or stdio transport with "command"+"args"+optional "env"/"cwd"), remove (by name), reconnect (retry a failed/disconnected server). After add/reconnect the server\'s tools appear as mcp_<server>_<tool> automatically.',
  permission: 'sensitive',
  timeoutMs: 90000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'remove', 'reconnect'] },
      name: { type: 'string', description: 'Server name: letters, digits, _ and - only (max 40)' },
      url: { type: 'string', description: 'HTTP transport: http(s) MCP endpoint URL' },
      headers: { type: 'object', description: 'Optional HTTP headers for the MCP endpoint (e.g. auth tokens)' },
      command: { type: 'string', description: 'stdio transport: command to spawn the MCP server (e.g. "npx", "uvx", a binary path)' },
      args: { type: 'array', items: { type: 'string' }, description: 'stdio transport: command arguments (or a single string split on spaces)' },
      env: { type: 'object', description: 'stdio transport: extra environment variables for the server process' },
      cwd: { type: 'string', description: 'stdio transport: working directory for the server process' },
    },
  },
  handler: async ({ action, name, ...rest }) => {
    switch (action) {
      case 'list':
        return { servers: await listMcpServers() };
      case 'add': {
        if (!name) throw httpError(400, 'name required');
        return await addMcpServer({ name, ...rest });
      }
      case 'remove': {
        if (!name) throw httpError(400, 'name required');
        return await removeMcpServer(name);
      }
      case 'reconnect': {
        if (!name) throw httpError(400, 'name required');
        return await reconnectMcpServer(name);
      }
      default:
        throw httpError(400, 'unknown action');
    }
  },
});

registerTool({
  name: 'custom_tool_manage',
  description: 'Manage user-defined custom HTTP tools - the agent can call any HTTP API as a tool. Actions: list, add (name + url + method + optional headers + JSON-schema parameters string), remove (by name), test (ping the endpoint and return status + sample). Useful for wrapping the user\'s own APIs or third-party services.',
  permission: 'sensitive',
  timeoutMs: 30000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['list', 'add', 'remove', 'test'] },
      name: { type: 'string', description: 'Tool name: letter first, then letters/digits/_/- (max 42)' },
      description: { type: 'string', description: 'What the tool does (shown to the model)' },
      url: { type: 'string', description: 'Endpoint URL (http/https)' },
      method: { type: 'string', description: 'GET | POST | PUT | PATCH | DELETE (default POST)' },
      headers: { type: 'object', description: 'Optional HTTP headers (e.g. API keys)' },
      parameters: { type: 'string', description: 'JSON schema string describing the tool args, e.g. {"type":"object","properties":{"q":{"type":"string"}},"required":["q"]}' },
    },
  },
  handler: async ({ action, name, ...rest }) => {
    switch (action) {
      case 'list':
        return { tools: await listCustomTools() };
      case 'add':
        if (!name) throw httpError(400, 'name required');
        return await addCustomTool({ name, ...rest });
      case 'remove': {
        if (!name) throw httpError(400, 'name required');
        return await removeCustomTool(name);
      }
      case 'test': {
        if (!name) throw httpError(400, 'name required');
        return await testCustomTool(name);
      }
      default:
        throw httpError(400, 'unknown action');
    }
  },
});

registerTool({
  name: 'ssh_connect',
  description: 'Connect KABAYAN to a remote SSH host so ALL file/command/terminal tools run on that server. Actions: status (current ssh config or null), connect (set host/user/port/remotePath + optional identityFile or password - password auth supported), disconnect (back to local). After connect, verify with run_command like "hostname" or "pwd".',
  permission: 'sensitive',
  timeoutMs: 15000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['status', 'connect', 'disconnect'] },
      host: { type: 'string', description: 'SSH hostname or IP' },
      user: { type: 'string', description: 'SSH username' },
      port: { type: 'integer', description: 'SSH port (default 22)' },
      remotePath: { type: 'string', description: 'Remote working directory - absolute path or ~ (default ~)' },
      identityFile: { type: 'string', description: 'Path to private key file (optional if password given)' },
      password: { type: 'string', description: 'SSH password for password auth (optional if identityFile given)' },
    },
  },
  handler: async ({ action, ...args }, { userId }) => {
    if (action === 'status') {
      const settings = await store.getUserSettings(userId);
      return { ssh: settings.ssh || null, cwd: await projectDir(userId) };
    }
    let ssh;
    if (action === 'connect') {
      try {
        ssh = normalizeSsh(args);
      } catch (e) {
        throw httpError(400, e.message);
      }
      if (!ssh) throw httpError(400, 'host is required');
    } else if (action !== 'disconnect') {
      throw httpError(400, 'action must be status, connect, or disconnect');
    }
    const prev = await store.getUserSettings(userId);
    const changed = JSON.stringify(prev.ssh || null) !== JSON.stringify(ssh || null);
    const settings = await store.updateUserSettings(userId, { ssh });
    if (changed) killUserSessions(userId);
    return {
      ok: true,
      ssh: settings.ssh || null,
      cwd: await projectDir(userId),
      note: ssh ? 'SSH aktif - semua tool file/command/terminal sekarang jalan di host remote. Verifikasi dengan run_command "hostname".' : 'Kembali ke workspace lokal.',
    };
  },
});
