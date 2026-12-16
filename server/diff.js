// Line-based diff (LCS) → unified hunks for UI rendering.
// Zero dependencies. Caps input size; falls back to whole-file replace.

const MAX_CELLS = 9_000_000; // n*m budget for the DP table
const CONTEXT = 3;

function opsFromLcs(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', text: a[i] }); i++; }
    else { ops.push({ t: '+', text: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: '-', text: a[i++] });
  while (j < m) ops.push({ t: '+', text: b[j++] });
  return ops;
}

/**
 * unifiedDiff(oldText, newText) →
 * { added, removed, hunks: [{ oldStart, newStart, lines: [{t:' '|'-'|'+', text, oldNo?, newNo?}] }] }
 */
export function unifiedDiff(oldText, newText) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  if (a.length === 1 && a[0] === '') a.length = 0;
  if (b.length === 1 && b[0] === '') b.length = 0;
  // Trailing newline produces a phantom empty last line on both sides - harmless.
  const ops = a.length * b.length > MAX_CELLS
    ? [
        ...a.map(t => ({ t: '-', text: t })),
        ...b.map(t => ({ t: '+', text: t })),
      ]
    : opsFromLcs(a, b);

  let added = 0, removed = 0;
  for (const o of ops) { if (o.t === '+') added++; else if (o.t === '-') removed++; }

  // Group change ops into hunks with CONTEXT lines of surrounding context.
  const changeIdx = [];
  ops.forEach((o, i) => { if (o.t !== ' ') changeIdx.push(i); });
  if (!changeIdx.length) return { added: 0, removed: 0, hunks: [] };

  const groups = [];
  let start = changeIdx[0], prev = changeIdx[0];
  for (const idx of changeIdx.slice(1)) {
    if (idx - prev > CONTEXT * 2 + 1) { groups.push([start, prev]); start = idx; }
    prev = idx;
  }
  groups.push([start, prev]);

  // Assign old/new line numbers across the whole op stream once.
  let oldNo = 1, newNo = 1;
  const numbered = ops.map(o => {
    const row = { t: o.t, text: o.text };
    if (o.t !== '+') row.oldNo = oldNo++;
    if (o.t !== '-') row.newNo = newNo++;
    return row;
  });

  const hunks = groups.map(([s, e]) => {
    const from = Math.max(0, s - CONTEXT);
    const to = Math.min(ops.length - 1, e + CONTEXT);
    const lines = numbered.slice(from, to + 1);
    return {
      oldStart: numbered[from].oldNo ?? 1,
      newStart: numbered[from].newNo ?? 1,
      lines,
    };
  });

  return { added, removed, hunks };
}
