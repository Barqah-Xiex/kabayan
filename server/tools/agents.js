import { registerTool, listTools } from './registry.js';
import { runAgent } from '../agent/runtime.js';
import * as store from '../storage/service.js';

// Multi-agent delegation: the main agent (supervisor) can hand subtasks to
// user-defined agent profiles. Each profile is a persona (system prompt +
// optional model + optional tool whitelist) that runs the same agent loop in
// its own "[Agent] name" conversation. delegate_tasks runs them in parallel.
// Delegation is one level deep - sub-agents cannot delegate further.

const DELEGATE_TOOLS = ['delegate_task', 'delegate_tasks'];
const MAX_PARALLEL = 4;

async function findAgent(userId, ref) {
  const agents = await store.listAgents(userId);
  const q = String(ref || '').trim().toLowerCase();
  return agents.find(a => a.id === ref || a.name.toLowerCase() === q)
      || agents.find(a => a.name.toLowerCase().includes(q))
      || null;
}

async function ensureAgentConv(userId, agent) {
  if (agent.conversation_id) {
    const conv = await store.getConversation(userId, agent.conversation_id).catch(() => null);
    if (conv) return conv.id;
  }
  const conv = await store.createConversation(userId, { title: `[Agent] ${agent.name}`.slice(0, 80) });
  // Persist the link back onto the profile so future runs reuse it.
  await store.saveAgentProfile(userId, { ...agent, conversation_id: conv.id }).catch(() => {});
  return conv.id;
}

// extraDisabled for a sub-run: whitelist -> everything else off; delegation
// tools are always blocked to keep delegation single-level.
function disabledFor(agent) {
  const off = new Set(DELEGATE_TOOLS);
  if (Array.isArray(agent.tools) && agent.tools.length) {
    const allowed = new Set(agent.tools);
    for (const t of listTools()) if (!allowed.has(t.name)) off.add(t.name);
  }
  return [...off];
}

async function delegateOne(userId, agentRef, taskText) {
  const agent = await findAgent(userId, agentRef);
  if (!agent) {
    const known = (await store.listAgents(userId)).map(a => a.name).join(', ') || '(none)';
    return { agent: agentRef, error: `Unknown agent "${agentRef}". Available: ${known}` };
  }
  const conversationId = await ensureAgentConv(userId, agent);
  try {
    const text = await runAgent({
      userId,
      conversationId,
      userText: `[ delegated task ] ${taskText}`,
      model: agent.model || undefined,
      extraSystem: agent.system_prompt
        ? `You are "${agent.name}", a specialized sub-agent. ${agent.system_prompt}\nStay focused on the delegated task only; report results concisely.`
        : `You are "${agent.name}", a specialized sub-agent. Stay focused on the delegated task only; report results concisely.`,
      extraDisabled: disabledFor(agent),
      onEvent: () => {},
    });
    return { agent: agent.name, result: String(text || '').slice(0, 6000) };
  } catch (err) {
    return { agent: agent.name, error: String(err.message || err).slice(0, 500) };
  }
}

registerTool({
  name: 'delegate_task',
  description: 'Delegate a subtask to a specialized agent profile (by name). The agent runs autonomously with its own persona and returns a result. Use delegate_tasks instead when you have several independent subtasks to run in parallel. Only works if the user has configured agent profiles.',
  parameters: {
    type: 'object',
    properties: {
      agent: { type: 'string', description: 'Agent profile name or id' },
      task: { type: 'string', description: 'Complete instructions for the sub-agent - include all context it needs' },
    },
    required: ['agent', 'task'],
  },
  handler: async ({ agent, task }, { userId }) => {
    if (!String(task || '').trim()) throw new Error('task is required');
    const r = await delegateOne(userId, agent, String(task).slice(0, 20000));
    return r.error ? `ERROR: ${r.error}` : `[${r.agent}]\n${r.result}`;
  },
});

registerTool({
  name: 'delegate_tasks',
  description: 'Delegate multiple independent subtasks to agent profiles IN PARALLEL. Each entry runs concurrently and all results come back together. Max 4 per call. Only works if the user has configured agent profiles.',
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        maxItems: MAX_PARALLEL,
        items: {
          type: 'object',
          properties: {
            agent: { type: 'string' },
            task: { type: 'string' },
          },
          required: ['agent', 'task'],
        },
      },
    },
    required: ['tasks'],
  },
  handler: async ({ tasks }, { userId }) => {
    const list = (Array.isArray(tasks) ? tasks : []).slice(0, MAX_PARALLEL);
    if (!list.length) throw new Error('tasks array is required');
    const results = await Promise.all(list.map(t =>
      delegateOne(userId, t?.agent, String(t?.task || '').slice(0, 20000))));
    return results.map(r => r.error
      ? `[${r.agent}] ERROR: ${r.error}`
      : `[${r.agent}]\n${r.result}`).join('\n\n---\n\n');
  },
});
