// Tool Registry - modular registration and validated execution.
// Every tool declares name, description, JSON schema, permission, timeout.

const TOOLS = new Map();

export function registerTool(def) {
  for (const k of ['name', 'description', 'parameters', 'handler']) {
    if (def[k] === undefined) throw new Error(`Tool missing ${k}`);
  }
  TOOLS.set(def.name, {
    permission: 'user',
    timeoutMs: 15000,
    source: 'builtin',
    ...def,
  });
}

export function removeTool(name) {
  return TOOLS.delete(name);
}

export function listTools() {
  return [...TOOLS.values()].map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    source: t.source,
    permission: t.permission,
  }));
}

export function toolNames() {
  return [...TOOLS.keys()];
}

// Best-effort tool inference when a model emits args without a "name"
// field (observed with brainxiex models). Matches when the object's keys
// cover exactly one tool's required params and it has no 'name'/'args' keys.
export function inferToolName(obj) {
  if (!obj || typeof obj !== 'object' || obj.name !== undefined || obj.args !== undefined) return null;
  const keys = Object.keys(obj);
  const matches = [];
  for (const [name, tool] of TOOLS) {
    const props = tool.parameters?.properties || {};
    const required = Object.entries(props).filter(([, s]) => s.required).map(([k]) => k);
    if (required.length && required.every(k => keys.includes(k))) matches.push(name);
  }
  return matches.length === 1 ? matches[0] : null;
}

function validate(args, schema) {
  if (!schema || typeof schema !== 'object') return args || {};
  // Schemas without declared properties pass args through untouched
  // (used by custom HTTP tools that accept arbitrary arguments).
  const props = schema.properties || {};
  if (Object.keys(props).length === 0) return args || {};
  const out = {};
  for (const [key, spec] of Object.entries(schema.properties || {})) {
    const v = args?.[key];
    if (v === undefined) {
      if (spec.required) throw new Error(`Missing required argument: ${key}`);
      continue;
    }
    const t = spec.type;
    const ok =
      (t === 'string' && typeof v === 'string') ||
      (t === 'number' && typeof v === 'number' && isFinite(v)) ||
      (t === 'integer' && Number.isInteger(v)) ||
      (t === 'boolean' && typeof v === 'boolean') ||
      (t === 'array' && Array.isArray(v)) ||
      (t === 'object' && typeof v === 'object' && v !== null);
    if (!ok) throw new Error(`Argument ${key} must be ${t}`);
    if (t === 'string' && spec.maxLength && v.length > spec.maxLength) {
      throw new Error(`Argument ${key} exceeds maxLength ${spec.maxLength}`);
    }
    out[key] = v;
  }
  return out;
}

export async function executeTool(name, args, ctx = {}) {
  const tool = TOOLS.get(name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const clean = validate(args, tool.parameters);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), tool.timeoutMs);
  try {
    const result = await tool.handler(clean, { ...ctx, signal: ctrl.signal });
    return typeof result === 'string' ? result : JSON.stringify(result);
  } finally {
    clearTimeout(timer);
  }
}
