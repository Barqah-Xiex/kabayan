import { buildMessages } from '../providers/brainxiex.js';
import { resolveModel } from '../providers/index.js';
import { skillsPromptSection } from '../skills/index.js';
import { discoverProjectContext, projectContextSection } from '../skills/project.js';
import { listTools, executeTool, toolNames, inferToolName } from '../tools/registry.js';
import { deviceApiUp } from '../tools/builtin.js';
import * as store from '../storage/service.js';
import { config } from '../config.js';

// Agent Runtime - controlled execution loop over JSON file storage.

const MAX_ITERATIONS = Number(process.env.KABAYAN_MAX_ITERATIONS) || 50;
const RUN_TIMEOUT_MS = Number(process.env.KABAYAN_RUN_TIMEOUT_MS) || 10 * 60 * 1000;
const MAX_HISTORY = 60;
const MAX_EMPTY_RETRIES = 2;
// Context budget: dipangkas proaktif sebelum payload melebihi kapasitas model.
const CONTEXT_CHAR_BUDGET = Number(process.env.KABAYAN_CONTEXT_BUDGET) || 56 * 1024;
const CONTEXT_KEEP_TAIL = Number(process.env.KABAYAN_CONTEXT_KEEP_TAIL) || 10;
const SINGLE_MSG_CHAR_CAP = 32 * 1024;
const CTX_NOTE_PREFIX = '[ctx-memory]';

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
  const memory = dropped.map(m => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content).slice(0, 200)}`).join('\n').slice(0, 6000);
  return [
    ...head,
    { role: 'system', content: `Temporary memory - earlier turns trimmed after an empty response:\n${memory}` },
    ...rest.slice(tailStart),
  ];
}

function msgChars(m) {
  if (typeof m.content === 'string') return m.content.length;
  if (m.content == null) return 0;
  try { return JSON.stringify(m.content).length; } catch { return 0; }
}

// Proactive context management: keep every provider call under budget.
// 1) Cap single oversized messages (e.g. giant tool results) head+tail.
// 2) Compress the oldest non-system turns into a rolling [ctx-memory]
//    system note, keeping system prompts and the recent tail intact.
// Returns the resulting payload size in chars.
function enforceContextBudget(messages, emit) {
  const total = () => messages.reduce((n, m) => n + msgChars(m), 0);
  let size = total();
  if (size <= CONTEXT_CHAR_BUDGET) return size;

  for (const m of messages) {
    if (typeof m.content === 'string' && m.content.length > SINGLE_MSG_CHAR_CAP) {
      const head = Math.floor(SINGLE_MSG_CHAR_CAP * 0.7);
      m.content = `${m.content.slice(0, head)}\n…[${m.content.length - SINGLE_MSG_CHAR_CAP} chars omitted]…\n${m.content.slice(-(SINGLE_MSG_CHAR_CAP - head))}`;
    }
  }
  size = total();
  if (size <= CONTEXT_CHAR_BUDGET) return size;

  // Ulangi sampai di bawah budget atau tidak ada lagi yang bisa dipangkas.
  for (let round = 0; round < 8 && size > CONTEXT_CHAR_BUDGET; round++) {
    const noteIdx = messages.findIndex(m =>
      m.role === 'system' && typeof m.content === 'string' && m.content.startsWith(CTX_NOTE_PREFIX));
    let priorMemory = '';
    if (noteIdx >= 0) {
      priorMemory = messages[noteIdx].content.slice(CTX_NOTE_PREFIX.length).replace(/^\n/, '');
      messages.splice(noteIdx, 1);
    }

    let headEnd = 0;
    while (headEnd < messages.length && messages[headEnd].role === 'system') headEnd++;
    const rest = messages.slice(headEnd);
    let tailStart = Math.max(1, rest.length - CONTEXT_KEEP_TAIL);
    // Don't orphan a tool result from its assistant tool_call message.
    if (rest[tailStart]?.role === 'user' && /^Tool result/.test(String(rest[tailStart].content))) tailStart--;
    if (tailStart < 1 || tailStart >= rest.length) {
      if (noteIdx >= 0) messages.splice(Math.min(noteIdx, messages.length), 0, { role: 'system', content: `${CTX_NOTE_PREFIX}\n${priorMemory}` });
      break;
    }
    const dropped = rest.slice(0, tailStart);
    const droppedSize = dropped.reduce((n, m) => n + msgChars(m), 0);
    const droppedText = dropped
      .map(m => `${m.role}: ${(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')).slice(0, 500)}`)
      .join('\n');
    const memory = `${priorMemory}\n${droppedText}`.slice(-8000);
    messages.splice(headEnd, 0, { role: 'system', content: `${CTX_NOTE_PREFIX}\n${memory}` });
    messages.splice(headEnd + 1, tailStart);
    size = total();
    if (droppedSize > 4096 || !priorMemory) {
      emit({ type: 'delta', text: `\n\n> 🗜️ Konteks dipangkas otomatis - giliran awal diringkas jadi memory note, ~${Math.round(size / 1024)}KB dikirim ke model.\n` });
    }
  }
  return size;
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
answer normally.
Attachments: when the user message contains "[Lampiran: <path> ...]" lines,
those files were uploaded by the user. Read text files with read_file
BEFORE answering anything about their content - never guess or summarize a
file you have not read. Pass the path EXACTLY as written - if it starts with
"@uploads/" keep the "@" (it marks the uploads folder, not a project file).
For binary files use run_command (e.g. python, pdftotext, ffprobe). The
public URL after the last "-" can be shared with the user.
Showing files: if the user asks you to show/display/print a file or its
content ("perlihatkan", "tampilkan", "lihat isi", "show", "print", "cat"),
your final answer MUST contain the actual file content verbatim inside a
code block - do NOT just describe or summarize it. Keep the answer focused
on the requested content.`;

async function toolPrompt(disabled = new Set()) {
  // Hide the Android-only `device` tool when the APK's local API is not
  // reachable (browser/desktop/server), so the model doesn't waste a call.
  const deviceOn = await deviceApiUp();
  const specs = listTools()
    .filter(t => !disabled.has(t.name) && (t.name !== 'device' || deviceOn))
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
export async function runAgent({ userId, conversationId, userText, images = [], model, signal, onEvent }) {
  const emit = (e) => { try { onEvent?.(e); } catch {} };
  const started = Date.now();
  const runId = await store.createRun(userId, conversationId);
  let iterations = 0;

  try {
    const memories = await store.listMemories(userId);
    const userApiKey = await store.getUserApiKey(userId);
    const settings = await store.getUserSettings(userId);
    const { provider, name: providerName, model: modelName } = await resolveModel(model, userId);
    const history = conversationId
      ? (await store.listMessages(userId, conversationId, MAX_HISTORY))
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .map(m => ({ role: m.role, content: m.content }))
      : [];

    await store.appendMessage(userId, conversationId, { role: 'user', content: userText });

    const messages = buildMessages(history, memories.map(m => `${m.kind}: ${m.content}`), settings.customPrompt);
    const disabledTools = new Set(settings.disabledTools || []);
    const projectCtx = await discoverProjectContext(userId);
    const ctxBlock = '\n' + (await toolPrompt(disabledTools)) + skillsPromptSection() + projectContextSection(projectCtx);
    if (messages[0]?.role === 'system') messages[0].content += ctxBlock;
    else messages.unshift({ role: 'system', content: ctxBlock.trim() });
    // Image attachments go as OpenAI-style content parts so vision-capable
    // models can see them; history keeps the text-only [Lampiran] refs.
    messages.push({
      role: 'user',
      content: images.length
        ? [{ type: 'text', text: userText }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
        : userText,
    });

    // Per-user override (settings.maxIterations), else env, else default.
    const maxIter = Number(settings.maxIterations) > 0
      ? Math.min(Math.floor(Number(settings.maxIterations)), 100)
      : MAX_ITERATIONS;

    let emptyRetries = 0;
    let lengthContinues = 0;
    let intentNudges = 0;
    let readNudges = 0;
    let truncatedCalls = 0;
    let readFileUsed = false;
    let pendingRead = null;
    const wantsShow = /(perlihat\w*|tampil\w*|lihat|show|print|dump|baca\w*|isi file|head\b)/i.test(String(userText));
    let finalText = '';
    let totalUsage = null;
    let apiQuota = null;
    let payloadWarned = false;

    while (iterations < maxIter) {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      if (Date.now() - started > RUN_TIMEOUT_MS) throw new Error('Agent run timed out');
      iterations++;
      await store.updateRunIterations(runId, iterations);

      // Pangkas konteks proaktif sebelum melebihi kapasitas model.
      const payloadChars = enforceContextBudget(messages, emit);
      if (!payloadWarned && payloadChars > CONTEXT_CHAR_BUDGET) {
        payloadWarned = true;
        emit({ type: 'delta', text: `\n\n> ⚠️ Konteks ~${Math.round(payloadChars / 1024)}KB masih besar - kemungkinan sebagian terpotong di sisi provider.\n` });
      }

      // Stream the reply live; the masker strips tool_call protocol blocks
      // so users only see real text while the model is still generating.
      let content = '';
      let usage = null;
      let quota = null;
      let finishReason = null;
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
          if (ev.finishReason) finishReason = ev.finishReason;
          if (ev.content && ev.content.length >= content.length) content = ev.content;
        }
      }
      const tail = mask.flush();
      if (tail) emit({ type: 'delta', text: tail });
      emit({
        type: 'context',
        chars: payloadChars,
        budget: CONTEXT_CHAR_BUDGET,
        keepTail: CONTEXT_KEEP_TAIL,
        iteration: iterations,
        usage: usage || null,
      });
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
        // Reply was cut off by the provider's length limit - keep going
        // instead of ending the run mid-sentence.
        if (finishReason === 'length' && lengthContinues < 3 && !signal?.aborted) {
          lengthContinues++;
          emit({ type: 'delta', text: '\n\n↻ _Response terpotong - melanjutkan…_\n\n' });
          messages.push({ role: 'assistant', content });
          messages.push({ role: 'user', content: 'Your previous reply was cut off by the length limit. Continue exactly where you left off - do not repeat what you already wrote.' });
          continue;
        }
        // Model described a tool call in plain text instead of emitting the
        // fenced tool_call block (e.g. "Saya Memanggil Tools run_command").
        // Nudge it to emit the real block instead of ending the run.
        const mentionedTool = content.length < 400
          ? listTools().map(t => t.name).find(n => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(content))
          : null;
        if (mentionedTool && intentNudges < 2 && !signal?.aborted
            && /(memanggil|menjalankan|panggil|call|run|execute|menggunakan|tool)/i.test(content)) {
          intentNudges++;
          emit({ type: 'tool', name: mentionedTool, status: 'error', error: 'Tool call was described as text, not emitted as tool_call block' });
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: `You mentioned "${mentionedTool}" but did not emit a tool call. Emit EXACTLY one fenced block now:\n\`\`\`tool_call\n{"name": "${mentionedTool}", "args": {...}}\n\`\`\`\nwith the correct args, then wait for the result.`,
          });
          continue;
        }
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
        // The provider cut the reply in the middle of a tool_call block -
        // opening fence is there but it never closes, so parseToolCall found
        // nothing. Roll back: the broken reply is dropped from history and the
        // model redoes the whole step fresh, instead of being shown its own
        // truncated text to patch (which just makes it give up).
        const unclosedCall = /```tool_call/.test(content) && !/```tool_call\s*[\s\S]*?```/.test(content);
        if (unclosedCall && truncatedCalls < 3 && !signal?.aborted) {
          truncatedCalls++;
          emit({ type: 'delta', text: '\n\n↻ _Tool call terpotong - mengulang dari awal…_\n\n' });
          messages.push({ role: 'assistant', content: '[reply cut off before completing]' });
          messages.push({
            role: 'user',
            content: 'Your previous reply was cut off in the middle of a tool_call block, so it was discarded entirely. '
              + 'Redo that step now from scratch with a COMPLETE fenced block - opening ```tool_call, the full JSON args, '
              + 'and the closing ``` - with valid JSON, then wait for the tool result. '
              + 'Keep each tool_call SMALL: for a large file use write_file with append=true in several chunks '
              + 'instead of one huge content arg.',
          });
          continue;
        }
        if (unclosedCall) {
          // Retries exhausted - never save raw protocol text as the answer.
          content = content.replace(/```tool_call[\s\S]*$/, '').trim();
          if (!content) {
            emit({ type: 'delta', text: '\n\n> ⚠️ _Tool call gagal diselesaikan - coba ulangi permintaan._\n' });
            break;
          }
        }
        // File was only partially read - don't accept a final answer until
        // the model pages through the rest with read_file offset/limit.
        if (pendingRead && readNudges < 8 && !signal?.aborted) {
          readNudges++;
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: `The file "${pendingRead.path}" has NOT been fully read yet - you only saw part of it. `
              + `Call read_file again now with {"path":"${pendingRead.path}","offset":${pendingRead.offset},"limit":2000} `
              + 'and keep paging until hasMore is false. Only then give your final answer.',
          });
          continue;
        }
        // User asked to see file content but the model only described it.
        // Nudge once or twice to paste the actual content in a code block.
        if (wantsShow && readFileUsed && intentNudges < 2 && !signal?.aborted
            && !/```/.test(content) && content.length < 8000) {
          intentNudges++;
          messages.push({ role: 'assistant', content });
          messages.push({
            role: 'user',
            content: 'The user asked to SEE the actual file content, but your reply only described it. '
              + 'Output the file content verbatim inside a fenced code block now, using the content from the read_file tool result. '
              + 'Do not just summarize or describe it.',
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
        if (call.name === 'read_file' && !String(toolResult).startsWith('ERROR')) readFileUsed = true;
        emit({ type: 'tool', name: call.name, status: 'done', result: String(toolResult).slice(0, 4000) });
      } catch (err) {
        toolResult = `ERROR: ${err.message}`;
        emit({ type: 'tool', name: call.name, status: 'error', error: err.message });
      }

      // Track unfinished read_file paging so a premature final answer gets
      // nudged back into reading the remaining lines.
      if (call.name === 'read_file') {
        try {
          const r = JSON.parse(String(toolResult));
          pendingRead = r.hasMore && r.nextOffset ? { path: r.path, offset: r.nextOffset } : null;
        } catch { pendingRead = null; }
      }

      await store.appendMessage(userId, conversationId, {
        role: 'tool', content: String(toolResult).slice(0, 50_000), toolCallId: call.name,
      });
      await store.audit(userId, 'tool_call', { run: runId, tool: call.name, args: call.args });

      messages.push({ role: 'assistant', content });
      messages.push({ role: 'user', content: `Tool result (${call.name}):\n${toolResult}\n\nContinue.` });
    }

    if (!finalText) {
      // Step limit hit mid-work - don't dead-end on a placeholder. Ask for a
      // wrap-up summary so the run ends with something useful instead.
      emit({ type: 'delta', text: '\n\n↻ _Batas langkah tercapai - minta ringkasan…_\n\n' });
      messages.push({
        role: 'user',
        content: 'You have reached the maximum number of steps for this run. Do NOT call any more tools - '
          + 'give the user a final summary now: what was accomplished, what is still missing, '
          + 'and what they should ask you to do next.',
      });
      let wrap = '';
      const wrapMask = createToolCallMask();
      try {
        for await (const ev of provider.streamChat({
          messages, model: modelName, signal,
          apiKey: providerName === 'brainxiex' ? userApiKey || undefined : undefined,
        })) {
          if (ev.type === 'delta') {
            wrap += ev.text;
            const visible = wrapMask(ev.text);
            if (visible) emit({ type: 'delta', text: visible });
          }
        }
      } catch { /* fall through to placeholder */ }
      finalText = wrap.trim() || '(Agent reached maximum iterations without a final answer.)';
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
