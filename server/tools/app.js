import fs from 'node:fs/promises';
import path from 'node:path';
import { registerTool } from './registry.js';
import * as store from '../storage/service.js';
import { projectDir, normalizeSsh } from './workspace.js';
import { killUserSessions } from '../terminal.js';
import { listSkills, getSkill, saveSkill, deleteSkill } from '../skills/index.js';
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
