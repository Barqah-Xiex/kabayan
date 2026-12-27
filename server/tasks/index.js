import crypto from 'node:crypto';
import * as store from '../storage/service.js';
import { runAgent } from '../agent/runtime.js';
import { normalizeSchedule, nextRunAfter, describeSchedule } from './schedule.js';

// Background task scheduler: cron/interval/once jobs that run the agent
// loop headlessly. Results land in a dedicated conversation per task so
// they show up in the normal chat list - that is the notification channel.

const TICK_MS = 30 * 1000;
const MAX_CONCURRENT = 2;
const MAX_TASKS_PER_USER = 50;
const running = new Set(); // task ids currently executing
let ticking = false;

async function ensureConversation(userId, task) {
  if (task.conversation_id) {
    const conv = await store.getConversation(userId, task.conversation_id).catch(() => null);
    if (conv) return conv.id;
  }
  const conv = await store.createConversation(userId, { title: `[Task] ${task.name}`.slice(0, 80) });
  return conv.id;
}

function nextRunIso(task) {
  const t = nextRunAfter(task.schedule, Date.now());
  return t == null ? null : new Date(t).toISOString();
}

// Execute one task run. Never throws - outcome is persisted on the task.
export async function runTask(task, { manual = false } = {}) {
  if (running.has(task.id)) return { skipped: 'already running' };
  if (running.size >= MAX_CONCURRENT) return { skipped: 'scheduler busy' };
  running.add(task.id);
  const started = Date.now();
  try {
    await store.saveTask(task.userId, {
      ...task, status: 'running', last_run_at: new Date().toISOString(),
      last_error: null, manual,
    });
    const conversationId = await ensureConversation(task.userId, task);
    const text = await runAgent({
      userId: task.userId,
      conversationId,
      userText: task.prompt,
      model: task.model || undefined,
      onEvent: () => {},
    });
    const patch = {
      ...task,
      conversation_id: conversationId,
      status: 'idle',
      run_count: (task.run_count || 0) + 1,
      fail_count: 0,
      retry_attempt: 0,
      last_status: 'ok',
      last_error: null,
      last_result: String(text || '').slice(0, 2000),
      duration_ms: Date.now() - started,
      next_run_at: nextRunIso(task),
    };
    // 'once' tasks are done after a successful run.
    if (task.schedule?.kind === 'once') { patch.enabled = false; patch.next_run_at = null; }
    await store.saveTask(task.userId, patch);
    return { ok: true };
  } catch (err) {
    const attempts = (task.retry_attempt || 0) + 1;
    const maxRetry = Number(task.retry?.max) || 0;
    const backoff = Number(task.retry?.backoff_ms) || 60000;
    const exhausted = attempts > maxRetry;
    const isOnce = task.schedule?.kind === 'once';
    const patch = {
      ...task,
      status: 'idle',
      fail_count: (task.fail_count || 0) + 1,
      retry_attempt: exhausted ? 0 : attempts,
      last_status: 'error',
      last_error: String(err.message || err).slice(0, 500),
      duration_ms: Date.now() - started,
      // Retry soon with linear backoff; once exhausted, fall back to the
      // next scheduled occurrence. 'once' tasks stop when retries run out.
      next_run_at: exhausted
        ? (isOnce ? null : nextRunIso(task))
        : new Date(Date.now() + backoff * attempts).toISOString(),
      ...(isOnce && exhausted ? { enabled: false } : {}),
    };
    await store.saveTask(task.userId, patch).catch(() => {});
    return { ok: false, error: err.message };
  } finally {
    running.delete(task.id);
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    const userIds = await store.listUserIds();
    for (const uid of userIds) {
      const tasks = await store.listTasks(uid).catch(() => []);
      for (const pub of tasks) {
        if (!pub.enabled || pub.status === 'running') continue;
        const next = Date.parse(pub.next_run_at || '');
        if (!Number.isFinite(next) || next > now) continue;
        const raw = await store.getTask(uid, pub.id).catch(() => null);
        if (!raw || raw.status === 'running') continue;
        runTask(raw).catch(() => {});
        if (running.size >= MAX_CONCURRENT) return;
      }
    }
  } catch (e) {
    console.error('[tasks] tick error:', e.message);
  } finally {
    ticking = false;
  }
}

// On boot: recover tasks orphaned in 'running' state (server restarted
// mid-run) and recompute missing next_run_at.
async function recover() {
  const userIds = await store.listUserIds().catch(() => []);
  for (const uid of userIds) {
    const tasks = await store.listTasks(uid).catch(() => []);
    for (const pub of tasks) {
      const raw = await store.getTask(uid, pub.id).catch(() => null);
      if (!raw) continue;
      let dirty = false;
      const patch = { ...raw };
      if (raw.status === 'running') {
        patch.status = 'idle';
        patch.last_status = 'error';
        patch.last_error = 'Interrupted by server restart';
        dirty = true;
      }
      if (raw.enabled && !raw.next_run_at && raw.schedule?.kind !== 'once') {
        patch.next_run_at = nextRunIso(raw) || new Date(Date.now() + 60000).toISOString();
        dirty = true;
      }
      if (dirty) await store.saveTask(uid, patch).catch(() => {});
    }
  }
}

export function initTasks() {
  recover().then(() => tick()).catch(() => {});
  const t = setInterval(tick, TICK_MS);
  t.unref?.();
}

// ---------- API helpers ----------

export async function apiListTasks(userId) {
  return store.listTasks(userId);
}

export async function apiCreateTask(userId, body) {
  const name = String(body.name || '').trim().slice(0, 120);
  const prompt = String(body.prompt || '').trim().slice(0, 20000);
  if (!name) throw new Error('name is required');
  if (!prompt) throw new Error('prompt is required');
  const existing = await store.listTasks(userId);
  if (existing.length >= MAX_TASKS_PER_USER) throw new Error(`Maximum ${MAX_TASKS_PER_USER} tasks`);
  const sched = normalizeSchedule(body.schedule);
  if (!sched.ok) throw new Error(sched.error);
  const full = {
    id: `task_${crypto.randomBytes(8).toString('hex')}`,
    name,
    prompt,
    schedule: sched.schedule,
    enabled: body.enabled !== false,
    model: typeof body.model === 'string' && body.model.length < 80 ? body.model : null,
    retry: {
      max: Math.min(Math.max(Number(body.retry?.max) || 0, 0), 10),
      backoff_ms: Math.min(Math.max(Number(body.retry?.backoff_ms) || 60000, 10000), 3600000),
    },
    conversation_id: null,
    status: 'idle',
    next_run_at: sched.nextRunAt ? new Date(sched.nextRunAt).toISOString() : null,
    last_run_at: null,
    last_status: null,
    last_error: null,
    last_result: null,
    run_count: 0,
    fail_count: 0,
    retry_attempt: 0,
    created_at: new Date().toISOString(),
  };
  return store.saveTask(userId, full);
}

export async function apiUpdateTask(userId, taskId, body) {
  const raw = await store.getTask(userId, taskId);
  if (!raw) return null;
  const patch = { ...raw };
  if (body.name !== undefined) patch.name = String(body.name).trim().slice(0, 120);
  if (body.prompt !== undefined) patch.prompt = String(body.prompt).trim().slice(0, 20000);
  if (body.model !== undefined) patch.model = typeof body.model === 'string' && body.model ? body.model.slice(0, 80) : null;
  if (body.enabled !== undefined) patch.enabled = !!body.enabled;
  if (body.retry !== undefined) {
    patch.retry = {
      max: Math.min(Math.max(Number(body.retry?.max) || 0, 0), 10),
      backoff_ms: Math.min(Math.max(Number(body.retry?.backoff_ms) || 60000, 10000), 3600000),
    };
  }
  if (body.schedule !== undefined) {
    const sched = normalizeSchedule(body.schedule);
    if (!sched.ok) throw new Error(sched.error);
    patch.schedule = sched.schedule;
    // Reschedule from now unless the task is currently running.
    if (patch.enabled && patch.status !== 'running') {
      patch.next_run_at = sched.nextRunAt ? new Date(sched.nextRunAt).toISOString() : null;
    }
  }
  if (body.reset) {
    patch.run_count = 0; patch.fail_count = 0; patch.retry_attempt = 0;
    patch.last_status = null; patch.last_error = null; patch.last_result = null;
  }
  return store.saveTask(userId, patch);
}

export async function apiDeleteTask(userId, taskId) {
  return store.deleteTask(userId, taskId);
}

export async function apiRunTaskNow(userId, taskId) {
  const raw = await store.getTask(userId, taskId);
  if (!raw) return null;
  // Fire-and-forget: agent runs can take minutes - the client polls the
  // task list for status instead of holding the HTTP request open.
  runTask(raw, { manual: true }).catch(() => {});
  return { started: true, task: await store.getTask(userId, taskId) };
}

export { describeSchedule };
