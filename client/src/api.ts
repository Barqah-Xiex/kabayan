const TOKEN_KEY = 'kabayan_token';

export function getToken() { return localStorage.getItem(TOKEN_KEY); }
export function setToken(t: string | null) {
  if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY);
}

async function req<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as any).error || `HTTP ${res.status}`);
  return data as T;
}

export interface User { id: string; email: string; display_name: string }
export interface Conversation {
  id: string; title: string; model: string;
  created_at: string; updated_at: string; message_count?: number;
}
export interface ChatMessage {
  id?: number; role: 'user' | 'assistant' | 'tool' | 'system';
  content: string; tool_calls?: any; tool_call_id?: string | null;
  created_at?: string;
}
export interface Memory { id: string; kind: string; content: string; created_at: string; updated_at: string }

export interface ToolInfo { name: string; description: string; parameters?: any; source?: string; permission?: string }
export interface SshConfig { host: string; user?: string | null; port?: number; remotePath: string; identityFile?: string | null; password?: string | null }
export interface McpServerInfo { name: string; transport?: 'http' | 'stdio'; url?: string; command?: string; args?: string[]; cwd?: string; managed: 'env' | 'file'; state: string; tools: number; error?: string | null }
export interface CustomToolInfo { name: string; description?: string; url: string; method?: string }
export interface ModelInfo { id: string; name: string; provider: string }
export interface CustomProvider { id: string; name: string; baseUrl: string; apiKey?: string; models?: string[] }

export const api = {
  listModels: () => req<{ models: ModelInfo[]; default: string }>('/api/models'),
  listTools: () => req<{ tools: ToolInfo[]; skills: { name: string; description: string }[]; providers: { id: string; name: string; configured: boolean }[] }>('/api/tools'),
  oauthStatus: () => req<{ brainxiex: boolean; clientId: string | null }>('/api/auth/oauth-status'),
  brainxiexLoginUrl: () => '/api/auth/brainxiex/start',
  brainxiexTokenUrl: () => req<{ url: string }>('/api/auth/brainxiex/token-url'),
  brainxiexTokenLogin: (access_token: string, refresh_token?: string) =>
    req<{ token: string; user: User }>('/api/auth/brainxiex/token', { method: 'POST', body: JSON.stringify({ access_token, refresh_token }) }),
  deviceStart: () => req<{ device_code: string; verification_uri_complete: string; interval: number; expires_in: number }>('/api/auth/device/start', { method: 'POST', body: '{}' }),
  devicePoll: (device_code: string) => req<{ status: string; token?: string; user?: User }>('/api/auth/device/poll', { method: 'POST', body: JSON.stringify({ device_code }) }),
  apikeyStatus: () => req<{ hasKey: boolean; source: string | null }>('/api/auth/apikey-status'),
  usage: () => req<{ usage: { requests?: number; totalTokens?: number; quota?: { remaining?: number }; limit?: { remaining?: number; checkedAt?: string } } }>('/api/usage'),
  saveApikey: (key: string) => req('/api/auth/apikey', { method: 'POST', body: JSON.stringify({ key }) }),
  clearApikey: () => req('/api/auth/apikey', { method: 'DELETE' }),
  register: (email: string, password: string, displayName: string) =>
    req<{ token: string; user: User }>('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password, displayName }) }),
  login: (email: string, password: string) =>
    req<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => req('/api/auth/logout', { method: 'POST', body: '{}' }),
  me: () => req<{ user: User }>('/api/auth/me'),
  listConversations: () => req<{ conversations: Conversation[] }>('/api/conversations'),
  createConversation: (title?: string) => req<Conversation>('/api/conversations', { method: 'POST', body: JSON.stringify({ title }) }),
  getConversation: (id: string) => req<{ conversation: Conversation }>(`/api/conversations/${id}`),
  deleteConversation: (id: string) => req(`/api/conversations/${id}`, { method: 'DELETE' }),
  purgeConversations: (seconds: number) => req<{ deleted: number; cutoff: string }>('/api/conversations/purge', { method: 'POST', body: JSON.stringify({ seconds }) }),
  listMessages: (id: string) => req<{ messages: ChatMessage[] }>(`/api/conversations/${id}/messages`),
  listMemories: () => req<{ memories: Memory[] }>('/api/memories'),
  addMemory: (content: string, kind = 'note') => req('/api/memories', { method: 'POST', body: JSON.stringify({ content, kind }) }),
  deleteMemory: (id: string) => req(`/api/memories/${id}`, { method: 'DELETE' }),
  getSettings: () => req<{ settings: { customPrompt?: string; projectPath?: string | null; ssh?: SshConfig | null; disabledTools?: string[]; maxIterations?: number | null; customProviders?: CustomProvider[] }; cwd?: string; defaultSystemPrompt?: string }>('/api/settings'),
  saveSettings: (patch: { customPrompt?: string; projectPath?: string | null; ssh?: SshConfig | null; disabledTools?: string[]; maxIterations?: number | null; customProviders?: CustomProvider[] }) =>
    req<{ settings: { customPrompt?: string; projectPath?: string | null; customProviders?: CustomProvider[] } }>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  testProvider: (b: { baseUrl: string; apiKey?: string }) =>
    req<{ models: string[] }>('/api/providers/test', { method: 'POST', body: JSON.stringify(b) }),
  getEnv: () => req<{ path: string; exists: boolean; text: string }>('/api/env'),
  saveEnv: (text: string) => req<{ ok: boolean; restartRequired?: boolean }>('/api/env', { method: 'PUT', body: JSON.stringify({ text }) }),
  browseFs: (path?: string) => req<{ path: string; parent: string | null; dirs: string[]; home?: string; roots?: { path: string; label: string }[] }>(`/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  mkdirFs: (b: { path: string; name: string }) => req<{ ok: boolean; path: string }>('/api/fs/mkdir', { method: 'POST', body: JSON.stringify(b) }),
  browseRemote: (path?: string) => req<{ path: string; parent: string | null; dirs: string[] }>(`/api/fs/browse-remote${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  listIntegrations: () => req<{ mcp: McpServerInfo[]; customTools: CustomToolInfo[]; tools: ToolInfo[] }>('/api/integrations'),
  addMcpServer: (b: { name: string; url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string }) =>
    req('/api/mcp/servers', { method: 'POST', body: JSON.stringify(b) }),
  removeMcpServer: (name: string) => req(`/api/mcp/servers/${name}`, { method: 'DELETE' }),
  reconnectMcp: (name: string) => req(`/api/mcp/servers/${name}/reconnect`, { method: 'POST', body: '{}' }),
  addCustomTool: (b: { name: string; description?: string; url: string; method?: string; headers?: Record<string, string>; parameters?: string }) =>
    req('/api/custom-tools', { method: 'POST', body: JSON.stringify(b) }),
  removeCustomTool: (name: string) => req(`/api/custom-tools/${name}`, { method: 'DELETE' }),
  testCustomTool: (name: string) => req<{ status: number; ok: boolean; sample: string }>(`/api/custom-tools/${name}/test`, { method: 'POST', body: '{}' }),
  listSkills: () => req<{ skills: { name: string; description: string; source: string; readonly: boolean; path?: string }[] }>('/api/skills'),
  getSkill: (name: string) => req<{ skill: { name: string; description: string; body: string; source: string; readonly: boolean } }>(`/api/skills/${name}`),
  createSkill: (b: { name: string; description?: string; body: string }) => req('/api/skills', { method: 'POST', body: JSON.stringify(b) }),
  updateSkill: (name: string, b: { name?: string; description?: string; body: string }) => req(`/api/skills/${name}`, { method: 'PUT', body: JSON.stringify(b) }),
  deleteSkill: (name: string) => req(`/api/skills/${name}`, { method: 'DELETE' }),
  terminalCreate: () => req<{ id: string; cwd: string; pty?: boolean }>('/api/terminal', { method: 'POST', body: '{}' }),
  terminalInput: (id: string, data: string) => req(`/api/terminal/${id}/input`, { method: 'POST', body: JSON.stringify({ data }) }),
  terminalKill: (id: string) => req(`/api/terminal/${id}`, { method: 'DELETE' }),
  listTasks: () => req<{ tasks: TaskInfo[] }>('/api/tasks'),
  createTask: (b: TaskInput) => req<{ task: TaskInfo }>('/api/tasks', { method: 'POST', body: JSON.stringify(b) }),
  updateTask: (id: string, b: Partial<TaskInput> & { enabled?: boolean; reset?: boolean }) =>
    req<{ task: TaskInfo }>(`/api/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(b) }),
  deleteTask: (id: string) => req(`/api/tasks/${id}`, { method: 'DELETE' }),
  runTaskNow: (id: string) => req<{ started: boolean; task: TaskInfo }>(`/api/tasks/${id}/run`, { method: 'POST', body: '{}' }),
  listAgents: () => req<{ agents: AgentInfo[] }>('/api/agents'),
  createAgent: (b: AgentInput) => req<{ agent: AgentInfo }>('/api/agents', { method: 'POST', body: JSON.stringify({ agent: b }) }),
  updateAgent: (id: string, b: AgentInput) => req<{ agent: AgentInfo }>(`/api/agents/${id}`, { method: 'PUT', body: JSON.stringify({ agent: b }) }),
  deleteAgent: (id: string) => req(`/api/agents/${id}`, { method: 'DELETE' }),
};

export interface AgentInfo {
  id: string; name: string; description: string;
  system_prompt: string; model: string | null;
  tools: string[] | null; conversation_id: string | null; created_at: string;
}
export interface AgentInput {
  name: string; description?: string; system_prompt?: string;
  model?: string | null; tools?: string[] | null;
}

export interface TaskSchedule { kind: 'interval' | 'cron' | 'once'; everyMs?: number; expr?: string; at?: string }
export interface TaskInfo {
  id: string; name: string; prompt: string;
  schedule: TaskSchedule; schedule_desc?: string;
  enabled: boolean; status: string;
  model: string | null;
  retry: { max: number; backoff_ms: number };
  conversation_id: string | null;
  next_run_at: string | null; last_run_at: string | null;
  last_status: string | null; last_error: string | null; last_result: string | null;
  run_count: number; fail_count: number; retry_attempt: number;
  created_at: string; updated_at?: string;
}
export interface TaskInput {
  name: string; prompt: string;
  schedule: TaskSchedule;
  model?: string | null;
  enabled?: boolean;
  retry?: { max?: number; backoff_ms?: number };
}

export interface FileDiffLine { t: ' ' | '-' | '+'; text: string; oldNo?: number; newNo?: number }
export interface FileDiffHunk { oldStart: number; newStart: number; lines: FileDiffLine[] }
export interface FileEditEvent {
  type: 'file'; path: string; action: 'create' | 'write' | 'edit' | 'read';
  diff?: { added: number; removed: number; hunks: FileDiffHunk[] };
  lines?: number;
}

export interface CommandEvent {
  type: 'command'; command: string;
  status: 'running' | 'done' | 'error';
  output?: string; exitCode?: number; durationMs?: number; timedOut?: boolean;
}

export interface DownloadEvent {
  type: 'download'; path: string; name: string; size: number; mime?: string;
}

// Authenticated file download - plain <a href> can't send the Bearer token,
// so fetch the blob and hand the browser an object URL.
export async function downloadFile(path: string, name?: string): Promise<void> {
  const res = await fetch(`/api/files/download?path=${encodeURIComponent(path)}`, {
    headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {},
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error((d as any).error || `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || path.split('/').pop() || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface ChatEvents {
  onMeta?: (conversationId: string) => void;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
  onTool?: (e: { name: string; args?: any; status: string; error?: string; result?: string }) => void;
  onFile?: (e: FileEditEvent) => void;
  onCommand?: (e: CommandEvent) => void;
  onDownload?: (e: DownloadEvent) => void;
  onContext?: (e: { chars?: number; budget?: number; keepTail?: number; iteration?: number; usage?: any }) => void;
  onDone?: (conversationId?: number) => void;
  onError?: (message: string) => void;
}

export interface Attachment {
  path: string
  name: string
  size: number
  mime: string
  url?: string | null
}

// Raw binary upload - files land in <project>/uploads/ on the server.
export async function uploadFile(file: File): Promise<Attachment> {
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'x-file-name': encodeURIComponent(file.name),
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
    },
    body: file,
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((d as any).error || `HTTP ${res.status}`);
  return d as Attachment;
}

// POST /api/chat with SSE streaming
export async function streamChat(message: string, conversationId: string | null, ev: ChatEvents, model?: string, signal?: AbortSignal, attachments?: Attachment[]): Promise<void> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
    },
    body: JSON.stringify({ message, conversationId, ...(model ? { model } : {}), ...(attachments?.length ? { attachments } : {}) }),
    signal,
  });
  if (!res.ok || !res.body) {
    const d = await res.json().catch(() => ({}));
    throw new Error((d as any).error || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    let event = '';
    for (const part of parts) {
      event = '';
      for (const line of part.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          let data: any = {};
          try { data = JSON.parse(line.slice(5).trim()); } catch { continue; }
          if (event === 'meta') ev.onMeta?.(data.conversationId);
          else if (event === 'delta') ev.onDelta?.(data.text || '');
          else if (event === 'reasoning') ev.onReasoning?.(data.text || '');
          else if (event === 'tool') ev.onTool?.(data);
          else if (event === 'file') ev.onFile?.(data);
          else if (event === 'command') ev.onCommand?.(data);
          else if (event === 'download') ev.onDownload?.(data);
          else if (event === 'context') ev.onContext?.(data);
          else if (event === 'done') ev.onDone?.(data.conversationId);
          else if (event === 'error') ev.onError?.(data.error || 'Agent error');
        }
      }
    }
  }
}
