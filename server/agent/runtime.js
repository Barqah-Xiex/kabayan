import { buildMessages } from '../providers/brainxiex.js';
import { resolveModel } from '../providers/index.js';
import { skillsPromptSection } from '../skills/index.js';
import { discoverProjectContext, projectContextSection } from '../skills/project.js';
import { listTools, executeTool, toolNames, inferToolName } from '../tools/registry.js';
import * as store from '../storage/service.js';
import { config } from '../config.js';

// Agent Runtime - controlled execution loop over JSON file storage.

const MAX_ITERATIONS = Number(process.env.KABAYAN_MAX_ITERATIONS) || 50;
const RUN_TIMEOUT_MS = Number(process.env.KABAYAN_RUN_TIMEOUT_MS) || 10 * 60 * 1000;
const MAX_HISTORY = 60;
const MAX_EMPTY_RETRIES = 2;

// After an empty provider response, older turns are compressed into a
// temporary-memory note and only the recent tail is resent - avoids
// replaying the same oversized context that likely caused the stall.
function trimForRetry(messages, keepTail = 8) {
  let headEnd = 0;
  while (headEnd < messages.length && messages[headEnd].role === 'system') headEnd++;
  const head = messages.slice(0, headEnd);
  const rest = messages.slice(headEnd);
  if (rest.length <= keepTail + 1) return messages;
  let tailStart = rest.length - keepTail;
  // Don't orphan a tool result from its assistant tool_call message.
  if (rest[tailStart]?.role === 'user' && /^Tool result/.test(String(rest[tailStart].content))) tailStart--;
  if (tailStart < 1) return messages;
  const dropped = rest.slice(0, tailStart);
  const memory = dropped.map(m => `${m.role}: ${String(m.content).slice(0, 400)}`).join('\n').slice(0, 6000);
  return [
    ...head,
    { role: 'system', content: `Temporary memory - earlier turns trimmed after an empty response:\n${memory}` },
    ...rest.slice(tailStart),
  ];
}

const TOOL_PROTOCOL = `
You have access to tools. To call a tool, output EXACTLY one fenced block:
\`\`\`tool_call
{"name": "<tool_name>", "args": { ... }}
\`\`\`
Available tools:
{{TOOLS}}
Example of the exact format:
\`\`\`tool_call
{"name": "calculator", "args": {"expression": "2+2"}}
\`\`\`
Rules: call at most one tool per reply, wait for the result, then continue.
Never invent tool results. If the user asks you to remember/store/save
information, you MUST call the remember tool first. If asked for the time,
calculate something, or fetch a URL, call the matching tool. Never claim a
tool was used unless you emitted a tool_call block. If no tool is needed,
answer normally.`;

function toolPrompt(disabled = new Set()) {
  const specs = listTools()
    .filter(t => !disabled.has(t.name))
    .map(t => `- ${t.name}: ${t.description} args=${JSON.stringify(t.parameters.properties || {})}`).join('\n');
  return TOOL_PROTOCOL.replace('{{TOOLS}}', specs);
}

// Streams provider deltas to the client while hiding ```tool_call fenced
// blocks (they're protocol, not user-visible text). Returns visible chunks.
const TOOL_CALL_OPEN = '```tool_call';
function createToolCallMask() {
  let pending = '';
  let hiding = false;
  const push = (chunk) => {
    pending += chunk;
    let out = '';
    for (;;) {
      if (hiding) {
        const idx = pending.indexOf('```');
        if (idx === -1) { pending = pending.slice(-3); return out; }
        pending = pending.slice(idx + 3);
        hiding = false;
        continue;
      }
      const idx = pending.indexOf(TOOL_CALL_OPEN);
      if (idx === -1) {
        const keep = TOOL_CALL_OPEN.length - 1; // tail may be a partial opener
        const upto = pending.length - keep;
        if (upto > 0) { out += pending.slice(0, upto); pending = pending.slice(upto); }
        return out;
      }
      out += pending.slice(0, idx);
      pending = pending.slice(idx + TOOL_CALL_OPEN.length);
      hiding = true;
    }
  };
  // Emit whatever real text remains buffered (shorter than the opener).
  push.flush = () => {
    if (hiding) { pending = ''; return ''; }
    const out = pending; pending = ''; return out;
  };
  return push;
}

export function parseToolCall(text) {
  const m = text.match(/```tool_call\s*([\s\S]*?)```/);
  if (!m) return null;
  try {
    let call = JSON.parse(m[1].trim());
    if (!call.name) {
      const inferred = inferToolName(call);
      if (inferred) call = { name: inferred, args: call };
    }
    if (!call.name || !toolNames().includes(call.name)) return null;
    // Models sometimes emit params flat next to "name" instead of inside
    // "args" (e.g. {"name":"web_search","query":"x"}) - recover them.
    if (call.args === undefined) {
      const { name: _n, args: _a, ...rest } = call;
      if (Object.keys(rest).length) call.args = rest;
    }
    if (typeof call.args === 'string') {
      try { call.args = JSON.parse(call.args); } catch { /* leave as-is */ }
    }
    const cleanText = text.replace(m[0], '').trim();
    return { call, cleanText };
  } catch {
    return null;
  }
}

/**
 * Run the agent loop. onEvent receives delta/tool/done/error events.
 */
export async function runAgent({ userId, conversationId, userText, model, signal, onEvent }) {
  const emit = (e) => { try { onEvent?.(e); } catch {} };
  const started = Date.now();
  const runId = await store.createRun(userId, conversationId);

  try {
    const memories = await store.listMemories(userId);
    const userApiKey = await store.getUserApiKey(userId);
    const settings = await store.getUserSettings(userId);
    const { provider, name: providerName, model: modelName } = resolveModel(model);
    const history = conversationId
      ? (await store.listMessages(userId, conversationId, MAX_HISTORY))
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .map(m => ({ role: m.role, content: m.content }))
      : [];

    await store.appendMessage(userId, conversationId, { role: 'user', content: userText });

    const messages = buildMessages(history, memories.map(m => `${m.kind}: ${m.content}`), settings.customPrompt);
    const disabledTools = new Set(settings.disabledTools || []);
    const projectCtx = await discoverProjectContext(userId);
    messages[0].content += '\n' + toolPrompt(disabledTools) + skillsPromptSection() + projectContextSection(projectCtx);
    messages.push({ role: 'user', content: userText });

    // Per-user override (settings.maxIterations), else env, else default.
    const maxIter = Number(settings.maxIterations) > 0
      ? Math.min(Math.floor(Number(settings.maxIterations)), 100)
      : MAX_ITERATIONS;

    let iterations = 0;
    let emptyRetries = 0;
    let finalText = '';
    let totalUsage = null;
    let apiQuota = null;

    while (iterations < maxIter) {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      if (Date.now() - started > RUN_TIMEOUT_MS) throw new Error('Agent run timed out');
      iterations++;
      await store.updateRunIterations(runId, iterations);

      // Stream the reply live; the masker strips tool_call protocol blocks
      // so users only see real text while the model is still generating.
      let content = '';
      let usage = null;
      let quota = null;
      const mask = createToolCallMask();
      for await (const ev of provider.streamChat({
        messages, model: modelName, signal,
        apiKey: providerName === 'brainxiex' ? userApiKey || undefined : undefined,
      })) {
        if (ev.type === 'delta') {
          content += ev.text;
          const visible = mask(ev.text);
          if (visible) emit({ type: 'delta', text: visible });
        } else if (ev.type === 'reasoning') {
          emit({ type: 'reasoning', text: ev.text });
        } else if (ev.type === 'done') {
          if (ev.usage) usage = ev.usage;
          if (ev.quota) quota = ev.quota;
          if (ev.content && ev.content.length >= content.length) content = ev.content;
        }
      }
      const tail = mask.flush();
      if (tail) emit({ type: 'delta', text: tail });
      if (!content.trim()) {
        emptyRetries++;
        if (emptyRetries > MAX_EMPTY_RETRIES || signal?.aborted) throw new Error('Empty response from provider');
        emit({ type: 'delta', text: '\n\n↻ _Empty response - retrying with trimmed context…_\n\n' });
        messages.splice(0, messages.length, ...trimForRetry(messages));
        messages.push({ role: 'user', content: 'Your previous reply was empty. Continue directly with the answer - do not repeat earlier steps.' });
        continue;
      }
      if (usage) totalUsage = usage;
      if (quota) apiQuota = quota;

      const parsed = parseToolCall(content);
      if (!parsed) {
        // The model emitted a tool_call block we couldn't use (bad JSON or
        // unregistered tool name, e.g. an MCP server that isn't connected).
        // Tell it what went wrong and let it retry instead of ending the run
        // with raw protocol text as the "answer".
        if (/```tool_call\s*[\s\S]*?```/.test(content)) {
          let attempted = '';
          try { attempted = JSON.parse(content.match(/```tool_call\s*([\s\S]*?)```/)[1]).name || ''; } catch {}
          const isMcp = attempted.startsWith('mcp_');
          emit({ type: 'tool', name: attempted || '(invalid tool_call)', status: 'error', error: 'Unrecognized or malformed tool call' });
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: `Your tool_call was invalid${attempted ? ` ("${attempted}" is not a registered tool)` : ''}. `
              + (isMcp ? 'That MCP tool is unavailable - the MCP server may be disconnected; tell the user to check Integrations, or use a different approach. ' : '')
              + 'Use EXACTLY one tool from the available list with valid JSON, or answer normally without a tool_call block.\n\nContinue.',
          });
          continue;
        }
        finalText = content;
        await store.appendMessage(userId, conversationId, {
          role: 'assistant', content: finalText, tokenUsage: usage || undefined,
        });
        break;
      }

      const { call, cleanText } = parsed;
      emit({ type: 'tool', name: call.name, args: call.args, status: 'running' });
      await store.appendMessage(userId, conversationId, {
        role: 'assistant', content: cleanText || `[calling tool: ${call.name}]`,
        toolCalls: [call],
      });

      let toolResult;
      try {
        if (disabledTools.has(call.name)) throw new Error(`Tool "${call.name}" is disabled in user settings`);
        toolResult = await executeTool(call.name, call.args || {}, { userId, conversationId, signal, emit });
        emit({ type: 'tool', name: call.name, status: 'done', result: String(toolResult).slice(0, 4000) });
      } catch (err) {
        toolResult = `ERROR: ${err.message}`;
        emit({ type: 'tool', name: call.name, status: 'error', error: err.message });
      }

      await store.appendMessage(userId, conversationId, {
        role: 'tool', content: String(toolResult).slice(0, 50_000), toolCallId: call.name,
      });
      await store.audit(userId, 'tool_call', { run: runId, tool: call.name, args: call.args });

      messages.push({ role: 'assistant', content });
      messages.push({ role: 'user', content: `Tool result (${call.name}):\n${toolResult}\n\nContinue.` });
    }

    if (!finalText) {
      finalText = '(Agent reached maximum iterations without a final answer.)';
      await store.appendMessage(userId, conversationId, { role: 'assistant', content: finalText });
    }

    await store.recordUsage(userId, totalUsage);
    if (apiQuota) await store.recordApiQuota(userId, apiQuota);
    await store.finishRun(runId, { status: 'completed', iterations });
    emit({ type: 'done', text: finalText });
    return finalText;
  } catch (err) {
    await store.finishRun(runId, {
      status: err.cancelled ? 'cancelled' : 'failed',
      error: String(err.message).slice(0, 2000), iterations,
    });
    emit({ type: 'error', error: err.message, cancelled: !!err.cancelled });
    throw err;
  }
}
