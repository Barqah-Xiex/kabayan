import { registerTool } from './registry.js';
import {
  apiListTasks, apiCreateTask, apiUpdateTask, apiDeleteTask, apiRunTaskNow, describeSchedule,
} from '../tasks/index.js';
import { httpError } from '../auth.js';

// Scheduled-task control - lets the agent create and manage its own
// background jobs (monitoring, periodic checks, reminders, retries).
// Execution engine lives in server/tasks/; this is only the agent-facing API.

registerTool({
  name: 'task_manage',
  description: 'Manage scheduled background tasks - the agent runs autonomously on a schedule WITHOUT waiting for user messages. Use for monitoring servers, periodic checks, reminders, reports. Actions: list, create, update, delete, run (trigger immediately). Each run produces a result in a dedicated "[Task] <name>" conversation - that is how the user gets notified. Schedules: {kind:"interval",everyMs} min 60000, {kind:"cron",expr} 5-field cron, {kind:"once",at} ISO timestamp.',
  permission: 'sensitive',
  timeoutMs: 30000,
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', required: true, enum: ['list', 'create', 'update', 'delete', 'run'] },
      taskId: { type: 'string', description: 'Task id (from list or create)' },
      name: { type: 'string', description: 'Short task name (max 120 chars)' },
      prompt: { type: 'string', description: 'FULL instructions for the scheduled run - it executes headlessly with no chat context, so include everything needed: what to check, commands, thresholds, and what output to produce' },
      schedule: {
        type: 'object',
        description: 'When to run: {kind:"interval",everyMs} / {kind:"cron",expr:"m h dom mon dow"} / {kind:"once",at:"ISO"}',
        properties: {
          kind: { type: 'string' },
          everyMs: { type: 'number' },
          expr: { type: 'string' },
          at: { type: 'string' },
        },
      },
      enabled: { type: 'boolean', description: 'Enable/disable the task (default true on create)' },
      model: { type: 'string', description: 'Optional model override "provider:model"' },
      retry: {
        type: 'object',
        description: 'Failure retry policy: {max: attempts after first failure (0-10), backoff_ms: base delay 10s-1h, linear backoff}',
        properties: { max: { type: 'integer' }, backoff_ms: { type: 'integer' } },
      },
      reset: { type: 'boolean', description: 'update only: reset run/fail counters and last status' },
    },
  },
  handler: async ({ action, taskId, ...body }, { userId }) => {
    const pub = (t) => t && { ...t, schedule_desc: describeSchedule(t.schedule) };
    switch (action) {
      case 'list': {
        const tasks = await apiListTasks(userId);
        return { tasks: tasks.map(pub), note: 'Hasil tiap run muncul sebagai conversation "[Task] <name>".' };
      }
      case 'create': {
        const task = await apiCreateTask(userId, body);
        return { task: pub(task), note: 'Task aktif - run pertama sesuai schedule. Hasil masuk ke conversation "[Task] <name>".' };
      }
      case 'update': {
        if (!taskId) throw httpError(400, 'taskId required');
        const task = await apiUpdateTask(userId, taskId, body);
        if (!task) throw httpError(404, 'Task not found');
        return { task: pub(task) };
      }
      case 'delete': {
        if (!taskId) throw httpError(400, 'taskId required');
        const ok = await apiDeleteTask(userId, taskId);
        if (!ok) throw httpError(404, 'Task not found');
        return { ok: true };
      }
      case 'run': {
        if (!taskId) throw httpError(400, 'taskId required');
        const r = await apiRunTaskNow(userId, taskId);
        if (!r) throw httpError(404, 'Task not found');
        return { started: true, task: pub(r.task), note: 'Run dimulai di background - hasil masuk ke conversation task.' };
      }
      default:
        throw httpError(400, 'unknown action');
    }
  },
});
