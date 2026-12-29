import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  api, streamChat, getToken, setToken, uploadFile, downloadFile,
  type User, type Conversation, type ChatMessage, type Memory, type ModelInfo, type FileEditEvent, type CommandEvent, type CustomProvider,
  type Attachment, type DownloadEvent,
  type McpServerInfo, type CustomToolInfo, type ToolInfo, type SshConfig,
  type TaskInfo, type TaskInput, type TaskSchedule,
  type AgentInfo, type AgentInput,
} from './api'

const INPUT_PLACEHOLDERS = [
  'Waduh, perkara apa lagi nih? Ceritakan!',
  'Tenang, jangan panik. Kabayan belum makan, tapi masih bisa mikir.',
  'Ada masalah? Siapa tahu akal Kabayan lebih panjang.',
  'Mau cari solusi atau bikin masalah baru?',
  'Coba ceritakan, jangan cuma dipendam.',
  'Wah, ini sepertinya butuh akal tambahan.',
  'Ada ide? Jangan sampai Kabayan kalah pintar.',
  'Apa yang sedang kita akali hari ini?',
  'Silakan keluarkan isi kepala, jangan disimpan semua.',
  'Hmm... menarik. Coba kita pikirkan sambil santai.',
  'Pekerjaan berat? Kita akali biar terasa ringan.',
  'Jangan buru-buru menyerah, akal masih gratis!',
  'Mau tanya apa? Jangan sungkan, Kabayan juga penasaran.',
  'Waduh, sepertinya ada petualangan baru.',
  'Sok, keluarkan misinya. Kabayan siap beraksi!',
  'Kalau bisa dipermudah, kenapa harus dibuat pusing?',
  'Punya rencana besar? Kabayan siap jadi penasihat.',
  'Coba kasih teka-teki, siapa tahu Kabayan lagi beruntung.',
]

// ---------- Desktop window chrome (Electron frameless) ----------
type DeskBridge = {
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  isMaximized: () => Promise<boolean>
  onMaximizeChange: (cb: (v: boolean) => void) => () => void
  checkUpdate: () => Promise<string>
  installUpdate: () => Promise<boolean>
  updateState: () => Promise<{ version: string } | null>
  onUpdateProgress: (cb: (e: { stage: string; received?: number; total?: number; percent?: number; version?: string }) => void) => () => void
  clipboardWrite?: (text: string) => Promise<boolean>
  clipboardRead?: () => Promise<string>
}
const deskBridge = (): DeskBridge | null => (window as any).kabayanDesktop || null

// navigator.clipboard only exists in secure contexts (https/localhost).
// When the desktop app is served over plain http (LAN IP, custom scheme)
// it is undefined - fall back to execCommand so copy still works.
async function copyText(text: string): Promise<boolean> {
  // Electron desktop: native clipboard via IPC - most reliable, no
  // secure-context/focus quirks of navigator.clipboard on Windows.
  try {
    const d = deskBridge()
    if (d?.clipboardWrite && await d.clipboardWrite(text)) return true
  } catch { /* fall through */ }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall through to execCommand */ }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, ta.value.length)
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch { return false }
}

function DesktopTitleBar() {
  const [max, setMax] = useState(false)
  useEffect(() => {
    const d = deskBridge()
    if (!d) return
    document.documentElement.classList.add('kabayan-desktop')
    d.isMaximized().then(setMax).catch(() => {})
    const unsub = d.onMaximizeChange(setMax)
    return () => { document.documentElement.classList.remove('kabayan-desktop'); unsub() }
  }, [])
  const d = deskBridge()
  if (!d) return null
  const btn = 'flex items-center justify-center w-10 h-9 text-secondary/70 hover:text-secondary hover:bg-base-300 transition-colors'
  return (
    <div
      className="h-9 shrink-0 flex items-center bg-base-100 border-b border-base-300 select-none"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      onDoubleClick={() => d.toggleMaximize()}
    >
      <div className="flex items-center gap-2 px-3 pointer-events-none">
        <img src="/icons/icon-192.png" alt="" className="w-5 h-5 rounded" />
        <span className="text-xs font-black tracking-wide text-secondary">KABAYAN</span>
      </div>
      <div className="flex-1" />
      <div className="flex items-stretch" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <button className={btn} onClick={() => d.minimize()} aria-label="Minimize" title="Minimize">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M1 6h10"/></svg>
        </button>
        <button className={btn} onClick={() => d.toggleMaximize()} aria-label={max ? 'Restore' : 'Maximize'} title={max ? 'Restore' : 'Maximize'}>
          {max ? (
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2"><rect x="3" y="1" width="8" height="8" rx="1"/><path d="M1 4v6a1 1 0 0 0 1 1h6"/></svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2"><rect x="1.5" y="1.5" width="9" height="9" rx="1"/></svg>
          )}
        </button>
        <button className={`${btn} hover:bg-red-500/90 hover:text-white`} onClick={() => d.close()} aria-label="Close" title="Close">
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M2 2l8 8M10 2l-8 8"/></svg>
        </button>
      </div>
    </div>
  )
}

function DeskShell({ children }: { children: ReactNode }) {
  if (!deskBridge()) return <>{children}</>
  return (
    <div className="h-full flex flex-col bg-base-200 overflow-hidden">
      <DesktopTitleBar />
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">{children}</div>
    </div>
  )
}

// ---------- Markdown ----------
function Markdown({ text }: { text: string }) {
  return (
    <div className="md-body">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]}>{text}</ReactMarkdown>
    </div>
  )
}

// ---------- Auth (Brainxiex OAuth - device flow primary, token paste fallback) ----------
function AuthScreen({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [oauthOn, setOauthOn] = useState<boolean | null>(null)
  const [token, setTokenInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deviceState, setDeviceState] = useState<null | 'waiting' | 'approved'>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current) }, [])

  useEffect(() => {
    api.oauthStatus().then(r => setOauthOn(r.brainxiex)).catch(() => setOauthOn(false))
  }, [])

  const startDeviceFlow = async () => {
    setError(''); setDeviceState('waiting')
    try {
      const d = await api.deviceStart()
      window.open(d.verification_uri_complete, '_blank', 'noopener')
      const deadline = Date.now() + (d.expires_in || 600) * 1000
      const interval = Math.max(3, d.interval || 5) * 1000
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = setInterval(async () => {
        if (Date.now() > deadline) {
          if (pollRef.current) clearInterval(pollRef.current)
          setDeviceState(null); setError('Login expired - coba lagi.')
          return
        }
        try {
          const r = await api.devicePoll(d.device_code)
          if (r.status === 'approved' && r.token) {
            if (pollRef.current) clearInterval(pollRef.current)
            setToken(r.token)
            setDeviceState('approved')
            onLoggedIn()
          } else if (r.status === 'denied') {
            if (pollRef.current) clearInterval(pollRef.current)
            setDeviceState(null); setError('Login ditolak di Brainxiex.')
          }
        } catch { /* transient poll error - keep polling */ }
      }, interval)
    } catch (err: any) {
      setDeviceState(null); setError(err.message)
    }
  }

  const openAuthorize = async () => {
    try {
      const { url } = await api.brainxiexTokenUrl()
      window.open(url, '_blank', 'noopener')
    } catch (err: any) { setError(err.message) }
  }

  const submitToken = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token.trim()) return
    setBusy(true); setError('')
    try {
      const r = await api.brainxiexTokenLogin(token.trim())
      setToken(r.token)
      onLoggedIn()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="h-full flex items-center justify-center bg-base-200 p-4 overflow-y-auto">
      <div className="w-full max-w-sm rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-8">
        <div className="text-center mb-6">
          <img src="/icons/icon-192.png" alt="KABAYAN" className="w-16 h-16 mx-auto rounded-2xl mb-3" />
          <div className="text-4xl font-black tracking-tight text-secondary">KABAYAN</div>
          <p className="text-sm opacity-60 mt-1">AI Agent</p>
          <p className="text-xs opacity-40">By Brainxiex Development</p>
          <p className="text-xs italic opacity-50 mt-2">"Think Clever. Find A Way."</p>
        </div>

        {oauthOn === null && <div className="flex justify-center"><span className="loading loading-spinner text-secondary" /></div>}
        {oauthOn === false && (
          <p className="text-sm text-error text-center">Brainxiex login is not configured on this server.</p>
        )}
        {oauthOn && (
          <>
            <button className="kx-btn kx-btn-primary w-full" onClick={startDeviceFlow} disabled={deviceState === 'waiting'}>
              {deviceState === 'waiting'
                ? <><span className="loading loading-spinner loading-xs" /> Menunggu approval di Brainxiex…</>
                : <><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg> Login with Brainxiex</>}
            </button>
            {deviceState === 'waiting' && (
              <p className="text-[11px] opacity-50 mt-3 text-center">
                Halaman verifikasi Brainxiex sudah dibuka - approve untuk melanjutkan.
              </p>
            )}
            {error && <div className="rounded-lg border border-error/40 bg-error/10 text-error text-xs px-3 py-2 mt-3">{error}</div>}

            <details className="mt-4">
              <summary className="text-[11px] opacity-50 cursor-pointer text-center">Login manual dengan access token</summary>
              <form onSubmit={submitToken} className="flex flex-col gap-2 mt-2">
                <button type="button" className="kx-btn kx-btn-ghost kx-btn-sm w-full" onClick={openAuthorize}>
                  Buka halaman authorize (mode token)
                </button>
                <input className="kx-field font-mono text-xs" type="password" placeholder="Paste access token (bx_access_…)"
                  value={token} onChange={e => setTokenInput(e.target.value)} />
                <button className="kx-btn kx-btn-dark w-full" disabled={busy || !token.trim()}>
                  {busy ? '…' : 'Connect'}
                </button>
              </form>
            </details>
          </>
        )}
      </div>
    </div>
  )
}

// ---------- API key banner ----------
function ApiKeyBanner({ onSaved }: { onSaved: () => void }) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!key.trim()) return
    setBusy(true); setError('')
    try {
      await api.saveApikey(key.trim())
      onSaved()
    } catch (err: any) { setError(err.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="border-b border-warning/40 bg-warning/10 px-4 py-2.5">
      <form onSubmit={save} className="max-w-3xl mx-auto flex flex-col sm:flex-row gap-2 items-center">
        <span className="text-xs font-semibold whitespace-nowrap">🔑 No Brainxiex API key - using server key.</span>
        <input className="kx-field flex-1 !py-1.5 text-xs" type="password" placeholder="Paste your Brainxiex API key"
          value={key} onChange={e => setKey(e.target.value)} />
        <button className="kx-btn kx-btn-dark kx-btn-sm" disabled={busy || !key.trim()}>
          {busy ? '…' : 'Connect'}
        </button>
        {error && <span className="text-xs text-error">{error}</span>}
      </form>
    </div>
  )
}

// ---------- Sidebar ----------
const MenuIcon = ({ children }: { children: ReactNode }) => (
  <svg className="w-3.5 h-3.5 shrink-0 text-secondary" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
)

function Sidebar(props: {
  conversations: Conversation[]
  activeId: string | null
  memories: Memory[]
  user: User | null
  onSelect: (id: string) => void
  onNew: () => void
  ssh?: SshConfig | null
  onDelete: (id: string) => void
  onDeleteMemory: (id: string) => void
  onAddMemory: (content: string) => void
  onLogout: () => void
  tools: { name: string; description: string }[]
  skills: { name: string; description: string }[]
  onOpenTerminal: () => void
  onOpenDebug: () => void
  onOpenPersona: () => void
  onOpenProviders: () => void
  onOpenProject: () => void
  onOpenSsh: () => void
  onOpenIntegrations: () => void
  onOpenEnv: () => void
  onOpenSkills: () => void
  onOpenGuide: () => void
  onOpenGuild: () => void
  onOpenProfile: () => void
  onOpenTasks: () => void
  onOpenAgents: () => void
  disabledTools: string[]
  onToggleTool: (name: string) => void
  onPurged: () => void
  open: boolean
  onClose: () => void
}) {
  const [memText, setMemText] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [histAge, setHistAge] = useState('30')
  const [histUnit, setHistUnit] = useState('86400')
  const [histBusy, setHistBusy] = useState(false)
  const [histMsg, setHistMsg] = useState('')
  const HIST_UNITS: [string, string][] = [['1', 'detik'], ['60', 'menit'], ['3600', 'jam'], ['86400', 'hari'], ['604800', 'minggu'], ['2592000', 'bulan'], ['31536000', 'tahun']]
  const purgeHistory = async () => {
    const n = Number(histAge)
    if (!n || n <= 0) { setHistMsg('Umur tidak valid'); return }
    const secs = n * Number(histUnit)
    const unitLabel = HIST_UNITS.find(([v]) => v === histUnit)?.[1] || ''
    if (!window.confirm(`Hapus semua percakapan yang aktivitas terakhirnya lebih dari ${histAge} ${unitLabel}? Tindakan ini permanen.`)) return
    setHistBusy(true); setHistMsg('')
    try {
      const r = await api.purgeConversations(secs)
      setHistMsg(`${r.deleted} percakapan dihapus`)
      props.onPurged()
    } catch (e: any) { setHistMsg(e.message) }
    finally { setHistBusy(false) }
  }
  const [usage, setUsage] = useState<{ requests?: number; totalTokens?: number; limit?: { remaining?: number } } | null>(null)
  const [upd, setUpd] = useState<{ stage: string; percent: number; version?: string } | null>(null)
  useEffect(() => {
    api.usage().then(r => setUsage(r.usage)).catch(() => {})
  }, [])
  useEffect(() => {
    const d = deskBridge()
    if (!d?.onUpdateProgress) return
    // A postponed update is re-announced on every app start.
    d.updateState?.().then(s => {
      if (s?.version) setUpd({ stage: 'ready', percent: -1, version: s.version })
    }).catch(() => {})
    return d.onUpdateProgress((e) => {
      if (e.stage === 'download' || e.stage === 'install') {
        setUpd({ stage: e.stage, percent: e.percent ?? -1 })
      } else if (e.stage === 'ready') {
        setUpd({ stage: 'ready', percent: -1, version: e.version })
      } else {
        setUpd(u => (u?.stage === 'ready' ? u : null))
      }
    })
  }, [])
  // "Ready" toast auto-dismisses after 5 minutes; the payload stays on disk
  // so the notification comes back on the next launch if the user postpones.
  useEffect(() => {
    if (upd?.stage !== 'ready') return
    const t = setTimeout(() => setUpd(u => (u?.stage === 'ready' ? null : u)), 5 * 60 * 1000)
    return () => clearTimeout(t)
  }, [upd?.stage, upd?.version])
  const remaining = usage?.limit?.remaining
  return (
    <>
      {props.open && <div className="drawer-backdrop fixed inset-0 bg-black/60 z-30 lg:hidden" onClick={props.onClose} />}
      <aside className={`fixed inset-y-0 left-0 z-40 w-72 bg-base-100 border-r border-base-300 flex flex-col
        transform transition-transform ${props.open ? 'translate-x-0 lg:static' : '-translate-x-full'}`}>
        <div className="p-4 border-b border-base-300 flex items-start">
          <div className="flex-1">
            <h1 className="text-2xl font-black tracking-tight text-secondary">KABAYAN</h1>
            <p className="text-[11px] opacity-60">AI Agent · By Brainxiex Development</p>
            <p className="text-[10px] italic opacity-40">"Think Clever. Find A Way."</p>
          </div>
          <button className="kx-btn kx-btn-ghost kx-btn-icon kx-btn-sm" onClick={props.onClose} aria-label="Close sidebar">✕</button>
        </div>

        <div className="p-3 flex flex-col gap-1.5">
          <button className="kx-btn kx-btn-primary w-full" onClick={props.onNew}>
            <MenuIcon><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></MenuIcon>
            New conversation
          </button>
          <button
            className={`kx-btn w-full ${props.ssh ? 'kx-btn-dark' : 'kx-btn-ghost'}`}
            onClick={props.onOpenSsh}
            title={props.ssh ? `SSH terhubung: ${props.ssh.user ? props.ssh.user + '@' : ''}${props.ssh.host}` : 'Connect ke server remote via SSH'}>
            <MenuIcon><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6h.01"/><path d="M6 17h.01"/></MenuIcon>
            <span className="truncate">{props.ssh ? `SSH · ${props.ssh.host}` : 'SSH Remote'}</span>
          </button>
          <button className="kx-btn kx-btn-ghost w-full" onClick={props.onOpenTasks}
            title="Scheduled tasks & automations - monitor server, periodic checks, reminders">
            <MenuIcon><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></MenuIcon>
            <span className="truncate">Automations</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-2">
          <ul className="flex flex-col gap-0.5">
            {props.conversations.map(c => (
              <li key={c.id} className="group flex items-center rounded-lg">
                <button
                  className={`flex-1 text-left truncate px-3 py-2 text-sm rounded-lg ${props.activeId === c.id ? 'bg-primary text-primary-content' : 'hover:bg-base-200'}`}
                  onClick={() => props.onSelect(c.id)}>
                  {c.title}
                </button>
                <button className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100 kx-btn-icon"
                  onClick={() => props.onDelete(c.id)} aria-label="Delete conversation">✕</button>
              </li>
            ))}
            {props.conversations.length === 0 && (
              <li className="text-xs opacity-50 px-2 py-4 text-center">No conversations yet</li>
            )}
          </ul>

          <div className="mt-4 px-2">
            <p className="text-xs font-semibold opacity-60 mb-1 flex items-center gap-1.5">
              <MenuIcon><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/><path d="M17.599 6.5a3 3 0 0 0 .399-1.375"/><path d="M6.003 5.125A3 3 0 0 0 6.401 6.5"/><path d="M3.477 10.896a4 4 0 0 1 .585-.396"/><path d="M19.938 10.5a4 4 0 0 1 .585.396"/><path d="M6 18a4 4 0 0 1-1.967-.516"/><path d="M19.967 17.484A4 4 0 0 1 18 18"/></MenuIcon>
              MEMORY
            </p>
            <ul className="flex flex-col gap-1">
              {props.memories.map(m => (
                <li key={m.id} className="group flex items-start rounded-lg px-2 py-1.5 hover:bg-base-200">
                  <span className="flex-1 text-xs leading-snug">{m.content}</span>
                  <button className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100 kx-btn-icon"
                    onClick={() => props.onDeleteMemory(m.id)} aria-label="Delete memory">✕</button>
                </li>
              ))}
            </ul>
            <form className="flex gap-1 mt-2" onSubmit={e => {
              e.preventDefault()
              if (memText.trim()) { props.onAddMemory(memText.trim()); setMemText('') }
            }}>
              <input className="kx-field !py-1.5 text-xs" placeholder="Remember something…"
                value={memText} onChange={e => setMemText(e.target.value)} />
              <button className="kx-btn kx-btn-dark kx-btn-sm" type="submit">+</button>
            </form>
          </div>
        </div>

        <div className="px-2 pb-2">
          <button className="kx-btn kx-btn-primary w-full" onClick={() => setMenuOpen(true)}>
            <MenuIcon><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/></MenuIcon>
            Options
          </button>
        </div>
        {menuOpen && (
          <>
            <div className="fixed inset-0 bg-black/40 z-40 lg:hidden" onClick={() => setMenuOpen(false)} />
            <div className="fixed inset-y-0 right-0 z-50 w-72 bg-base-100 border-l border-base-300 flex flex-col shadow-2xl">
              <div className="flex items-center gap-2 px-3 h-12 border-b border-base-300 shrink-0">
                <span className="font-bold text-sm tracking-wide text-secondary">OPTIONS</span>
                <div className="flex-1" />
                <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => setMenuOpen(false)}>✕</button>
              </div>
              <div className="flex-1 overflow-y-auto p-3">
                <div className="grid grid-cols-2 gap-1" onClick={e => { if ((e.target as HTMLElement).closest('button')) setMenuOpen(false) }}>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenTerminal}>
              <MenuIcon><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m6 9 3 3-3 3"/><path d="M12 15h6"/></MenuIcon>Terminal
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenDebug}>
              <MenuIcon><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6"/><path d="M12 20v-9"/><path d="M6.53 9C4.6 8.8 3 7.1 3 5"/><path d="M6 13H2"/><path d="M3 21c0-2.1 1.7-3.9 3.8-4"/><path d="M20.97 5c0 2.1-1.6 3.8-3.5 4"/><path d="M22 13h-4"/><path d="M17.2 17c2.1.1 3.8 1.9 3.8 4"/></MenuIcon>Debug
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenPersona}>
              <MenuIcon><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></MenuIcon>Persona
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenProviders}>
              <MenuIcon><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/></MenuIcon>Providers
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenProject}>
              <MenuIcon><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></MenuIcon>Project
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenSsh}>
              <MenuIcon><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6h.01"/><path d="M6 17h.01"/></MenuIcon>SSH Remote
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenIntegrations}>
              <MenuIcon><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></MenuIcon>Integrations
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenEnv}>
              <MenuIcon><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></MenuIcon>.env
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenSkills}>
              <MenuIcon><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></MenuIcon>Skills
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenGuide}>
              <MenuIcon><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></MenuIcon>Guide
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenGuild}>
              <MenuIcon><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></MenuIcon>Guild
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenTasks}>
              <MenuIcon><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></MenuIcon>Tasks
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenAgents}>
              <MenuIcon><path d="M12 2a3 3 0 0 0-3 3v1a3 3 0 0 0-3 3v1a3 3 0 0 0-2 2.8V14a3 3 0 0 0 3 3v1a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-1a3 3 0 0 0 3-3v-1.2A3 3 0 0 0 18 10V9a3 3 0 0 0-3-3V5a3 3 0 0 0-3-3"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/></MenuIcon>Agents
            </button>
            <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start" onClick={props.onOpenProfile}>
              <MenuIcon><path d="m15.5 7.5 3 3L22 7l-3-3"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></MenuIcon>API Key
            </button>
            {(window as any).KabayanAndroid && (
              <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start"
                onClick={() => (window as any).KabayanAndroid.showServerLog()}>
                <MenuIcon><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/></MenuIcon>Server
              </button>
            )}
            {deskBridge() && (
              <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start"
                onClick={async () => { try { await deskBridge()!.checkUpdate() } catch {} }}>
                <MenuIcon><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></MenuIcon>Check update
              </button>
            )}
            {(window as any).KabayanAndroid?.checkUpdate && (
              <button className="kx-btn kx-btn-ghost kx-btn-sm !justify-start"
                onClick={() => (window as any).KabayanAndroid.checkUpdate()}>
                <MenuIcon><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></MenuIcon>Check update
              </button>
            )}
              </div>
              <div className="mt-3 border-t border-base-300 pt-3">
                <p className="text-[11px] font-semibold opacity-60 mb-2">HAPUS RIWAYAT</p>
                <p className="text-[10px] opacity-50 mb-1.5">Hapus chat yang tidak aktif lebih dari:</p>
                <div className="flex gap-1.5">
                  <input type="number" min={1} className="kx-field !py-1 text-xs w-[30%] min-w-0" placeholder="30"
                    value={histAge} onChange={e => setHistAge(e.target.value)} />
                  <select className="kx-field !py-1 text-xs w-[50%] min-w-0" value={histUnit} onChange={e => setHistUnit(e.target.value)}>
                    {HIST_UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                  <button className="kx-btn kx-btn-danger-solid kx-btn-xs w-[20%] min-w-0 justify-center" onClick={purgeHistory} disabled={histBusy} title="Hapus riwayat">
                    {histBusy ? '…' : (
                      <svg className="w-3.5 h-3.5 shrink-0 text-white" viewBox="0 0 24 24" fill="none"
                        stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>
                      </svg>
                    )}
                  </button>
                </div>
                {histMsg && <div className="text-[10px] mt-1.5 opacity-60">{histMsg}</div>}
              </div>
              </div>
            </div>
          </>
        )}

        <div className="px-3 pt-2">
          <button className="w-full text-left rounded-lg border border-base-300 bg-base-200/50 p-2.5 hover:bg-base-200 transition-colors"
            onClick={props.onOpenProfile}>
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <MenuIcon><path d="m15.5 7.5 3 3L22 7l-3-3"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></MenuIcon>
              API KEY
            </div>
            <div className="text-[11px] opacity-60 mt-1 leading-snug">
              {remaining !== undefined
                ? <>Sisa limit: <span className="text-secondary font-semibold">{remaining.toLocaleString('id-ID')}</span></>
                : 'Limit Brainxiex API key'}
              {usage?.totalTokens ? <span className="opacity-50"> · {usage.totalTokens.toLocaleString('id-ID')} token terpakai</span> : null}
            </div>
          </button>
        </div>

        <div className="p-3 border-t border-base-300">
          <div className="text-xs opacity-70 truncate">{props.user?.email}</div>
          <button className="kx-btn kx-btn-danger kx-btn-sm w-full mt-2" onClick={props.onLogout}>
            <MenuIcon><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></MenuIcon>
            Logout Account
          </button>
        </div>
      </aside>
      {upd && (
        <div className="fixed bottom-4 right-4 z-50 w-72 rounded-xl border border-base-300 bg-base-100 shadow-2xl p-4">
          {upd.stage === 'ready' ? (
            <>
              <div className="text-sm font-semibold">Update v{upd.version} siap diinstall</div>
              <div className="text-[11px] opacity-60 mt-1 leading-snug">Download selesai. Pasang sekarang atau nanti?</div>
              <div className="flex gap-1.5 mt-3">
                <button className="kx-btn kx-btn-primary kx-btn-sm flex-1 justify-center"
                  onClick={() => { deskBridge()?.installUpdate?.().catch(() => {}); setUpd({ stage: 'install', percent: -1 }) }}>
                  Pasang
                </button>
                <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => setUpd(null)}>Nanti</button>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 text-sm font-semibold">
                <svg className="animate-spin shrink-0" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>
                {upd.stage === 'install' ? 'Menginstall update…' : 'Mengunduh update…'}
              </div>
              {upd.stage === 'download' && upd.percent >= 0 && (
                <div className="mt-3">
                  <div className="h-2 rounded-full bg-base-300 overflow-hidden">
                    <div className="h-full bg-primary transition-all duration-200" style={{ width: `${upd.percent}%` }} />
                  </div>
                  <div className="mt-1.5 text-[11px] opacity-60 text-right">{upd.percent}%</div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  )
}

// ---------- Diff / file-activity view ----------
function DiffView({ file }: { file: FileEditEvent }) {
  const [open, setOpen] = useState(true)
  if (file.action === 'read' || !file.diff) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-base-300 bg-base-200/60 px-3 py-1.5 text-xs font-mono mb-1">
        <span className="text-secondary">≡</span>
        <span className="font-semibold truncate">{file.path}</span>
        <span className="opacity-50">read</span>
        <span className="flex-1" />
        <span className="opacity-50">{file.lines ?? ''} lines</span>
      </div>
    )
  }
  const total = file.diff.hunks.reduce((n, h) => n + h.lines.length, 0)
  return (
    <div className="rounded-lg border border-base-300 overflow-hidden text-xs font-mono mb-2">
      <button
        className="w-full flex items-center gap-2 px-3 py-1.5 bg-base-200 hover:bg-base-300 text-left"
        onClick={() => setOpen(o => !o)}>
        <span className="opacity-60">{open ? '▾' : '▸'}</span>
        <span className="font-semibold truncate">{file.path}</span>
        <span className="opacity-50">{file.action}</span>
        <span className="flex-1" />
        <span className="text-emerald-400">+{file.diff.added}</span>
        <span className="text-red-400">−{file.diff.removed}</span>
      </button>
      {open && (
        <div className="max-h-96 overflow-auto">
          {file.diff.hunks.map((h, hi) => (
            <div key={hi}>
              <div className="px-3 py-0.5 bg-base-300/50 text-white/40 select-none">
                @@ -{h.oldStart} +{h.newStart} @@
              </div>
              {h.lines.map((l, li) => (
                <div key={li} className={`flex whitespace-pre ${
                  l.t === '+' ? 'bg-emerald-500/10 text-emerald-300'
                  : l.t === '-' ? 'bg-red-500/10 text-red-300'
                  : 'text-white/50'}`}>
                  <span className="w-10 shrink-0 text-center select-none opacity-50 border-r border-base-300/50">
                    {l.t === '+' ? '' : (l.oldNo ?? '')}
                  </span>
                  <span className="w-10 shrink-0 text-center select-none opacity-50 border-r border-base-300/50">
                    {l.t === '-' ? '' : (l.newNo ?? '')}
                  </span>
                  <span className="w-5 shrink-0 text-center select-none">{l.t === ' ' ? '' : l.t}</span>
                  <span className="flex-1 px-1">{l.text}</span>
                </div>
              ))}
            </div>
          ))}
          {total === 0 && <div className="px-3 py-2 text-white/40">No line changes.</div>}
        </div>
      )}
    </div>
  )
}

// ---------- Downloadable file card (generated docs, exports) ----------
function DownloadCard({ d }: { d: DownloadEvent }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const ext = d.name.split('.').pop()?.toUpperCase() || 'FILE'
  const sizeKb = d.size >= 1024 * 1024 ? `${(d.size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(d.size / 1024))} KB`
  return (
    <div className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2 text-xs mb-1 flex items-center gap-2">
      <span className="text-primary text-base leading-none">⤓</span>
      <div className="min-w-0 flex-1">
        <div className="font-semibold truncate">{d.name}</div>
        <div className="opacity-50">{ext} · {sizeKb}</div>
      </div>
      <button
        className="kx-btn kx-btn-sm kx-btn-primary shrink-0"
        disabled={busy}
        onClick={async () => {
          setBusy(true); setErr('')
          try { await downloadFile(d.path, d.name) } catch (e: any) { setErr(e.message || 'Download failed') }
          setBusy(false)
        }}>
        {busy ? <span className="loading loading-spinner loading-xs" /> : 'Download'}
      </button>
      {err && <span className="text-error shrink-0">{err}</span>}
    </div>
  )
}

// ---------- Command output (terminal-style) ----------
function CommandCard({ cmd }: { cmd: CommandEvent }) {
  const [open, setOpen] = useState(true)
  const failed = cmd.status === 'error'
  return (
    <div className="rounded-lg border border-base-300 bg-black/50 overflow-hidden text-xs font-mono mb-2">
      <button
        className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-white/5 text-left"
        onClick={() => setOpen(o => !o)}>
        <span className="text-emerald-400">$</span>
        <span className="truncate flex-1">{cmd.command}</span>
        {cmd.status === 'running'
          ? <span className="loading loading-spinner loading-xs text-warning" />
          : failed
            ? <span className="text-red-400">exit {cmd.exitCode ?? '-'}</span>
            : <span className="text-emerald-400">exit 0</span>}
        {cmd.durationMs !== undefined && <span className="opacity-40">{(cmd.durationMs / 1000).toFixed(1)}s</span>}
        <span className="opacity-60">{open ? '▾' : '▸'}</span>
      </button>
      {open && cmd.output !== undefined && (
        <pre className={`px-3 py-2 max-h-72 overflow-auto whitespace-pre-wrap border-t border-base-300/50 ${failed ? 'text-red-200/80' : 'text-white/70'}`}>{cmd.output}</pre>
      )}
      {open && cmd.status === 'running' && (
        <div className="px-3 py-2 border-t border-base-300/50 text-white/40">running…</div>
      )}
    </div>
  )
}

// ---------- Chat ----------
interface ToolEvent { name: string; args?: any; status: 'running' | 'done' | 'error'; error?: string; result?: string }
type LiveSeg =
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; t: ToolEvent }
  | { kind: 'command'; c: CommandEvent }
  | { kind: 'file'; f: FileEditEvent }
  | { kind: 'download'; d: DownloadEvent }
interface LiveMsg extends ChatMessage { streaming?: boolean; tools?: ToolEvent[]; files?: FileEditEvent[]; commands?: CommandEvent[]; downloads?: DownloadEvent[]; needsContinue?: boolean; stopped?: boolean; segments?: LiveSeg[]; context?: { chars?: number; budget?: number; keepTail?: number; iteration?: number; usage?: any }; _cid?: string }
interface QueueItem { text: string; files: Attachment[] }

// Short human-readable detail for a tool call's args (like Copilot's activity line)
function toolDetail(t: ToolEvent): string {
  const a = t.args || {}
  const s = (v: any, n = 80) => String(v ?? '').slice(0, n)
  switch (t.name) {
    case 'read_file': case 'write_file': case 'edit_file': case 'list_files': return s(a.path)
    case 'search_files': return a.query ? `"${s(a.query, 60)}"` : ''
    case 'fetch_url': return s(a.url)
    case 'web_search': return a.query ? `"${s(a.query, 60)}"` : ''
    case 'remember': return a.content ? `"${s(a.content, 60)}"` : ''
    case 'forget_memory': return s(a.id)
    case 'calculator': return s(a.expression)
    case 'run_command': return s(a.command, 100)
    case 'create_document': return s(a.filename || a.format)
    case 'load_skill': return s(a.name)
    case 'current_time': case 'get_usage': return ''
    default: return ''
  }
}

// Expandable tool chip - click to see the args sent and the result returned
function ToolChip({ t }: { t: ToolEvent }) {
  const [open, setOpen] = useState(false)
  const detail = toolDetail(t)
  const expandable = !!(t.args || t.result || t.error)
  return (
    <span className="inline-flex flex-col max-w-full">
      <button
        type="button"
        disabled={!expandable}
        onClick={() => expandable && setOpen(o => !o)}
        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium max-w-full text-left
          ${t.status === 'error' ? 'bg-error/20 text-error' : t.status === 'done' ? 'bg-success/20 text-success' : 'bg-warning/20 text-warning'}
          ${expandable ? 'cursor-pointer hover:brightness-125' : 'cursor-default'}`}>
        {t.status === 'running' && <span className="loading loading-spinner loading-xs" />}
        <span className="shrink-0">⚙ {t.name}</span>
        {detail && <span className="opacity-60 truncate">{detail}</span>}
        {t.status === 'error' && <span className="shrink-0">failed</span>}
        {expandable && <span className="shrink-0 opacity-50">{open ? '▾' : '▸'}</span>}
      </button>
      {open && (
        <span className="mt-1 block rounded-lg border border-base-300 bg-black/60 px-2 py-1.5 text-[11px] font-mono whitespace-pre-wrap max-h-64 overflow-auto text-white/80">
          {t.args !== undefined && <span className="block text-secondary/80">args: {JSON.stringify(t.args)}</span>}
          {t.error && <span className="block text-error">error: {t.error}</span>}
          {t.result !== undefined && <span className="block">result: {t.result}</span>}
        </span>
      )}
    </span>
  )
}

function MessageBubble({ m, onContinue }: { m: LiveMsg; onContinue?: () => void }) {
  if (m.role === 'tool') return null
  const isUser = m.role === 'user'
  const runningTool = m.streaming ? m.tools?.find(t => t.status === 'running') : undefined
  const ctxUsage = m.context?.usage || {}
  const cachedTok = ctxUsage.prompt_tokens_details?.cached_tokens ?? ctxUsage.usage_evidence?.cacheRead?.tokens ?? 0
  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'} mb-4`}>
      <div className={`max-w-[85%] md:max-w-[75%] rounded-2xl px-4 py-3
        ${isUser ? 'bg-secondary text-secondary-content' : 'bg-base-100 border border-base-300'}`}>
        {m.segments?.length ? (
          <div className="flex flex-col gap-1.5">
            {m.segments.map((s, i) => {
              if (s.kind === 'thinking') return (
                <details key={i} className="rounded-lg border border-base-300 bg-base-200/40 px-2.5 py-1.5 text-[11px]">
                  <summary className="cursor-pointer opacity-60 select-none">thinking</summary>
                  <div className="mt-1 whitespace-pre-wrap opacity-70">{s.text}</div>
                </details>
              )
              if (s.kind === 'text') return <div key={i}><Markdown text={s.text} /></div>
              if (s.kind === 'tool') return <div key={i} className="flex flex-wrap gap-1"><ToolChip t={s.t} /></div>
              if (s.kind === 'command') return <CommandCard key={i} cmd={s.c} />
              if (s.kind === 'download') return <DownloadCard key={i} d={s.d} />
              return <DiffView key={i} file={s.f} />
            })}
          </div>
        ) : (
          <>
            {m.tools && m.tools.length > 0 && (
              <div className="flex flex-wrap gap-1 mb-2">
                {m.tools.map((t, i) => <ToolChip key={i} t={t} />)}
              </div>
            )}
            {m.commands && m.commands.map((c, i) => <CommandCard key={`c${i}`} cmd={c} />)}
            {m.files && m.files.length > 0 && (
              <div className="mb-2">{m.files.map((f, i) => <DiffView key={i} file={f} />)}</div>
            )}
            {isUser ? <div className="whitespace-pre-wrap text-sm">{m.content}</div> : <Markdown text={m.content || (m.streaming ? '…' : '')} />}
          </>
        )}
        {m.context && (
          <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono opacity-50">
            <span title={`Konteks dikirim ke model (budget ${Math.round((m.context.budget || 0) / 1024)}KB)`}>
              konteks ~{Math.round((m.context.chars || 0) / 1024)}KB
            </span>
            {ctxUsage.prompt_tokens ? <span title="Token input (prompt)">in {Number(ctxUsage.prompt_tokens).toLocaleString('id-ID')} tok</span> : null}
            {ctxUsage.completion_tokens ? <span title="Token output (completion)">out {Number(ctxUsage.completion_tokens).toLocaleString('id-ID')} tok</span> : null}
            {cachedTok ? <span className="text-success" title="Token yang kena prompt cache">cache {Number(cachedTok).toLocaleString('id-ID')} tok</span> : null}
            {m.context.iteration && m.context.iteration > 1 ? <span title="Iterasi agent">iter {m.context.iteration}</span> : null}
          </div>
        )}
        {m.needsContinue && !m.streaming && (
          <div className="mt-3 rounded-xl border border-base-300 bg-base-200/60 p-3 text-sm">
            <div className="opacity-80">The model ended its turn without a response. Send a message to continue.</div>
            <button type="button" className="kx-btn kx-btn-dark kx-btn-sm mt-2" onClick={() => onContinue?.()}>Continue</button>
          </div>
        )}
        {m.stopped && !m.streaming && (
          <div className="mt-2 text-[11px] opacity-50">■ Stopped</div>
        )}
        {m.streaming && runningTool && (
          <div className="mt-2 flex items-center gap-1.5 text-[11px] opacity-60">
            <span className="loading loading-spinner loading-xs" />
            <span>Menjalankan <span className="font-mono font-semibold">{runningTool.name}</span>{toolDetail(runningTool) ? <> · {toolDetail(runningTool)}</> : null}…</span>
          </div>
        )}
        {m.streaming && !runningTool && (
          <div className="mt-2 flex items-center gap-1.5 text-[11px] opacity-60">
            <span className="loading loading-dots loading-xs" />
            <span>{m.content ? 'Menulis…' : 'Thinking…'}</span>
          </div>
        )}
      </div>
    </div>
  )
}

// ---------- Debug console ----------
interface DebugEntry { ts: string; kind: string; text: string; data?: any }

const DEBUG_COLORS: Record<string, string> = {
  request: 'bg-secondary/20 text-secondary',
  meta: 'bg-base-300 text-white/70',
  tool: 'bg-sky-500/20 text-sky-300',
  file: 'bg-emerald-500/20 text-emerald-300',
  command: 'bg-amber-500/20 text-amber-300',
  delta: 'bg-white/10 text-white/80',
  done: 'bg-emerald-500/20 text-emerald-300',
  error: 'bg-red-500/20 text-red-300',
}

function DebugPanel({ open, entries, onClose, onClear }: {
  open: boolean; entries: DebugEntry[]; onClose: () => void; onClear: () => void
}) {
  const endRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => { if (open) endRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [entries, open])
  const copyAll = async () => {
    const text = entries.map(e =>
      `[${e.ts}] ${e.kind.toUpperCase()} ${e.text}` +
      (e.data !== undefined ? `\n  ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}` : '')
    ).join('\n')
    if (await copyText(text)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }
  if (!open) return null
  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-[26rem] bg-base-100 border-l border-base-300 flex flex-col shadow-2xl">
      <div className="flex items-center gap-2 px-3 h-12 border-b border-base-300 shrink-0">
        <span className="font-bold text-sm tracking-wide text-secondary">DEBUG CONSOLE</span>
        <span className="text-[11px] opacity-50">{entries.length} events</span>
        <div className="flex-1" />
        <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={copyAll}>{copied ? 'Tersalin!' : 'Copy all'}</button>
        <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClear}>Clear</button>
        <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
      </div>
      <div className="flex-1 overflow-y-auto p-2 font-mono text-[11px]">
        {entries.length === 0 && <div className="text-white/40 p-3">No events yet - send a message to see the agent's raw event stream.</div>}
        {entries.map((e, i) => (
          <div key={i} className="mb-1.5 rounded-md bg-base-200/60 px-2 py-1.5">
            <div className="flex items-center gap-2">
              <span className="text-white/30 shrink-0">{e.ts}</span>
              <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold shrink-0 ${DEBUG_COLORS[e.kind] || 'bg-base-300'}`}>{e.kind}</span>
              <span className="truncate text-white/80">{e.text}</span>
            </div>
            {e.data !== undefined && (
              <details className="mt-1">
                <summary className="cursor-pointer text-white/30 hover:text-white/60">payload</summary>
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-white/60 bg-black/30 rounded p-2">
                  {typeof e.data === 'string' ? e.data : JSON.stringify(e.data, null, 2)}
                </pre>
              </details>
            )}
          </div>
        ))}
        <div ref={endRef} />
      </div>
    </div>
  )
}

// ---------- Terminal (xterm.js + PTY via /api/terminal) ----------
function TerminalPanel({ open, onClose, command, onCommandSent }: { open: boolean; onClose: () => void; command?: string; onCommandSent?: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const sidRef = useRef<string | null>(null)
  const ptyRef = useRef(true)
  const [cmdInput, setCmdInput] = useState('')
  const lastCmd = useRef('')
  const isAndroid = !!(window as any).KabayanAndroid

  useEffect(() => {
    if (!open || !containerRef.current) return
    setCmdInput(''); lastCmd.current = ''; sidRef.current = null; ptyRef.current = true
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      scrollback: 5000,
      theme: { background: '#0b1120' },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(containerRef.current)
    fit.fit()
    termRef.current = term

    // Copy support: drag to select, then Ctrl+C copies the selection
    // (without a selection Ctrl+C still sends SIGINT to the shell).
    // Ctrl+Insert and right-click-on-selection also copy.
    const copySelection = () => {
      const sel = term.getSelection()
      if (sel) {
        copyText(sel).then(ok => { if (ok) term.clearSelection() }).catch(() => {})
      }
    }
    term.attachCustomKeyEventHandler(ev => {
      if (ev.type !== 'keydown') return true
      const k = ev.key.toLowerCase()
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && k === 'c' && term.hasSelection()) { copySelection(); return false }
      if (ev.ctrlKey && ev.altKey && k === 'c' && term.hasSelection()) { copySelection(); return false }
      if (ev.ctrlKey && ev.key === 'Insert') { copySelection(); return false }
      return true
    })
    const onContext = (e: MouseEvent) => {
      if (term.hasSelection()) { e.preventDefault(); copySelection() }
    }
    containerRef.current.addEventListener('contextmenu', onContext)

    const ctrl = new AbortController()
    let sid: string | null = null

    // Keep the PTY winsize in sync with the xterm viewport, otherwise output
    // wraps/scrolls at the wrong width. One combined command, sent only when
    // the size actually changed, bracketed by echo off/on. stderr silenced -
    // without a real PTY stty fails with ioctl errors.
    let lastSize = ''
    const syncSize = () => {
      if (!sid) return
      const { cols, rows } = term
      const key = `${rows}x${cols}`
      if (key === lastSize) return
      lastSize = key
      api.terminalInput(sid, `stty -echo 2>/dev/null; stty rows ${rows} cols ${cols} 2>/dev/null; stty echo 2>/dev/null\n`).catch(() => {})
    }
    ;(async () => {
      try {
        const s = await api.terminalCreate()
        sid = s.id
        sidRef.current = s.id
        ptyRef.current = s.pty !== false
        if (command) { api.terminalInput(s.id, `${command}\n`).catch(() => {}); onCommandSent?.(); }
        term.write(`\x1b[90m# cwd: ${s.cwd}${s.pty === false ? ' · no PTY (limited)' : ''}\x1b[0m\r\n`)
        setTimeout(syncSize, 400)
        const res = await fetch(`/api/terminal/${sid}/stream`, {
          headers: { Authorization: `Bearer ${getToken()}` },
          signal: ctrl.signal,
        })
        if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`)
        const reader = res.body.getReader()
        const dec = new TextDecoder()
        let buf = '', ev = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const parts = buf.split('\n\n')
          buf = parts.pop() || ''
          for (const p of parts) {
            ev = ''
            for (const line of p.split('\n')) {
              if (line.startsWith('event:')) ev = line.slice(6).trim()
              else if (line.startsWith('data:')) {
                try {
                  const d = JSON.parse(line.slice(5).trim())
                  if (ev === 'output') term.write(d.data)
                  else if (ev === 'exit') term.write(`\r\n\x1b[31m[process exited: ${d.data}]\x1b[0m\r\n`)
                } catch { /* keepalive/partial */ }
              }
            }
          }
        }
      } catch (e: any) {
        if (!ctrl.signal.aborted) term.write(`\r\n\x1b[31m[terminal error: ${e.message}]\x1b[0m\r\n`)
      }
    })()

    const dataSub = term.onData(d => { if (sid) api.terminalInput(sid, d).catch(() => {}) })
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    const sizeSub = term.onResize(() => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(syncSize, 250)
    })
    const onResize = () => {
      try { fit.fit() } catch {}
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(syncSize, 250)
    }
    window.addEventListener('resize', onResize)
    return () => {
      ctrl.abort(); dataSub.dispose(); sizeSub.dispose()
      containerRef.current?.removeEventListener('contextmenu', onContext)
      termRef.current = null
      if (resizeTimer) clearTimeout(resizeTimer)
      window.removeEventListener('resize', onResize)
      if (sid) api.terminalKill(sid).catch(() => {})
      term.dispose()
    }
  }, [open])

  // Android input bar - xterm's hidden textarea doesn't reliably summon the
  // soft keyboard in Android WebView, so typing goes through this field and
  // is forwarded to the PTY. When the shell has no PTY (no echo), we mirror
  // the typed text into xterm ourselves so the user sees what they type.
  const sendTerm = (data: string) => {
    const sid = sidRef.current
    if (!sid) return
    api.terminalInput(sid, data).catch(() => {})
    if (!ptyRef.current) {
      const t = termRef.current
      if (t) {
        if (data === '\n' || data === '\r') t.write('\r\n')
        else if (/^[\x20-\x7e\n]+$/.test(data)) t.write(data)
        else if (data === '\x7f') t.write('\b \b')
        else if (data === '\x03') t.write('^C')
      }
    }
  }
  const onCmdChange = (v: string) => {
    const prev = lastCmd.current
    let pre = 0
    while (pre < prev.length && pre < v.length && prev[pre] === v[pre]) pre++
    let suf = 0
    while (suf < prev.length - pre && suf < v.length - pre &&
           prev[prev.length - 1 - suf] === v[v.length - 1 - suf]) suf++
    const removed = prev.length - pre - suf
    const added = v.slice(pre, v.length - suf)
    let out = ''
    if (removed) out += '\x7f'.repeat(Math.min(removed, 64))
    out += added
    lastCmd.current = v
    setCmdInput(v)
    if (out) sendTerm(out)
  }
  const sendCmd = () => {
    sendTerm('\n')
    setCmdInput(''); lastCmd.current = ''
  }

  if (!open) return null
  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full sm:w-[46rem] bg-[#0b1120] border-l border-base-300 flex flex-col shadow-2xl">
      <div className="flex items-center gap-2 px-3 h-12 bg-base-100 border-b border-base-300 shrink-0">
        <span className="font-bold text-sm tracking-wide text-secondary">TERMINAL</span>
        <span className="text-[11px] opacity-50">workspace · PTY · drag to select, Ctrl+C to copy</span>
        <div className="flex-1" />
        <button className="kx-btn kx-btn-ghost kx-btn-sm" title="Copy selection"
          onClick={() => {
            const sel = termRef.current?.getSelection()
            if (sel) { copyText(sel); termRef.current?.clearSelection() }
          }}>copy</button>
        <button className="kx-btn kx-btn-ghost kx-btn-sm" title="Copy entire terminal buffer (works on Android where touch-select is limited)"
          onClick={() => {
            const t = termRef.current; if (!t) return
            const buf = t.buffer.active
            const lines: string[] = []
            for (let i = 0; i < buf.length; i++) {
              const l = buf.getLine(i)
              if (l) lines.push(l.translateToString(true))
            }
            copyText(lines.join('\n'))
          }}>copy all</button>
        <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
      </div>
      <div ref={containerRef} className="flex-1 min-h-0 p-2" />
      {isAndroid && (
        <div className="flex gap-1.5 p-2 border-t border-base-300 bg-base-100 shrink-0">
          <input className="kx-field flex-1 font-mono text-xs" placeholder="Ketik perintah…"
            value={cmdInput} onChange={e => onCmdChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); sendCmd() } }} />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" title="Ctrl+C (interrupt)"
            onClick={() => sendTerm('\x03')}>^C</button>
        </div>
      )}
    </div>
  )
}

// ---------- Settings (persona / system prompt) ----------
// ---------- Custom OpenAI-compatible providers ----------
function ProvidersModal({ open, onClose, onChanged }: {
  open: boolean; onClose: () => void; onChanged?: () => void
}) {
  const [providers, setProviders] = useState<CustomProvider[]>([])
  const [loaded, setLoaded] = useState(false)
  const [adding, setAdding] = useState(false)
  const [form, setForm] = useState({ name: '', baseUrl: '', apiKey: '', models: '' })
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setLoaded(false); setMsg(''); setAdding(false)
    api.getSettings()
      .then(r => { setProviders(r.settings.customProviders || []); setLoaded(true) })
      .catch(() => setLoaded(true))
  }, [open])

  const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const persist = async (next: CustomProvider[]) => {
    await api.saveSettings({ customProviders: next })
    setProviders(next)
    onChanged?.()
  }

  const test = async () => {
    setBusy(true); setMsg('')
    try {
      const r = await api.testProvider({ baseUrl: form.baseUrl.trim(), apiKey: form.apiKey.trim() || undefined })
      setMsg(r.models.length ? `${r.models.length} model ditemukan: ${r.models.slice(0, 5).join(', ')}${r.models.length > 5 ? '…' : ''}` : 'Endpoint OK, tapi tidak ada model yang terdaftar - isi manual di field models.')
    } catch (e: any) { setMsg(e.message) }
    finally { setBusy(false) }
  }

  const add = async () => {
    const id = slug(form.name) || slug(form.baseUrl)
    if (!id || providers.some(p => p.id === id)) { setMsg('Provider id kosong atau sudah dipakai'); return }
    if (!/^https?:\/\//i.test(form.baseUrl.trim())) { setMsg('baseUrl harus diawali http:// atau https://'); return }
    setBusy(true); setMsg('')
    try {
      await persist([...providers, {
        id,
        name: form.name.trim() || id,
        baseUrl: form.baseUrl.trim().replace(/\/+$/, ''),
        apiKey: form.apiKey.trim(),
        models: form.models.split(',').map(s => s.trim()).filter(Boolean),
      }])
      setAdding(false); setForm({ name: '', baseUrl: '', apiKey: '', models: '' })
    } catch (e: any) { setMsg(e.message) }
    finally { setBusy(false) }
  }

  const remove = async (id: string) => {
    setBusy(true); setMsg('')
    try { await persist(providers.filter(p => p.id !== id)) }
    catch (e: any) { setMsg(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-1">
          <h2 className="font-bold text-secondary">AI Providers</h2>
          <span className="text-[10px] opacity-40 ml-2">custom OpenAI-compatible endpoints</span>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <p className="text-[11px] opacity-50 mb-3 leading-snug">
          Tambahkan provider OpenAI-compatible lain (OpenRouter, Groq, LM Studio, Ollama, dll).
          Model dari provider ini muncul di model picker sebagai <span className="font-mono">model · NamaProvider</span>.
        </p>
        {!loaded && <div className="flex justify-center py-6"><span className="loading loading-spinner text-secondary" /></div>}
        {loaded && (
          <>
            <div className="flex items-center mb-2">
              <span className="text-xs font-bold opacity-80">CUSTOM PROVIDERS</span>
              <span className="text-[10px] opacity-40 ml-2">endpoint + API key opsional</span>
              <div className="flex-1" />
              <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs" onClick={() => setAdding(a => !a)}>{adding ? 'Batal' : '+ Tambah'}</button>
            </div>
            {providers.length === 0 && !adding && <div className="text-[11px] opacity-40 mb-1">Belum ada - tambahkan endpoint OpenAI-compatible.</div>}
            {providers.map(p => (
              <div key={p.id} className="group flex items-center gap-2 rounded-lg bg-base-200/60 px-2.5 py-1.5 mb-1 text-xs">
                <span className="font-semibold shrink-0">{p.name}</span>
                <span className="flex-1 truncate opacity-50 font-mono">{p.baseUrl}</span>
                <span className="opacity-40 shrink-0">{p.models?.length ? `${p.models.length} model` : 'auto /models'}</span>
                <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100 text-error" onClick={() => remove(p.id)} disabled={busy}>✕</button>
              </div>
            ))}
            {adding && (
              <div className="rounded-lg border border-base-300 bg-base-200/40 p-2.5 mt-1 space-y-1.5">
                <input className="kx-field !py-1 text-xs w-full" placeholder="Nama (mis. OpenRouter)" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
                <input className="kx-field !py-1 text-xs w-full font-mono" placeholder="Base URL (mis. https://openrouter.ai/api/v1)" value={form.baseUrl} onChange={e => setForm(f => ({ ...f, baseUrl: e.target.value }))} />
                <input className="kx-field !py-1 text-xs w-full font-mono" type="password" placeholder="API key (opsional - kosongkan untuk server lokal)" value={form.apiKey} onChange={e => setForm(f => ({ ...f, apiKey: e.target.value }))} />
                <input className="kx-field !py-1 text-xs w-full font-mono" placeholder="Models (opsional, koma - kosongkan = auto GET /models)" value={form.models} onChange={e => setForm(f => ({ ...f, models: e.target.value }))} />
                <div className="flex items-center gap-2 pt-0.5">
                  <button type="button" className="kx-btn kx-btn-dark kx-btn-xs" onClick={test} disabled={busy || !form.baseUrl.trim()}>{busy ? '…' : 'Test'}</button>
                  <button type="button" className="kx-btn kx-btn-primary kx-btn-xs" onClick={add} disabled={busy}>Simpan Provider</button>
                  {msg && <span className="text-[10px] opacity-60 truncate flex-1">{msg}</span>}
                </div>
              </div>
            )}
            {!adding && msg && <div className="text-[10px] text-error mt-1">{msg}</div>}
          </>
        )}
      </div>
    </div>
  )
}

function SettingsModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [prompt, setPrompt] = useState('')
  const [maxIter, setMaxIter] = useState('')
  const [defaultPrompt, setDefaultPrompt] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    setSaved(false); setError('')
    api.getSettings()
      .then(r => {
        setPrompt(r.settings.customPrompt || '')
        setMaxIter(r.settings.maxIterations ? String(r.settings.maxIterations) : '')
        setDefaultPrompt(r.defaultSystemPrompt || '')
        setLoaded(true)
      })
      .catch(e => setError(e.message))
  }, [open])

  const save = async () => {
    setBusy(true); setError(''); setSaved(false)
    try {
      await api.saveSettings({
        customPrompt: prompt,
        maxIterations: maxIter.trim() === '' ? null : Number(maxIter),
      })
      setSaved(true)
    }
    catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-3">
          <h2 className="font-bold text-secondary">AI Persona / System Prompt</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <p className="text-xs opacity-60 mb-2 leading-snug">
          System prompt yang dipakai AI untuk akunmu - kosongkan untuk tanpa system prompt sama sekali.
          Pakai <b>Generate bawaan</b> untuk mengisi prompt default KABAYAN, lalu edit sesukamu. Maks 8000 karakter.
        </p>
        {!loaded && !error && <div className="flex justify-center py-6"><span className="loading loading-spinner text-secondary" /></div>}
        {loaded && (
          <>
            <textarea
              className="kx-field w-full font-mono text-xs !rounded-lg"
              rows={10}
              placeholder="Contoh: Selalu jawab dalam bahasa Sunda. Panggil saya 'Kang'. Jawaban maksimal 3 kalimat."
              value={prompt}
              onChange={e => setPrompt(e.target.value)}
            />
            <div className="flex items-center gap-2 mt-3">
              <label className="text-xs opacity-70 whitespace-nowrap">Max iterations</label>
              <input
                type="number" min={1} max={100}
                className="kx-field !w-24 text-xs"
                placeholder="50"
                value={maxIter}
                onChange={e => setMaxIter(e.target.value)}
              />
              <span className="text-[11px] opacity-40">kosongkan = default 50</span>
            </div>
            <div className="flex items-center gap-2 mt-3">
              <button className="kx-btn kx-btn-primary kx-btn-sm" onClick={save} disabled={busy}>
                {busy ? '…' : 'Save'}
              </button>
              {defaultPrompt && prompt !== defaultPrompt && (
                <button className="kx-btn kx-btn-dark kx-btn-sm" onClick={() => setPrompt(defaultPrompt)}>
                  Generate bawaan
                </button>
              )}
              {prompt && (
                <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => setPrompt('')}>
                  Clear
                </button>
              )}
              {saved && <span className="text-xs text-success">Saved</span>}
              {error && <span className="text-xs text-error">{error}</span>}
              <span className="flex-1" />
              <span className="text-[11px] opacity-40">{prompt.length}/8000</span>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

// ---------- Project folder picker ----------
// When an SSH workspace is configured this picker browses the REMOTE host
// (api.browseRemote) and "Use this folder" updates ssh.remotePath. Local
// browsing requires disconnecting SSH first (Options -> SSH Remote).
function ProjectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [cur, setCur] = useState('/')
  const [dirs, setDirs] = useState<string[]>([])
  const [parent, setParent] = useState<string | null>(null)
  const [roots, setRoots] = useState<{ path: string; label: string }[]>([])
  const [manual, setManual] = useState('')
  const [current, setCurrent] = useState<string | null>(null)
  const [cwd, setCwd] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const [pwdOk, setPwdOk] = useState(false)
  const [sshCfg, setSshCfg] = useState<SshConfig | null>(null)

  const sshWho = sshCfg ? `${sshCfg.user ? sshCfg.user + '@' : ''}${sshCfg.host}` : ''

  const usePwd = () => {
    const p = sshCfg ? cur : (cwd || cur)
    if (!p) return
    setManual(p)
    setPwdOk(true)
    setTimeout(() => setPwdOk(false), 1200)
  }

  const load = useCallback(async (p: string, remote?: boolean) => {
    const isRemote = remote ?? !!sshCfg
    setBusy(true); setError('')
    try {
      const r = isRemote ? await api.browseRemote(p) : await api.browseFs(p)
      setCur(r.path); setDirs(r.dirs); setParent(r.parent); setManual(r.path)
      const rr = r as any
      if (rr.roots) setRoots(rr.roots)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }, [sshCfg])

  useEffect(() => {
    if (!open) return
    setSaved(false); setError('')
    api.getSettings().then(r => {
      const s = r.settings.ssh || null
      setSshCfg(s)
      setCurrent(r.settings.projectPath || null)
      setCwd(r.cwd || '')
      setManual(s ? (s.remotePath || '~') : (r.settings.projectPath || r.cwd || ''))
      if (s) {
        load(s.remotePath || '~', true)
      } else {
        // start at home/sdcard-ish root instead of bare '/' (Android '/' is
        // mostly permission-denied system dirs)
        api.browseFs('/').then(rr => {
          const start = rr.home || rr.roots?.[0]?.path || '/'
          load(start, false)
        }).catch(() => load('/', false))
      }
    }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const join = (d: string) => (cur === '/' ? `/${d}` : `${cur}/${d}`)

  const mkdir = async () => {
    const name = mkdirName.trim()
    if (!name) return
    setBusy(true); setError('')
    try {
      const r = await api.mkdirFs({ path: cur, name })
      setMkdirName(''); setMkdirOpen(false)
      // Navigate into the created folder's parent so it shows up in the list
      const parent = r.path.slice(0, r.path.lastIndexOf('/')) || '/'
      await load(parent)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const select = async (p: string | null) => {
    setBusy(true); setError(''); setSaved(false)
    try {
      if (sshCfg) {
        // Remote mode: the picked path becomes the SSH workspace root.
        const r = await api.saveSettings({ ssh: { ...sshCfg, remotePath: p || '~' } })
        const s = (r.settings as any).ssh
        if (s) setSshCfg(s)
      } else {
        const r = await api.saveSettings({ projectPath: p })
        setCurrent(r.settings.projectPath || null)
      }
      setSaved(true)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5 flex flex-col max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-2">
          <h2 className="font-bold text-secondary">Open Project Folder</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <p className="text-xs opacity-60 mb-3 leading-snug">
          {sshCfg
            ? <>Mode <span className="text-secondary font-semibold">SSH remote</span> - browsing folder di <span className="font-mono">{sshWho}</span>. Untuk kembali ke filesystem lokal, disconnect dulu lewat Options → SSH Remote.</>
            : <>Pilih folder project di server. Semua file tools, run_command, dan terminal akan berjalan di folder tersebut. Kosongkan untuk kembali ke workspace sandbox.</>}
        </p>
        <div className="text-xs mb-1 opacity-70 flex items-center gap-2">
          <span className="flex-1">{sshCfg ? 'SSH workspace:' : 'Agent cwd (pwd):'} <span className="font-mono text-secondary">{sshCfg ? `${sshWho}:${cur}` : (cwd || '(sandbox workspace)')}</span></span>
          {!sshCfg && current && (
            <button className="kx-btn kx-btn-ghost kx-btn-xs shrink-0" disabled={busy} onClick={() => select(null)}>
              Reset to sandbox
            </button>
          )}
        </div>
        {!sshCfg && roots.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {roots.map(r => (
              <button key={r.path}
                className={`kx-btn kx-btn-sm shrink-0 ${cur === r.path ? 'kx-btn-dark' : 'kx-btn-ghost'}`}
                onClick={() => load(r.path)}>
                {r.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex gap-2 mb-2">
          <input className="kx-field flex-1 font-mono text-xs" placeholder="/absolute/path"
            value={manual} onChange={e => setManual(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && manual.trim()) load(manual.trim()) }} />
          <button className="kx-btn kx-btn-dark kx-btn-sm" onClick={() => manual.trim() && load(manual.trim())} disabled={busy}>Go</button>
          <button className="kx-btn kx-btn-ghost kx-btn-sm shrink-0" onClick={usePwd} title="Isi input dengan path saat ini (pwd)">
            {pwdOk ? '✓' : 'pwd'}
          </button>
        </div>
        {!sshCfg && (
        <div className="flex items-center gap-2 mb-2">
          <button className="kx-btn kx-btn-dark kx-btn-xs" onClick={() => setMkdirOpen(o => !o)}>
            {mkdirOpen ? 'Batal' : '+ Folder'}
          </button>
          {mkdirOpen && (
            <>
              <input className="kx-field flex-1 font-mono text-xs" placeholder="nama folder (boleh pakai / untuk subfolder, mis. project/DDOS)"
                value={mkdirName} autoFocus
                onChange={e => setMkdirName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); mkdir() } }} />
              <button className="kx-btn kx-btn-dark kx-btn-xs" onClick={mkdir} disabled={busy || !mkdirName.trim()}>Create</button>
            </>
          )}
        </div>
        )}
        <div className="rounded-lg border border-base-300 bg-base-200/50 flex-1 overflow-y-auto min-h-40 max-h-64 font-mono text-xs">
          {busy && <div className="p-3 text-white/40">loading…</div>}
          {!busy && (
            <>
              {parent !== null && (
                <button className="w-full text-left px-3 py-1.5 hover:bg-base-300/60 text-secondary" onClick={() => load(parent)}>
                  ../
                </button>
              )}
              <div className="px-3 py-1 text-white/40">{cur}/</div>
              {dirs.map(d => (
                <button key={d} className="w-full text-left px-3 py-1.5 hover:bg-base-300/60 truncate"
                  onClick={() => load(join(d))}>
                  <svg className="inline-block mr-1.5 -mt-0.5 text-secondary" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>{d}/
                </button>
              ))}
              {dirs.length === 0 && <div className="px-3 py-2 text-white/40">(no subdirectories)</div>}
            </>
          )}
        </div>
        {error && <div className="text-xs text-error mt-2">{error}</div>}
        <div className="flex items-center gap-2 mt-3">
          <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy}
            onClick={() => select(cur === '/' ? '/' : cur)}>
            Use this folder
          </button>
          {!sshCfg && (window as any).KabayanAndroid?.openPath && (
            <button className="kx-btn kx-btn-ghost kx-btn-sm"
              onClick={() => (window as any).KabayanAndroid.openPath(cur === '/' ? '/' : cur)}>
              Open in app
            </button>
          )}
          {saved && <span className="text-xs text-success">Saved</span>}
        </div>
      </div>
    </div>
  )
}

// ---------- SSH remote workspace ----------
// Own modal (Options -> SSH Remote): connect credentials first, then pick the
// remote project folder - VS Code Remote-SSH style. While connected, the
// Project picker browses this host; disconnect to return to local files.
function SshModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [sshCur, setSshCur] = useState<SshConfig | null>(null)
  const [sshForm, setSshForm] = useState({ host: '', user: '', port: '22', remotePath: '', identityFile: '', password: '' })
  const [sshDir, setSshDir] = useState<{ path: string; parent: string | null; dirs: string[] } | null>(null)
  const [sshDirBusy, setSshDirBusy] = useState(false)
  const [sshDirErr, setSshDirErr] = useState('')
  const [sshDirManual, setSshDirManual] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  const browseRemoteDir = async (p?: string) => {
    setSshDirBusy(true); setSshDirErr('')
    try {
      const r = await api.browseRemote(p || sshDir?.path || sshCur?.remotePath || '~')
      setSshDir(r); setSshDirManual(r.path)
    } catch (e: any) { setSshDirErr(e.message); setSshDir(null) }
    finally { setSshDirBusy(false) }
  }

  useEffect(() => {
    if (!open) return
    setError(''); setSaved(false)
    api.getSettings().then(r => {
      const s = r.settings.ssh || null
      setSshCur(s)
      if (s) {
        setSshForm({
          host: s.host || '', user: s.user || '', port: String(s.port || 22),
          remotePath: s.remotePath || '~', identityFile: s.identityFile || '',
          password: s.password || '',
        })
        browseRemoteDir(s.remotePath || '~')
      } else {
        setSshDir(null); setSshDirManual('')
      }
    }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const saveSsh = async (disconnect = false, remotePathOverride?: string) => {
    setBusy(true); setError(''); setSaved(false)
    try {
      const patch = disconnect ? { ssh: null } : {
        ssh: {
          host: sshForm.host.trim(),
          user: sshForm.user.trim() || null,
          port: Number(sshForm.port) || 22,
          remotePath: (remotePathOverride ?? sshForm.remotePath).trim() || '~',
          identityFile: sshForm.identityFile.trim() || null,
          password: sshForm.password || null,
        },
      }
      const r = await api.saveSettings(patch)
      const s = (r.settings as any).ssh || null
      setSshCur(s)
      if (disconnect) {
        setSshForm({ host: '', user: '', port: '22', remotePath: '', identityFile: '', password: '' })
        setSshDir(null); setSshDirManual(''); setSshDirErr('')
      } else if (s) {
        browseRemoteDir(s.remotePath || '~')
      }
      setSaved(true)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5 flex flex-col max-h-[80vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-2">
          <h2 className="font-bold text-secondary">SSH Remote Workspace</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <p className="text-xs opacity-60 mb-3 leading-snug">
          Connect ke server SSH dulu, lalu pilih folder project remote -
          sama seperti Remote-SSH di VS Code. Semua file tools, run_command,
          dan terminal akan berjalan di server tersebut.
          Key-based auth atau password sama-sama didukung.
          {sshCur && ' Saat ini: '} {sshCur ? <span className="font-mono text-secondary">{sshCur.user ? sshCur.user + '@' : ''}{sshCur.host}:{sshCur.remotePath}</span> : 'belum diatur'}
        </p>
        <div className="grid grid-cols-2 gap-1.5">
          <input className="kx-field kx-field-ssh text-sm font-mono" placeholder="host / IP" value={sshForm.host}
            onChange={e => setSshForm(f => ({ ...f, host: e.target.value }))} />
          <input className="kx-field kx-field-ssh text-sm font-mono" placeholder="user (opsional)" value={sshForm.user}
            onChange={e => setSshForm(f => ({ ...f, user: e.target.value }))} />
          <input className="kx-field kx-field-ssh text-sm font-mono" placeholder="port (22)" value={sshForm.port}
            onChange={e => setSshForm(f => ({ ...f, port: e.target.value }))} />
          <input className="kx-field kx-field-ssh text-sm font-mono" type="password" placeholder="password (opsional)" value={sshForm.password}
            onChange={e => setSshForm(f => ({ ...f, password: e.target.value }))} />
          <input className="kx-field kx-field-ssh text-sm font-mono col-span-2" placeholder="identity file (opsional, mis. /root/.ssh/id_ed25519)" value={sshForm.identityFile}
            onChange={e => setSshForm(f => ({ ...f, identityFile: e.target.value }))} />
        </div>
        <div className="flex gap-1.5 pt-2">
          <button className="kx-btn kx-btn-dark kx-btn-sm" disabled={busy || !sshForm.host.trim()}
            onClick={() => saveSsh(false)}>
            {sshCur ? 'Update SSH' : 'Connect via SSH'}
          </button>
          {sshCur && (
            <button className="kx-btn kx-btn-ghost kx-btn-sm" disabled={busy} onClick={() => saveSsh(true)}>
              Disconnect
            </button>
          )}
          {saved && <span className="text-xs text-success self-center">Saved</span>}
          {error && <span className="text-xs text-error self-center">{error}</span>}
        </div>
        {sshCur && (
          <div className="rounded-lg border border-base-300 bg-base-200/50 mt-3">
            <div className="flex items-center gap-2 px-2.5 py-2 border-b border-base-300">
              <span className="text-xs font-semibold shrink-0">Remote folder</span>
              <span className="flex-1 font-mono text-[11px] opacity-60 truncate">{sshCur.remotePath}</span>
              <button className="kx-btn kx-btn-ghost kx-btn-xs shrink-0" disabled={sshDirBusy}
                onClick={() => browseRemoteDir()} title="Refresh">↻</button>
            </div>
            <div className="p-2 space-y-1.5">
              <div className="flex gap-1.5">
                <input className="kx-field kx-field-ssh text-sm font-mono flex-1" placeholder="/remote/path or ~"
                  value={sshDirManual} onChange={e => setSshDirManual(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && sshDirManual.trim()) browseRemoteDir(sshDirManual.trim()) }} />
                <button className="kx-btn kx-btn-dark kx-btn-sm" disabled={sshDirBusy}
                  onClick={() => sshDirManual.trim() && browseRemoteDir(sshDirManual.trim())}>Go</button>
              </div>
              <div className="rounded border border-base-300 bg-base-100 max-h-56 overflow-y-auto font-mono text-xs">
                {sshDirBusy && <div className="p-2 text-white/40">loading…</div>}
                {!sshDirBusy && sshDir && (
                  <>
                    {sshDir.parent !== null && (
                      <button className="w-full text-left px-2.5 py-1.5 hover:bg-base-200/60 text-secondary"
                        onClick={() => browseRemoteDir(sshDir.parent!)}>../</button>
                    )}
                    <div className="px-2.5 py-1 text-white/40 truncate">{sshDir.path}/</div>
                    {sshDir.dirs.map(d => (
                      <button key={d} className="w-full text-left px-2.5 py-1.5 hover:bg-base-200/60 truncate"
                        onClick={() => browseRemoteDir(`${sshDir.path === '/' ? '' : sshDir.path.replace(/\/+$/, '')}/${d}`)}>
                        {d}/
                      </button>
                    ))}
                    {sshDir.dirs.length === 0 && <div className="px-2.5 py-1.5 text-white/40">(no subdirectories)</div>}
                  </>
                )}
                {!sshDirBusy && !sshDir && !sshDirErr && (
                  <div className="p-2 text-white/40">memuat daftar folder…</div>
                )}
              </div>
              {sshDirErr && <div className="text-xs text-error">{sshDirErr}</div>}
              <div className="flex items-center gap-2">
                <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy || sshDirBusy || !sshDir}
                  onClick={() => sshDir && saveSsh(false, sshDir.path)}>
                  Use this folder
                </button>
                <span className="text-[11px] opacity-50">jadi workspace SSH</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// ---------- App .env editor ----------
// Edits the server's own .env (API keys, PORT, feature flags) - the file
// config.js loads at startup. Saved changes need a service restart.
function EnvModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [envPath, setEnvPath] = useState('')
  const [text, setText] = useState('')
  const [orig, setOrig] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!open) return
    setError(''); setSaved(false)
    api.getEnv().then(r => { setEnvPath(r.path); setText(r.text); setOrig(r.text) }).catch(e => setError(e.message))
  }, [open])

  const dirty = text !== orig
  const save = async () => {
    setBusy(true); setError(''); setSaved(false)
    try {
      await api.saveEnv(text)
      setOrig(text); setSaved(true)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 pt-4 pb-2">
          <h2 className="font-bold text-secondary">Environment (.env)</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="px-5 pb-2">
          <p className="text-[11px] opacity-50 font-mono truncate">{envPath || '.env'}</p>
          <p className="text-[11px] opacity-50 mt-1">
            Variabel environment server KABAYAN (API keys, PORT, feature flags).
            Perubahan baru aktif setelah service di-restart.
          </p>
        </div>
        <div className="flex-1 overflow-y-auto px-5 pb-2">
          <textarea
            className="kx-field text-xs font-mono w-full h-72"
            spellCheck={false}
            placeholder={'KEY=value\n# komentar'}
            value={text}
            onChange={e => { setText(e.target.value); setSaved(false) }}
          />
        </div>
        <div className="flex items-center gap-2 px-5 pb-4">
          <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy || !dirty} onClick={save}>
            {busy ? 'Saving…' : 'Save .env'}
          </button>
          <button className="kx-btn kx-btn-ghost kx-btn-sm" disabled={busy}
            onClick={() => { setText(orig); setSaved(false) }}>Reset</button>
          {saved && <span className="text-xs text-success">Tersimpan - restart service untuk apply</span>}
          {error && <span className="text-xs text-error">{error}</span>}
        </div>
      </div>
    </div>
  )
}

// ---------- Integrations (MCP servers + custom tools) ----------
const STATE_STYLE: Record<string, string> = {
  connected: 'bg-emerald-500/20 text-emerald-300',
  connecting: 'bg-amber-500/20 text-amber-300',
  failed: 'bg-red-500/20 text-red-300',
  unknown: 'bg-base-300 text-white/50',
}

function IntegrationsModal({ open, onClose, disabledTools, onToggleTool }: { open: boolean; onClose: () => void; disabledTools: string[]; onToggleTool: (name: string) => void }) {
  const [mcp, setMcp] = useState<McpServerInfo[]>([])
  const [customTools, setCustomTools] = useState<CustomToolInfo[]>([])
  const [allTools, setAllTools] = useState<ToolInfo[]>([])
  const [error, setError] = useState('')
  const [tab, setTab] = useState<'mcp' | 'custom' | 'tools'>('mcp')

  // MCP form
  const [mName, setMName] = useState('')
  const [mTransport, setMTransport] = useState<'http' | 'stdio'>('http')
  const [mUrl, setMUrl] = useState('')
  const [mHeaders, setMHeaders] = useState('')
  const [mCommand, setMCommand] = useState('')
  const [mArgs, setMArgs] = useState('')
  const [mEnv, setMEnv] = useState('')
  const [mCwd, setMCwd] = useState('')
  const [mJson, setMJson] = useState('')
  const [mJsonBusy, setMJsonBusy] = useState(false)
  // Custom tool form
  const [cName, setCName] = useState('')
  const [cDesc, setCDesc] = useState('')
  const [cUrl, setCUrl] = useState('')
  const [cMethod, setCMethod] = useState('POST')
  const [cHeaders, setCHeaders] = useState('')
  const [cParams, setCParams] = useState('')
  const [busy, setBusy] = useState(false)
  const [testResult, setTestResult] = useState<Record<string, string>>({})

  const refresh = useCallback(async () => {
    try {
      const r = await api.listIntegrations()
      setMcp(r.mcp); setCustomTools(r.customTools); setAllTools(r.tools)
    } catch (e: any) { setError(e.message) }
  }, [])

  useEffect(() => { if (open) { setError(''); refresh() } }, [open, refresh])

  const parseJson = (s: string, field: string) => {
    if (!s.trim()) return undefined
    try { return JSON.parse(s) } catch { throw new Error(`${field}: invalid JSON`) }
  }

  const addMcp = async () => {
    setBusy(true); setError('')
    try {
      if (mTransport === 'stdio') {
        await api.addMcpServer({
          name: mName.trim(), command: mCommand.trim(),
          args: mArgs.trim() ? mArgs.trim().split(/\s+/) : undefined,
          env: parseJson(mEnv, 'env'), cwd: mCwd.trim() || undefined,
        })
      } else {
        await api.addMcpServer({ name: mName.trim(), url: mUrl.trim(), headers: parseJson(mHeaders, 'headers') })
      }
      setMName(''); setMUrl(''); setMHeaders(''); setMCommand(''); setMArgs(''); setMEnv(''); setMCwd('')
      await refresh()
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const importMcpJson = async () => {
    setMJsonBusy(true); setError('')
    try {
      const parsed = JSON.parse(mJson)
      const map = parsed?.mcpServers && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers
        : (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null)
      if (!map) throw new Error('JSON harus object berisi "mcpServers" atau map nama → config')
      const entries = Object.entries(map).filter(([, v]) => v && typeof v === 'object') as [string, any][]
      if (!entries.length) throw new Error('Tidak ada server ditemukan di JSON')
      const errors: string[] = []
      let added = 0
      for (const [name, cfg] of entries) {
        try {
          if (cfg.command) {
            await api.addMcpServer({
              name, command: String(cfg.command),
              args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
              env: cfg.env && typeof cfg.env === 'object' ? cfg.env : undefined,
              cwd: cfg.cwd ? String(cfg.cwd) : undefined,
            })
          } else if (cfg.url) {
            await api.addMcpServer({
              name, url: String(cfg.url),
              headers: cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : undefined,
            })
          } else {
            errors.push(`${name}: tidak ada command/url`)
            continue
          }
          added++
        } catch (e: any) { errors.push(`${name}: ${e.message}`) }
      }
      setMJson('')
      await refresh()
      if (errors.length) setError(`${added} server ditambahkan. Gagal: ${errors.join(' · ')}`)
    } catch (e: any) { setError(e.message) }
    finally { setMJsonBusy(false) }
  }

  const addTool = async () => {
    setBusy(true); setError('')
    try {
      const headers = parseJson(cHeaders, 'headers')
      const parameters = cParams.trim() ? JSON.stringify(parseJson(cParams, 'parameters')) : undefined
      await api.addCustomTool({
        name: cName.trim(), description: cDesc.trim(), url: cUrl.trim(),
        method: cMethod, headers, parameters,
      })
      setCName(''); setCDesc(''); setCUrl(''); setCHeaders(''); setCParams('')
      await refresh()
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const testTool = async (name: string) => {
    setTestResult(r => ({ ...r, [name]: 'testing…' }))
    try {
      const r = await api.testCustomTool(name)
      setTestResult(prev => ({ ...prev, [name]: `HTTP ${r.status} ${r.ok ? 'OK' : 'FAIL'} - ${r.sample.slice(0, 120)}` }))
    } catch (e: any) {
      setTestResult(prev => ({ ...prev, [name]: `error: ${e.message}` }))
    }
  }

  if (!open) return null
  const srcBadge = (s?: string) => (
    <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
      s === 'mcp' ? 'bg-sky-500/20 text-sky-300' : s === 'custom' ? 'bg-purple-500/20 text-purple-300' : 'bg-base-300 text-white/50'}`}>{s || 'builtin'}</span>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 pt-4 pb-2">
          <h2 className="font-bold text-secondary">Integrations</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="flex gap-1 px-5 pb-2">
          {(['mcp', 'custom', 'tools'] as const).map(t => (
            <button key={t} onClick={() => setTab(t)}
              className={`px-3 py-1.5 text-xs font-semibold rounded-lg ${tab === t ? 'bg-secondary/15 text-secondary' : 'hover:bg-base-200 opacity-70'}`}>
              {t === 'mcp' ? `MCP Servers (${mcp.length})` : t === 'custom' ? `Custom Tools (${customTools.length})` : `All Tools (${allTools.length})`}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto px-5 pb-4">
          {error && <div className="rounded-lg border border-error/40 bg-error/10 text-error text-xs px-3 py-2 mb-3">{error}</div>}

          {tab === 'mcp' && (
            <div className="flex flex-col gap-3">
              {mcp.map(s => (
                <div key={s.name} className="rounded-lg border border-base-300 bg-base-200/50 p-3">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm">{s.name}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${STATE_STYLE[s.state] || STATE_STYLE.unknown}`}>{s.state}</span>
                    {s.managed === 'env' && <span className="rounded px-1.5 py-0.5 text-[10px] bg-base-300 text-white/50">env</span>}
                    <span className="text-[11px] opacity-50">{s.tools} tools</span>
                    <div className="flex-1" />
                    <button className="kx-btn kx-btn-ghost kx-btn-xs" onClick={async () => { setError(''); try { await api.reconnectMcp(s.name); await refresh() } catch (e: any) { setError(e.message) } }}>reconnect</button>
                    {s.managed === 'file' && (
                      <button className="kx-btn kx-btn-danger kx-btn-xs" onClick={async () => { setError(''); try { await api.removeMcpServer(s.name); await refresh() } catch (e: any) { setError(e.message) } }}>remove</button>
                    )}
                  </div>
                  <div className="text-[11px] opacity-50 font-mono mt-1 truncate">{s.transport === 'stdio' ? [s.command, ...(s.args || [])].join(' ') : s.url}</div>
                  {s.error && <div className="text-[11px] text-error mt-1">{s.error}</div>}
                </div>
              ))}
              {mcp.length === 0 && <p className="text-xs opacity-50">No MCP servers configured. Add one below or set MCP_SERVERS env.</p>}
              <div className="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
                <p className="text-xs font-semibold opacity-70">ADD MCP SERVER</p>
                <div className="flex gap-2">
                  <input className="kx-field text-xs flex-1" placeholder="name (e.g. filesystem)" value={mName} onChange={e => setMName(e.target.value)} />
                  <select className="kx-field text-xs" value={mTransport} onChange={e => setMTransport(e.target.value as 'http' | 'stdio')}>
                    <option value="http">HTTP</option>
                    <option value="stdio">stdio</option>
                  </select>
                </div>
                {mTransport === 'http' ? (
                  <>
                    <input className="kx-field text-xs font-mono" placeholder="https://host/mcp" value={mUrl} onChange={e => setMUrl(e.target.value)} />
                    <input className="kx-field text-xs font-mono" placeholder='headers JSON (optional): {"Authorization":"Bearer …"}' value={mHeaders} onChange={e => setMHeaders(e.target.value)} />
                  </>
                ) : (
                  <>
                    <input className="kx-field text-xs font-mono" placeholder="command (e.g. npx)" value={mCommand} onChange={e => setMCommand(e.target.value)} />
                    <input className="kx-field text-xs font-mono" placeholder="args (space separated, optional)" value={mArgs} onChange={e => setMArgs(e.target.value)} />
                    <input className="kx-field text-xs font-mono" placeholder='env JSON (optional): {"KEY":"value"}' value={mEnv} onChange={e => setMEnv(e.target.value)} />
                    <input className="kx-field text-xs font-mono" placeholder="cwd (optional)" value={mCwd} onChange={e => setMCwd(e.target.value)} />
                  </>
                )}
                <button className="kx-btn kx-btn-primary kx-btn-sm self-start" disabled={busy || !mName.trim() || (mTransport === 'http' ? !mUrl.trim() : !mCommand.trim())} onClick={addMcp}>
                  {busy ? 'Connecting…' : 'Connect'}
                </button>
              </div>
              <div className="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
                <p className="text-xs font-semibold opacity-70">IMPORT mcpServers JSON</p>
                <p className="text-[11px] opacity-50">
                  Paste config gaya Claude Desktop/Cursor — semua server di dalamnya langsung didaftarkan.
                  Format: <code className="font-mono">{'{"mcpServers":{"nama":{"command":"…","args":[…],"env":{…}} atau {"url":"https://…","headers":{…}}}}'}</code>
                </p>
                <textarea
                  className="kx-field text-xs font-mono w-full"
                  rows={6}
                  placeholder={'{\n  "mcpServers": {\n    "Roblox_Studio": {\n      "command": "cmd.exe",\n      "args": ["/c", "cd /d %LOCALAPPDATA%\\Roblox && .\\mcp.bat"]\n    }\n  }\n}'}
                  value={mJson}
                  onChange={e => setMJson(e.target.value)}
                />
                <button className="kx-btn kx-btn-primary kx-btn-sm self-start" disabled={mJsonBusy || !mJson.trim()} onClick={importMcpJson}>
                  {mJsonBusy ? 'Importing…' : 'Import Servers'}
                </button>
              </div>
            </div>
          )}

          {tab === 'custom' && (
            <div className="flex flex-col gap-3">
              {customTools.map(t => (
                <div key={t.name} className="rounded-lg border border-base-300 bg-base-200/50 p-3">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-sm font-mono">{t.name}</span>
                    <span className="rounded px-1.5 py-0.5 text-[10px] bg-purple-500/20 text-purple-300">{t.method || 'POST'}</span>
                    <div className="flex-1" />
                    <button className="kx-btn kx-btn-ghost kx-btn-xs" onClick={() => testTool(t.name)}>test</button>
                    <button className="kx-btn kx-btn-danger kx-btn-xs" onClick={async () => { setError(''); try { await api.removeCustomTool(t.name); await refresh() } catch (e: any) { setError(e.message) } }}>remove</button>
                  </div>
                  {t.description && <div className="text-[11px] opacity-60 mt-1">{t.description}</div>}
                  <div className="text-[11px] opacity-50 font-mono mt-1 truncate">{t.url}</div>
                  {testResult[t.name] && <div className="text-[11px] text-secondary mt-1 font-mono">{testResult[t.name]}</div>}
                </div>
              ))}
              {customTools.length === 0 && <p className="text-xs opacity-50">No custom tools yet. Create one that calls an HTTP endpoint.</p>}
              <div className="rounded-lg border border-base-300 p-3 flex flex-col gap-2">
                <p className="text-xs font-semibold opacity-70">ADD CUSTOM TOOL (HTTP)</p>
                <div className="grid grid-cols-2 gap-2">
                  <input className="kx-field text-xs font-mono" placeholder="tool_name" value={cName} onChange={e => setCName(e.target.value)} />
                  <select className="kx-field text-xs" value={cMethod} onChange={e => setCMethod(e.target.value)}>
                    {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(m => <option key={m}>{m}</option>)}
                  </select>
                </div>
                <input className="kx-field text-xs" placeholder="description (what the AI sees)" value={cDesc} onChange={e => setCDesc(e.target.value)} />
                <input className="kx-field text-xs font-mono" placeholder="https://api.example.com/endpoint" value={cUrl} onChange={e => setCUrl(e.target.value)} />
                <details>
                  <summary className="text-[11px] opacity-50 cursor-pointer">advanced: headers / parameters JSON</summary>
                  <input className="kx-field text-xs font-mono mt-1" placeholder='headers: {"Authorization":"Bearer …"}' value={cHeaders} onChange={e => setCHeaders(e.target.value)} />
                  <input className="kx-field text-xs font-mono mt-1" placeholder='parameters schema (optional)' value={cParams} onChange={e => setCParams(e.target.value)} />
                </details>
                <button className="kx-btn kx-btn-primary kx-btn-sm self-start" disabled={busy || !cName.trim() || !cUrl.trim()} onClick={addTool}>
                  {busy ? '…' : 'Create tool'}
                </button>
              </div>
            </div>
          )}

          {tab === 'tools' && (
            <div className="flex flex-col gap-1">
              {allTools.map(t => {
                const off = disabledTools.includes(t.name)
                return (
                  <div key={t.name} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-base-200">
                    <button className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${off ? 'bg-red-500/20 text-red-300' : 'bg-emerald-500/20 text-emerald-300'}`} onClick={() => onToggleTool(t.name)}>{off ? 'off' : 'on'}</button>
                    {srcBadge(t.source)}
                    <span className="text-xs font-mono font-semibold">{t.name}</span>
                    <span className="text-[11px] opacity-60 truncate flex-1">{t.description}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------- Skills manager ----------
interface SkillInfo { name: string; description: string; source: string; readonly: boolean; path?: string }
interface SkillDetail extends SkillInfo { body: string }

function SkillsModal({ open, onClose, onInstallCommand }: { open: boolean; onClose: () => void; onInstallCommand?: (cmd: string) => void }) {
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [installCmd, setInstallCmd] = useState('')
  const [editing, setEditing] = useState<SkillDetail | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)

  const refresh = useCallback(async () => {
    try { setSkills((await api.listSkills()).skills) } catch (e: any) { setError(e.message) }
  }, [])

  useEffect(() => { if (open) { setError(''); setEditing(null); setIsNew(false); refresh() } }, [open, refresh])

  const openSkill = async (name: string) => {
    setError(''); setSaved(false)
    try {
      const { skill } = await api.getSkill(name)
      setEditing(skill); setIsNew(false)
    } catch (e: any) { setError(e.message) }
  }

  const newSkill = () => {
    setEditing({ name: '', description: '', body: '# Skill instructions\n\nDescribe what the agent should do when this skill loads.\n', source: 'user', readonly: false })
    setIsNew(true); setSaved(false); setError('')
  }

  const save = async () => {
    if (!editing) return
    setBusy(true); setError(''); setSaved(false)
    try {
      if (isNew) await api.createSkill({ name: editing.name, description: editing.description, body: editing.body })
      else await api.updateSkill(editing.name, { name: editing.name, description: editing.description, body: editing.body })
      setSaved(true); setIsNew(false)
      await refresh()
      if (!isNew) openSkill(editing.name)
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const remove = async () => {
    if (!editing) return
    setBusy(true); setError('')
    try {
      await api.deleteSkill(editing.name)
      setEditing(null); await refresh()
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 pt-4 pb-2">
          <h2 className="font-bold text-secondary">Skills</h2>
          <span className="text-[11px] opacity-50 ml-2">{skills.length} packs</span>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-dark kx-btn-sm" onClick={newSkill}>+ New</button>
          <button className="kx-btn kx-btn-ghost kx-btn-sm ml-1" onClick={onClose}>✕</button>
        </div>
        {onInstallCommand && (
          <form className="px-5 pb-3 flex gap-2" onSubmit={e => { e.preventDefault(); const c = installCmd.trim(); if (c) { onInstallCommand(c); setInstallCmd('') } }}>
            <input className="kx-field flex-1 font-mono text-xs" placeholder="npx skills add user/repo" value={installCmd} onChange={e => setInstallCmd(e.target.value)} />
            <button className="kx-btn kx-btn-dark kx-btn-sm" disabled={!installCmd.trim()}>Install</button>
          </form>
        )}
        <div className="flex-1 overflow-y-auto px-5 pb-4 grid md:grid-cols-2 gap-3">
          {/* list */}
          <div className="flex flex-col gap-1">
            {skills.map(s => (
              <button key={`${s.source}:${s.name}`}
                className={`text-left rounded-lg px-3 py-2 border ${editing?.name === s.name ? 'border-secondary/60 bg-secondary/10' : 'border-base-300 hover:bg-base-200'}`}
                onClick={() => openSkill(s.name)}>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-mono font-semibold">{s.name}</span>
                  <span className={`rounded px-1.5 py-0.5 text-[10px] ${s.source === 'builtin' ? 'bg-base-300 text-white/50' : s.source === 'project' ? 'bg-sky-500/20 text-sky-300' : 'bg-purple-500/20 text-purple-300'}`}>{s.source}</span>
                </div>
                <div className="text-[11px] opacity-60 mt-0.5 leading-snug">{s.description}</div>
              </button>
            ))}
            {skills.length === 0 && <p className="text-xs opacity-50">No skills found.</p>}
          </div>
          {/* editor */}
          <div className="flex flex-col gap-2">
            {error && <div className="rounded-lg border border-error/40 bg-error/10 text-error text-xs px-3 py-2">{error}</div>}
            {editing ? (
              <>
                <input className="kx-field text-xs font-mono" placeholder="skill_name"
                  value={editing.name} disabled={!isNew}
                  onChange={e => setEditing({ ...editing, name: e.target.value })} />
                <input className="kx-field text-xs" placeholder="description (shown to the AI)"
                  value={editing.description}
                  onChange={e => setEditing({ ...editing, description: e.target.value })} />
                <textarea className="kx-field flex-1 font-mono text-xs !rounded-lg min-h-56"
                  placeholder="Markdown instructions loaded via the load_skill tool…"
                  value={editing.body}
                  onChange={e => setEditing({ ...editing, body: e.target.value })} />
                <div className="flex items-center gap-2">
                  {!editing.readonly && (
                    <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy} onClick={save}>
                      {busy ? '…' : isNew ? 'Create' : 'Save'}
                    </button>
                  )}
                  {!isNew && (
                    <button className="kx-btn kx-btn-danger kx-btn-sm" disabled={busy}
                      onClick={remove}>{editing.readonly ? 'Delete built-in' : 'Delete'}</button>
                  )}
                  {editing.readonly && <span className="text-[11px] opacity-50">built-in file - deletable</span>}
                  {saved && <span className="text-xs text-success">Saved</span>}
                </div>
              </>
            ) : (
              <div className="text-xs opacity-40 p-4 text-center">
                Select a skill to view, or create a new one.<br />
                Skills are markdown instruction packs the agent loads on demand via the <code>load_skill</code> tool.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- Integration helper guide ----------
function GuideModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null
  const Step = ({ n, title, children }: { n: number; title: string; children: ReactNode }) => (
    <div className="rounded-xl border border-base-300 bg-base-200/40 p-4">
      <div className="flex items-center gap-2 mb-2">
        <span className="w-6 h-6 rounded-full bg-secondary/20 text-secondary text-xs font-bold flex items-center justify-center">{n}</span>
        <h3 className="font-semibold text-sm">{title}</h3>
      </div>
      <div className="text-xs opacity-70 leading-relaxed space-y-1.5">{children}</div>
    </div>
  )
  const Code = ({ children }: { children: string }) => (
    <pre className="rounded-lg bg-[#0b1120] border border-base-300 p-2.5 font-mono text-[11px] overflow-x-auto whitespace-pre-wrap break-all text-emerald-200/90 my-1">{children}</pre>
  )
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 pt-4 pb-2">
          <h2 className="font-bold text-secondary">Integration Helper</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 pb-5 space-y-3">
          <p className="text-xs opacity-60 leading-relaxed">
            KABAYAN punya 3 cara memperluas kemampuannya: <b>skills</b> (instruksi markdown),
            <b> custom tools</b> (HTTP API buatan sendiri), dan <b>MCP servers</b> (tool dari server eksternal).
            Semua tool yang terdaftar otomatis bisa dipakai AI di chat.
          </p>

          <Step n={1} title="MCP Server - yang sudah Streamable HTTP">
            <p>Buka <b>Integrations → MCP Servers → Add server</b>, isi nama + URL + headers (opsional JSON), lalu connect.
            Tool remote otomatis terdaftar sebagai <code>mcp_&lt;server&gt;_&lt;tool&gt;</code> dan muncul di prompt AI.</p>
            <Code>{`{
  "name": "my-server",
  "url": "https://example.com/mcp",
  "headers": { "Authorization": "Bearer ..." }
}`}</Code>
          </Step>

          <Step n={2} title="MCP Server stdio (Roblox Studio MCP, filesystem, github, memory, dll)">
            <p>KABAYAN hanya bicara <b>Streamable HTTP</b>, sedangkan kebanyakan MCP server jalan via <b>stdio</b>.
            Solusinya: bridge stdio → HTTP pakai <code>supergateway</code> di server yang sama.</p>
            <Code>{`# contoh: filesystem MCP di port 8000
npx -y supergateway \\
  --stdio "npx -y @modelcontextprotocol/server-filesystem /root/project" \\
  --port 8000 --outputTransport streamableHttp

# lalu di KABAYAN tambahkan:
# url: http://localhost:8000/mcp`}</Code>
            <p><b>Roblox Studio MCP</b>: install plugin MCP di Roblox Studio (server stdio-nya jalan di dalam Studio),
            lalu jalankan wrapper HTTP-nya via supergateway dengan command yang disediakan plugin tersebut.
            Pastikan Studio sedang terbuka. Kalau plugin hanya expose SSE (bukan streamableHttp), cek opsi output
            supergateway versi terbaru atau pakai reverse proxy.</p>
          </Step>

          <Step n={3} title="Custom HTTP Tool - API apapun tanpa MCP">
            <p>Buka <b>Integrations → Custom Tools → New</b>. Isi nama, deskripsi (untuk AI), URL, method,
            headers, dan JSON schema parameter. GET/DELETE mengirim args sebagai query params; method lain sebagai JSON body.
            Pakai tombol <b>Test</b> untuk cek endpoint sebelum dipakai.</p>
            <p>Cocok untuk: API internal, webhook, endpoint Brainxiex (<code>/api/tools/*</code>, <code>/api/search/*</code>),
            atau service buatan sendiri.</p>
          </Step>

          <Step n={4} title="Skills - instruksi khusus">
            <p>Buka <b>Skills → + New</b> untuk bikin skill markdown (name + description + body).
            AI melihat daftarnya di system prompt dan memuat isi lengkapnya lewat tool <code>load_skill</code>
            saat tugas cocok. Skill di folder project (<code>.devin/skills/</code>, <code>.claude/skills/</code>,
            <code>AGENTS.md</code>, dll) juga otomatis terbaca.</p>
          </Step>

          <Step n={5} title="Kelola & batasi">
            <p>Matikan tool yang tidak dipakai lewat toggle di panel <b>TOOLS &amp; SKILLS</b> sidebar
            (misal <code>deep_research</code> yang mahal quota, atau <code>run_command</code>).</p>
            <p>Butuh provider lain? Set <code>GEMINI_API_KEY</code> (Google) atau <code>OPENAI_API_KEY</code>
            di <code>.env</code> lalu restart - modelnya muncul di dropdown dengan prefix <code>google:</code>/<code>openai:</code>.</p>
          </Step>
        </div>
      </div>
    </div>
  )
}

// ---------- Guild / community ----------
function GuildModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null
  const Card = ({ title, desc, href, label }: { title: string; desc: string; href?: string; label?: string }) => (
    <a href={href || '#'} onClick={e => !href && e.preventDefault()}
      className={`rounded-xl border border-base-300 bg-base-200/40 p-4 block ${href ? 'hover:border-secondary/50 transition-colors' : 'opacity-60 cursor-default'}`}>
      <div className="font-semibold text-sm text-secondary">{title}</div>
      <div className="text-xs opacity-60 mt-1 leading-relaxed">{desc}</div>
      {label && <div className="text-[11px] mt-2 text-secondary/80">{label} →</div>}
    </a>
  )
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-lg rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5 flex flex-col max-h-[80vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-1">
          <h2 className="font-bold text-secondary">Guild</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <p className="text-xs opacity-60 mb-4">Komunitas dan ekosistem KABAYAN by Brainxiex Development.</p>
        <div className="flex-1 overflow-y-auto space-y-3">
          <Card title="Brainxiex" desc="Platform utama - API AI, OAuth login, dan layanan Brainxiex Development."
            href="https://brainxiex.com" label="brainxiex.com" />
          <Card title="Dokumentasi API" desc="Referensi endpoint Brainxiex: AI, googleAI, deep-research, tools, search, dan lainnya."
            href="https://brainxiex.com/docs" label="brainxiex.com/docs" />
          <Card title="Dashboard API Key" desc="Buat dan kelola API key Brainxiex untuk dipakai KABAYAN dan aplikasimu."
            href="https://brainxiex.com/dashboard/apikey" label="dashboard/apikey" />
          <Card title="Brainxiex AI Chat" desc="Coba model-model Brainxiex langsung di browser." 
            href="https://brainxiex.com/ai" label="brainxiex.com/ai" />
          <Card title="Discord Guild" desc="Server komunitas KABAYAN - diskusi, showcase project, dan request fitur. Invite link segera hadir."
            label="Coming soon" />
        </div>
      </div>
    </div>
  )
}

// ---------- Profile (account + API key + usage) ----------
function ProfileModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [me, setMe] = useState<User | null>(null)
  const [key, setKey] = useState<{ hasKey: boolean; source: string | null } | null>(null)
  const [usage, setUsage] = useState<{ requests?: number; totalTokens?: number; limit?: { remaining?: number }; quota?: { remaining?: number } } | null>(null)
  const [cwd, setCwd] = useState('')
  const [newKey, setNewKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const refresh = () => {
    api.apikeyStatus().then(setKey).catch(() => {})
    api.usage().then(r => setUsage(r.usage)).catch(() => {})
  }
  useEffect(() => {
    if (!open) return
    setMsg(''); setNewKey('')
    api.me().then(r => setMe(r.user)).catch(() => {})
    api.getSettings().then(r => setCwd(r.cwd || r.settings?.projectPath || '')).catch(() => {})
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const saveKey = async () => {
    if (!newKey.trim()) return
    setBusy(true); setMsg('')
    try {
      await api.saveApikey(newKey.trim())
      setNewKey(''); setMsg('API key tersimpan')
      refresh()
    } catch (e: any) { setMsg(e.message || 'Gagal menyimpan key') }
    finally { setBusy(false) }
  }
  const clearKey = async () => {
    setBusy(true); setMsg('')
    try { await api.clearApikey(); setMsg('API key dihapus'); refresh() }
    catch (e: any) { setMsg(e.message || 'Gagal') }
    finally { setBusy(false) }
  }

  if (!open) return null
  const remaining = usage?.limit?.remaining ?? usage?.quota?.remaining
  const initial = (me?.display_name || me?.email || '?').charAt(0).toUpperCase()
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl border border-base-300 bg-base-100 shadow-2xl p-5 max-h-[85vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-center mb-4">
          <div className="w-11 h-11 rounded-full bg-secondary/20 text-secondary flex items-center justify-center font-black text-lg mr-3">{initial}</div>
          <div className="flex-1 min-w-0">
            <div className="font-bold truncate">{me?.display_name || 'User'}</div>
            <div className="text-xs opacity-60 truncate">{me?.email}</div>
          </div>
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>

        <p className="text-xs font-semibold opacity-60 mb-1.5 flex items-center gap-1.5">
          <MenuIcon><path d="m15.5 7.5 3 3L22 7l-3-3"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/></MenuIcon>
          API KEY
        </p>
        <div className="rounded-lg border border-base-300 bg-base-200/50 p-3 mb-3">
          <div className="flex items-center gap-2">
            <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${key?.hasKey ? 'bg-emerald-500/20 text-emerald-300' : 'bg-base-300 text-white/50'}`}>
              {key?.hasKey ? 'AKTIF' : 'BELUM ADA'}
            </span>
            {key?.source && <span className="text-[11px] opacity-50">via {key.source}</span>}
          </div>
          {remaining !== undefined && (
            <div className="mt-2">
              <div className="text-[11px] opacity-60">Sisa limit Brainxiex</div>
              <div className="text-xl font-black text-secondary">{remaining.toLocaleString('id-ID')}</div>
            </div>
          )}
          <div className="text-[11px] opacity-60 mt-1">
            {usage?.totalTokens ? `${usage.totalTokens.toLocaleString('id-ID')} token terpakai` : ''}
            {usage?.requests ? ` · ${usage.requests} request` : ''}
          </div>
          <div className="flex gap-2 mt-3">
            <input className="kx-field flex-1 font-mono text-xs" type="password" placeholder="Paste API key baru…"
              value={newKey} onChange={e => setNewKey(e.target.value)} />
            <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy || !newKey.trim()} onClick={saveKey}>Save</button>
          </div>
          <div className="flex gap-2 mt-2">
            <button className="kx-btn kx-btn-dark kx-btn-sm flex-1"
              onClick={() => window.open('https://brainxiex.com/dashboard/apikey', '_blank')}>
              Beli / Kelola di Dashboard
            </button>
            {key?.hasKey && (
              <button className="kx-btn kx-btn-ghost kx-btn-sm" disabled={busy} onClick={clearKey}>Hapus</button>
            )}
          </div>
          {msg && <div className="text-xs text-secondary mt-2">{msg}</div>}
        </div>

        <p className="text-xs font-semibold opacity-60 mb-1.5 flex items-center gap-1.5">
          <MenuIcon><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></MenuIcon>
          PROJECT
        </p>
        <div className="rounded-lg border border-base-300 bg-base-200/50 p-3 mb-3 font-mono text-xs break-all">
          {cwd || '(sandbox workspace)'}
        </div>
      </div>
    </div>
  )
}

// ---------- App ----------
function ModelSelect({ models, value, onChange }: {
  models: ModelInfo[]; value: string; onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  const current = models.find(m => m.id === value)
  return (
    <div ref={ref} className="relative">
      <button type="button"
        className="rounded-full bg-base-300 px-2.5 py-1 text-[11px] font-medium opacity-80 max-w-44 truncate"
        onClick={() => setOpen(o => !o)}>
        {current ? `${current.name} · ${current.provider}` : (value || 'cecep')}
      </button>
      {open && (
        <div className="absolute bottom-full left-0 mb-1 z-50 max-h-64 overflow-y-auto rounded-lg border border-base-300 bg-base-100 shadow-xl min-w-48">
          {models.map(m => (
            <button key={m.id}
              className={`w-full text-left px-3 py-1.5 text-xs hover:bg-base-300/60 truncate ${m.id === value ? 'text-secondary' : ''}`}
              onClick={() => { onChange(m.id); setOpen(false) }}>
              {m.name} · {m.provider}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------- Agents (multi-agent profiles for delegation) ----------
const AGENT_PRESETS: { name: string; description: string; system_prompt: string }[] = [
  { name: 'Researcher', description: 'Mencari dan merangkum informasi', system_prompt: 'You are a research specialist. Gather information thoroughly using available tools, verify facts, and return a well-structured concise report with sources.' },
  { name: 'Coder', description: 'Menulis dan me-review kode', system_prompt: 'You are a senior software engineer. Write clean, correct, idiomatic code. Explain trade-offs briefly. Always verify changes compile or run when possible.' },
  { name: 'Writer', description: 'Menulis konten dan dokumen', system_prompt: 'You are a professional writer. Produce clear, engaging content in the requested language and style. Keep formatting clean.' },
]

function AgentsModal({ open, onClose, onOpenConversation }: {
  open: boolean; onClose: () => void; onOpenConversation: (id: string) => void
}) {
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [form, setForm] = useState({ name: '', description: '', system_prompt: '', model: '', tools: '' })

  const load = useCallback(async () => {
    try { setAgents((await api.listAgents()).agents) } catch {}
  }, [])
  useEffect(() => { if (open) { setError(''); setEditing(null); resetForm(); load() } }, [open, load])
  const resetForm = () => setForm({ name: '', description: '', system_prompt: '', model: '', tools: '' })

  const submit = async () => {
    setBusy(true); setError('')
    try {
      const body: AgentInput = {
        name: form.name.trim(),
        description: form.description.trim(),
        system_prompt: form.system_prompt.trim(),
        model: form.model.trim() || null,
        tools: form.tools.trim() ? form.tools.split(',').map(t => t.trim()).filter(Boolean) : null,
      }
      if (editing) await api.updateAgent(editing, body)
      else await api.createAgent(body)
      resetForm(); setEditing(null); await load()
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const startEdit = (a: AgentInfo) => {
    setEditing(a.id)
    setForm({
      name: a.name, description: a.description || '', system_prompt: a.system_prompt || '',
      model: a.model || '', tools: a.tools ? a.tools.join(', ') : '',
    })
  }

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 py-3 border-b border-base-300 shrink-0">
          <h2 className="font-bold text-secondary">Agent Profiles</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          <p className="text-[11px] opacity-60 leading-snug">
            Agent profiles dipakai agent utama untuk delegasi subtask (tools <code>delegate_task</code> / <code>delegate_tasks</code> untuk paralel).
            Masing-masing punya persona, opsional model dan whitelist tools. Hasil run tersimpan di conversation <code>[Agent] nama</code>.
          </p>
          {agents.map(a => (
            <div key={a.id} className="rounded-xl border border-base-300 bg-base-200/40 p-3">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-sm truncate flex-1">{a.name}</span>
                {a.model && <span className="text-[10px] px-2 py-0.5 rounded-full bg-base-300 opacity-70">{a.model}</span>}
              </div>
              {a.description && <p className="text-[11px] opacity-60 mt-0.5">{a.description}</p>}
              {a.system_prompt && <p className="text-[11px] opacity-50 mt-1 line-clamp-2" title={a.system_prompt}>{a.system_prompt}</p>}
              <div className="text-[11px] opacity-60 mt-1">
                {a.tools ? `tools: ${a.tools.slice(0, 5).join(', ')}${a.tools.length > 5 ? ` +${a.tools.length - 5}` : ''}` : 'tools: semua'}
              </div>
              <div className="flex gap-1.5 mt-2">
                <button className="kx-btn kx-btn-ghost kx-btn-xs" disabled={!a.conversation_id}
                  onClick={() => { if (a.conversation_id) { onOpenConversation(a.conversation_id); onClose() } }}>
                  Open chat
                </button>
                <button className="kx-btn kx-btn-ghost kx-btn-xs" onClick={() => startEdit(a)}>Edit</button>
                <div className="flex-1" />
                <button className="kx-btn kx-btn-ghost kx-btn-xs text-error" onClick={async () => { await api.deleteAgent(a.id); load() }}>✕</button>
              </div>
            </div>
          ))}
          {agents.length === 0 && <p className="text-sm opacity-50 text-center py-4">Belum ada agent - buat dari preset di bawah atau form.</p>}
        </div>
        <div className="border-t border-base-300 p-4 shrink-0">
          <p className="text-xs font-semibold opacity-60 mb-2">{editing ? 'Edit agent' : 'New agent'}</p>
          {!editing && agents.length === 0 && (
            <div className="flex gap-1.5 mb-2">
              {AGENT_PRESETS.map(p => (
                <button key={p.name} className="kx-btn kx-btn-ghost kx-btn-xs"
                  onClick={() => setForm({ name: p.name, description: p.description, system_prompt: p.system_prompt, model: '', tools: '' })}>
                  + {p.name}
                </button>
              ))}
            </div>
          )}
          <div className="space-y-2">
            <input className="kx-field text-sm" placeholder="Nama agent (mis. Researcher)" value={form.name}
              onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            <input className="kx-field text-sm" placeholder="Deskripsi singkat (opsional)" value={form.description}
              onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            <textarea className="kx-field text-sm resize-none" rows={3} placeholder="System prompt / persona agent…"
              value={form.system_prompt} onChange={e => setForm(f => ({ ...f, system_prompt: e.target.value }))} />
            <div className="grid grid-cols-2 gap-1.5">
              <input className="kx-field text-sm" placeholder="Model (opsional, kosong = default)" value={form.model}
                onChange={e => setForm(f => ({ ...f, model: e.target.value }))} />
              <input className="kx-field text-sm" placeholder="Whitelist tools, koma (kosong = semua)" value={form.tools}
                onChange={e => setForm(f => ({ ...f, tools: e.target.value }))} />
            </div>
            {error && <p className="text-xs text-error">{error}</p>}
            <div className="flex gap-1.5">
              <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy || !form.name.trim()} onClick={submit}>
                {editing ? 'Save' : 'Create agent'}
              </button>
              {editing && <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => { setEditing(null); resetForm() }}>Cancel</button>}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------- Tasks (scheduled background agent runs) ----------
function TasksModal({ open, onClose, onOpenConversation }: {
  open: boolean; onClose: () => void; onOpenConversation: (id: string) => void
}) {
  const [tasks, setTasks] = useState<TaskInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [form, setForm] = useState({ name: '', prompt: '', kind: 'interval', everyMin: '30', cron: '', at: '', retryMax: '2', backoffMin: '5' })

  const load = useCallback(async () => {
    try { setTasks((await api.listTasks()).tasks) } catch {}
  }, [])
  useEffect(() => { if (open) { setError(''); setEditing(null); resetForm(); load() } }, [open, load])

  const resetForm = () => setForm({ name: '', prompt: '', kind: 'interval', everyMin: '30', cron: '', at: '', retryMax: '2', backoffMin: '5' })

  const scheduleFromForm = (): TaskSchedule | null => {
    if (form.kind === 'interval') {
      const m = Number(form.everyMin)
      if (!m || m < 1) { setError('Interval minimal 1 menit'); return null }
      return { kind: 'interval', everyMs: m * 60000 }
    }
    if (form.kind === 'cron') {
      if (!form.cron.trim()) { setError('Isi ekspresi cron (mis. "0 9 * * *")'); return null }
      return { kind: 'cron', expr: form.cron.trim() }
    }
    if (form.kind === 'once') {
      const t = Date.parse(form.at)
      if (!Number.isFinite(t)) { setError('Pilih tanggal/jam'); return null }
      return { kind: 'once', at: new Date(t).toISOString() }
    }
    return null
  }

  const submit = async () => {
    const schedule = scheduleFromForm()
    if (!schedule) return
    setBusy(true); setError('')
    try {
      const body: TaskInput = {
        name: form.name.trim(), prompt: form.prompt.trim(), schedule,
        retry: { max: Number(form.retryMax) || 0, backoff_ms: (Number(form.backoffMin) || 5) * 60000 },
      }
      if (editing) await api.updateTask(editing, body)
      else await api.createTask(body)
      resetForm(); setEditing(null); await load()
    } catch (e: any) { setError(e.message) }
    finally { setBusy(false) }
  }

  const startEdit = (t: TaskInfo) => {
    setEditing(t.id)
    const s = t.schedule
    setForm({
      name: t.name, prompt: t.prompt,
      kind: s.kind === 'interval' ? 'interval' : s.kind === 'cron' ? 'cron' : 'once',
      everyMin: s.everyMs ? String(Math.round(s.everyMs / 60000)) : '30',
      cron: s.expr || '',
      at: s.at ? s.at.slice(0, 16) : '',
      retryMax: String(t.retry?.max ?? 2),
      backoffMin: String(Math.round((t.retry?.backoff_ms ?? 300000) / 60000)),
    })
  }

  const fmtTime = (iso: string | null) => iso ? new Date(iso).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-'

  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl rounded-2xl border border-base-300 bg-base-100 shadow-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
        <div className="flex items-center px-5 py-3 border-b border-base-300 shrink-0">
          <h2 className="font-bold text-secondary">Background Tasks</h2>
          <div className="flex-1" />
          <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={onClose}>✕</button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {tasks.map(t => (
            <div key={t.id} className="rounded-xl border border-base-300 bg-base-200/40 p-3">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-sm truncate flex-1">{t.name}</span>
                <span className={`text-[10px] px-2 py-0.5 rounded-full ${t.status === 'running' ? 'bg-warning/20 text-warning' : t.enabled ? 'bg-success/15 text-success' : 'bg-base-300 opacity-60'}`}>
                  {t.status === 'running' ? 'running' : t.enabled ? 'active' : 'off'}
                </span>
                {t.last_status === 'error' && <span className="text-[10px] px-2 py-0.5 rounded-full bg-error/15 text-error">failed</span>}
              </div>
              <p className="text-[11px] opacity-60 mt-1 line-clamp-2">{t.prompt}</p>
              <div className="text-[11px] opacity-70 mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5">
                <span>{t.schedule_desc}</span>
                <span>next: {fmtTime(t.next_run_at)}</span>
                <span>runs: {t.run_count}{t.fail_count ? ` · fails: ${t.fail_count}` : ''}</span>
                {t.retry_attempt > 0 && <span className="text-warning">retry {t.retry_attempt}</span>}
              </div>
              {t.last_error && <p className="text-[11px] text-error mt-1 truncate" title={t.last_error}>⚠ {t.last_error}</p>}
              {t.last_result && t.last_status === 'ok' && <p className="text-[11px] opacity-60 mt-1 line-clamp-2" title={t.last_result}>↳ {t.last_result}</p>}
              <div className="flex gap-1.5 mt-2">
                <button className="kx-btn kx-btn-dark kx-btn-xs" disabled={busy || t.status === 'running'}
                  onClick={async () => { setBusy(true); try { await api.runTaskNow(t.id); setTimeout(load, 800) } catch (e: any) { setError(e.message) } finally { setBusy(false) } }}>
                  ▶ Run now
                </button>
                <button className="kx-btn kx-btn-ghost kx-btn-xs" disabled={!t.conversation_id}
                  onClick={() => { if (t.conversation_id) { onOpenConversation(t.conversation_id); onClose() } }}>
                  Open chat
                </button>
                <button className="kx-btn kx-btn-ghost kx-btn-xs" onClick={() => startEdit(t)}>Edit</button>
                <button className="kx-btn kx-btn-ghost kx-btn-xs" onClick={async () => { await api.updateTask(t.id, { enabled: !t.enabled }); load() }}>
                  {t.enabled ? 'Disable' : 'Enable'}
                </button>
                <div className="flex-1" />
                <button className="kx-btn kx-btn-ghost kx-btn-xs text-error" onClick={async () => { await api.deleteTask(t.id); load() }}>✕</button>
              </div>
            </div>
          ))}
          {tasks.length === 0 && <p className="text-sm opacity-50 text-center py-6">No tasks yet - create one below.</p>}
        </div>
        <div className="border-t border-base-300 p-4 shrink-0">
          <p className="text-xs font-semibold opacity-60 mb-2">{editing ? 'Edit task' : 'New task'}</p>
          <div className="space-y-2">
            <input className="kx-field text-sm" placeholder="Name (mis. Cek error log tiap jam)" value={form.name}
              onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            <textarea className="kx-field text-sm resize-none" rows={3} placeholder="Prompt yang dijalankan agent saat jadwal tiba…"
              value={form.prompt} onChange={e => setForm(f => ({ ...f, prompt: e.target.value }))} />
            <div className="grid grid-cols-3 gap-1.5">
              <select className="kx-field text-sm" value={form.kind} onChange={e => setForm(f => ({ ...f, kind: e.target.value }))}>
                <option value="interval">Interval</option>
                <option value="cron">Cron</option>
                <option value="once">Sekali</option>
              </select>
              {form.kind === 'interval' && (
                <input className="kx-field text-sm" type="number" min="1" placeholder="menit" value={form.everyMin}
                  onChange={e => setForm(f => ({ ...f, everyMin: e.target.value }))} />
              )}
              {form.kind === 'cron' && (
                <input className="kx-field text-sm font-mono" placeholder="0 9 * * *" value={form.cron}
                  onChange={e => setForm(f => ({ ...f, cron: e.target.value }))} />
              )}
              {form.kind === 'once' && (
                <input className="kx-field text-sm" type="datetime-local" value={form.at}
                  onChange={e => setForm(f => ({ ...f, at: e.target.value }))} />
              )}
              <input className="kx-field text-sm" type="number" min="0" max="10" title="Retry maks" placeholder="retry" value={form.retryMax}
                onChange={e => setForm(f => ({ ...f, retryMax: e.target.value }))} />
            </div>
            {form.kind === 'cron' && (
              <p className="text-[10px] opacity-50">Format: menit jam tgl-bulan bln hari (mis. <code>*/15 9-17 * * 1-5</code> = tiap 15 mnt jam kerja weekday)</p>
            )}
            {error && <p className="text-xs text-error">{error}</p>}
            <div className="flex gap-1.5">
              <button className="kx-btn kx-btn-primary kx-btn-sm" disabled={busy || !form.name.trim() || !form.prompt.trim()} onClick={submit}>
                {editing ? 'Save' : 'Create task'}
              </button>
              {editing && <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => { setEditing(null); resetForm() }}>Cancel</button>}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<LiveMsg[]>([])
  const [memories, setMemories] = useState<Memory[]>([])
  const [input, setInput] = useState('')
  // Random cheeky placeholder, re-rolled per conversation.
  const inputPlaceholder = useMemo(
    () => INPUT_PLACEHOLDERS[Math.floor(Math.random() * INPUT_PLACEHOLDERS.length)],
    [activeId])
  const [sending, setSending] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1024)
  const [apikey, setApikey] = useState<{ hasKey: boolean; source: string | null } | null>(null)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelChoice, setModelChoiceState] = useState<string>(() => localStorage.getItem('kabayan:model') || '')
  const setModelChoice = (m: string) => {
    setModelChoiceState(m)
    try { localStorage.setItem('kabayan:model', m) } catch {}
  }
  const [thinkOn, setThinkOn] = useState(false)
  // Context stats dari event `context` terakhir (pesan assistant terbaru).
  const lastContext = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const c = (messages[i] as LiveMsg).context
      if (c) return c
    }
    return null
  }, [messages])
  const lastCtxUsage = lastContext?.usage || {}
  const lastCtxCached = lastCtxUsage.prompt_tokens_details?.cached_tokens ?? lastCtxUsage.usage_evidence?.cacheRead?.tokens ?? 0
  const [toolInfo, setToolInfo] = useState<{ tools: { name: string; description: string }[]; skills: { name: string; description: string }[] }>({ tools: [], skills: [] })
  const [debugOpen, setDebugOpen] = useState(false)
  const [termOpen, setTermOpen] = useState(false)
  const [termCommand, setTermCommand] = useState('')
  const [termNonce, setTermNonce] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [providersOpen, setProvidersOpen] = useState(false)
  const [projectOpen, setProjectOpen] = useState(false)
  const [sshOpen, setSshOpen] = useState(false)
  const [integrationsOpen, setIntegrationsOpen] = useState(false)
  const [envOpen, setEnvOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [guildOpen, setGuildOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [tasksOpen, setTasksOpen] = useState(false)
  const [agentsOpen, setAgentsOpen] = useState(false)
  const [disabledTools, setDisabledTools] = useState<string[]>([])
  const [projectInfo, setProjectInfo] = useState<{ path: string | null; cwd: string; ssh?: SshConfig | null }>({ path: null, cwd: '' })
  const [debugLog, setDebugLog] = useState<DebugEntry[]>([])
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const activeIdRef = useRef<string | null>(null)
  activeIdRef.current = activeId
  const [queue, setQueue] = useState<QueueItem[]>([])
  const [queueEdit, setQueueEdit] = useState<number | null>(null)
  const [queueEditText, setQueueEditText] = useState('')
  const queueRef = useRef<QueueItem[]>([])
  const sendingRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [attBusy, setAttBusy] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)

  const refreshConversations = useCallback(async () => {
    try { setConversations((await api.listConversations()).conversations) } catch {}
  }, [])
  const refreshMemories = useCallback(async () => {
    try { setMemories((await api.listMemories()).memories) } catch {}
  }, [])

  useEffect(() => {
    (async () => {
      // OAuth callback lands here with ?token=
      const params = new URLSearchParams(window.location.search)
      const oauthToken = params.get('token')
      if (oauthToken) {
        setToken(oauthToken)
        window.history.replaceState({}, '', '/')
      }
      if (!getToken()) { setAuthChecked(true); return }
      try {
        const { user } = await api.me()
        setUser(user)
        await refreshConversations(); await refreshMemories()
        api.apikeyStatus().then(setApikey).catch(() => {})
        api.listModels().then(r => setModels(r.models)).catch(() => {})
        api.listTools().then(r => setToolInfo({ tools: r.tools, skills: r.skills })).catch(() => {})
        api.getSettings().then(r => { setDisabledTools(r.settings.disabledTools || []); setProjectInfo({ path: r.settings.projectPath || null, cwd: r.cwd || '', ssh: r.settings.ssh || null }) }).catch(() => {})
      } catch { setToken(null) }
      setAuthChecked(true)
    })()
  }, [refreshConversations, refreshMemories])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages])

  // Refresh project info when the picker closes (path may have changed)
  useEffect(() => {
    if (projectOpen) return
    api.getSettings().then(r => setProjectInfo({ path: r.settings.projectPath || null, cwd: r.cwd || '', ssh: r.settings.ssh || null })).catch(() => {})
  }, [projectOpen])

  // Same refresh when the SSH modal closes (connection state may have changed)
  useEffect(() => {
    if (sshOpen) return
    api.getSettings().then(r => setProjectInfo({ path: r.settings.projectPath || null, cwd: r.cwd || '', ssh: r.settings.ssh || null })).catch(() => {})
  }, [sshOpen])

  // -think variants are hidden from the picker; the toggle appends the suffix.
  const baseModels = models.filter(m => !m.id.endsWith('-think'))
  const convModel = conversations.find(c => c.id === activeId)?.model || ''
  const selectedBase = (modelChoice || convModel).replace(/-think$/, '')

  const loadConversation = async (id: string) => {
    setActiveId(id); setSidebarOpen(false); setModelChoiceState('')
    queueRef.current = []; setQueue([]); setQueueEdit(null); setAttachments([])
    try {
      const { messages: msgs } = await api.listMessages(id)
      setMessages(msgs.filter(m => m.role !== 'tool').map(m => ({ ...m })))
    } catch { setMessages([]) }
    const conv = conversations.find(c => c.id === id)
    setThinkOn(!!conv?.model?.endsWith('-think'))
  }

  const newChat = () => {
    setActiveId(null); setMessages([]); setSidebarOpen(false); setThinkOn(false)
    queueRef.current = []; setQueue([]); setQueueEdit(null); setAttachments([])
  }

  const deleteConversation = async (id: string) => {
    await api.deleteConversation(id)
    if (activeId === id) newChat()
    refreshConversations()
  }

  const dbg = useCallback((kind: string, text: string, data?: any) => {
    setDebugLog(prev => {
      const next = [...prev]
      // Merge consecutive delta entries into one growing line
      const last = next[next.length - 1]
      if (kind === 'delta' && last?.kind === 'delta') {
        next[next.length - 1] = { ...last, text: last.text + text }
        return next.slice(-300)
      }
      next.push({ ts: new Date().toLocaleTimeString('en-GB', { hour12: false }), kind, text, data })
      return next.slice(-300)
    })
  }, [])

  // Reset textarea height after the input is cleared (e.g. after send)
  useEffect(() => {
    const el = inputRef.current
    if (el && input === '') el.style.height = 'auto'
  }, [input])

  const attachLines = (files: Attachment[]) =>
    files.map(f => `[Lampiran: ${f.path} - ${f.name} (${f.mime}, ${Math.max(1, Math.round(f.size / 1024))}KB)${f.url ? ` - ${f.url}` : ''}]`)

  const pickFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files || [])
    e.target.value = ''
    for (const f of list) {
      setAttBusy(b => b + 1)
      try { const a = await uploadFile(f); setAttachments(prev => [...prev, a]) }
      catch (err: any) { dbg('error', `Upload ${f.name}: ${err.message}`) }
      finally { setAttBusy(b => b - 1) }
    }
  }

  const send = async (textOverride?: string, filesOverride?: Attachment[]) => {
    let text = (textOverride ?? input).trim()
    let files = filesOverride ?? attachments
    // Oversized pastes become a file attachment instead of hitting the
    // server's message-length limit.
    if (text.length > 19000) {
      try {
        const f = new File([text], `pesan-${Date.now()}.txt`, { type: 'text/plain' })
        files = [...files, await uploadFile(f)]
        text = 'Pesan panjang disimpan sebagai file terlampir.'
      } catch { /* fall through - server has a fallback too */ }
    }
    if (!text && !files.length) return
    if (sendingRef.current) {
      if (textOverride === undefined) {
        setInput('')
        setAttachments([])
        queueRef.current = [...queueRef.current, { text, files }]
        setQueue(queueRef.current)
      }
      return
    }
    if (textOverride === undefined) { setInput(''); setAttachments([]) }
    sendingRef.current = true
    setSending(true)
    abortRef.current = new AbortController()

    // Mirror the server-side format so the bubble matches stored history.
    const lines = attachLines(files)
    const displayText = text && lines.length ? `${text}\n\n${lines.join('\n')}` : (text || lines.join('\n'))

    const liveId = `live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const live: LiveMsg = { role: 'assistant', content: '', streaming: true, tools: [], _cid: liveId }
    setMessages(prev => [...prev.map(m => m.needsContinue ? { ...m, needsContinue: false } : m), { role: 'user', content: displayText }, live])

    // Match by stable client id - object identity breaks after the first
    // update because setMessages stores the fn() result, not `live` itself.
    const updateLive = (fn: (m: LiveMsg) => LiveMsg) =>
      setMessages(prev => prev.map(m => (m as LiveMsg)._cid === liveId ? fn(m as LiveMsg) : m))

    // -think suffix only exists on Brainxiex models; ignore for other providers
    const canThink = !!selectedBase && (!selectedBase.includes(':') || selectedBase.startsWith('brainxiex:'))
    const effectiveModel = selectedBase ? ((thinkOn && canThink) ? `${selectedBase}-think` : selectedBase) : undefined
    if (selectedBase) { try { localStorage.setItem('kabayan:model', selectedBase) } catch {} }
    dbg('request', `"${text.slice(0, 120)}${text.length > 120 ? '…' : ''}"`, { model: effectiveModel || 'default', conversationId: activeIdRef.current })
    try {
      await streamChat(text, activeIdRef.current, {
        onMeta: (cid) => { setActiveId(cid); dbg('meta', `conversationId=${cid}`) },
        onDelta: (t) => {
          updateLive(m => {
            const segs = [...(m.segments || [])]
            const last = segs[segs.length - 1]
            if (last?.kind === 'text') segs[segs.length - 1] = { kind: 'text', text: last.text + t }
            else segs.push({ kind: 'text', text: t })
            return { ...m, content: m.content + t, segments: segs }
          })
          dbg('delta', t)
        },
        onReasoning: (t) => {
          updateLive(m => {
            const segs = [...(m.segments || [])]
            const last = segs[segs.length - 1]
            if (last?.kind === 'thinking') segs[segs.length - 1] = { kind: 'thinking', text: last.text + t }
            else segs.push({ kind: 'thinking', text: t })
            return { ...m, segments: segs }
          })
        },
        onTool: (e) => {
          updateLive(m => {
            const tools = [...(m.tools || [])]
            const idx = tools.findIndex(x => x.name === e.name && x.status === 'running')
            if (e.status === 'running') tools.push({ name: e.name, args: e.args, status: 'running' })
            else if (idx >= 0) tools[idx] = { ...tools[idx], name: e.name, args: tools[idx]?.args ?? e.args, status: e.status as any, error: e.error, result: (e as any).result }
            else tools.push({ name: e.name, args: e.args, status: e.status as any, error: e.error, result: (e as any).result })
            const toolObj = e.status === 'running' ? tools[tools.length - 1] : (idx >= 0 ? tools[idx] : tools[tools.length - 1])
            const segs = [...(m.segments || [])]
            const si = segs.findIndex(s => s.kind === 'tool' && s.t.name === e.name && s.t.status === 'running')
            const seg = { kind: 'tool' as const, t: toolObj }
            if (si >= 0) segs[si] = seg
            else segs.push(seg)
            return { ...m, tools, segments: segs }
          })
          dbg('tool', `${e.name} ${e.status}${e.error ? ` - ${e.error}` : ''}`, e.args)
        },
        onFile: (f) => {
          updateLive(m => ({ ...m, files: [...(m.files || []), f], segments: [...(m.segments || []), { kind: 'file' as const, f }] }))
          dbg('file', `${f.action} ${f.path}${f.diff ? ` (+${f.diff.added}/-${f.diff.removed})` : f.lines ? ` (${f.lines} lines)` : ''}`, f.diff ?? f)
        },
        onCommand: (c) => {
          updateLive(m => {
            const cmds = [...(m.commands || [])]
            const idx = cmds.findIndex(x => x.command === c.command && x.status === 'running')
            if (idx >= 0) cmds[idx] = c
            else cmds.push(c)
            const segs = [...(m.segments || [])]
            const si = segs.findIndex(s => s.kind === 'command' && s.c.command === c.command && s.c.status === 'running')
            const seg = { kind: 'command' as const, c }
            if (si >= 0) segs[si] = seg
            else segs.push(seg)
            return { ...m, commands: cmds, segments: segs }
          })
          dbg('command', c.status === 'running' ? `$ ${c.command}` : `$ ${c.command} → exit ${c.exitCode ?? '-'} (${((c.durationMs ?? 0) / 1000).toFixed(1)}s)`, c.output)
        },
        onDownload: (d) => {
          updateLive(m => ({ ...m, downloads: [...(m.downloads || []), d], segments: [...(m.segments || []), { kind: 'download' as const, d }] }))
          dbg('download', `${d.name} (${d.size} bytes)`, d)
        },
        onContext: (c) => {
          updateLive(m => ({ ...m, context: c }))
          const u = c.usage || {}
          const cached = u.prompt_tokens_details?.cached_tokens ?? u.usage_evidence?.cacheRead?.tokens
          dbg('context', `~${Math.round((c.chars || 0) / 1024)}KB/${Math.round((c.budget || 0) / 1024)}KB · iter ${c.iteration}${u.prompt_tokens ? ` · in ${u.prompt_tokens.toLocaleString()} tok` : ''}${u.completion_tokens ? ` out ${u.completion_tokens.toLocaleString()} tok` : ''}${cached ? ` · cache ${Number(cached).toLocaleString()} tok` : ''}`)
        },
        onDone: (cid) => { updateLive(m => ({ ...m, streaming: false })); dbg('done', `conversationId=${cid ?? ''}`) },
        onError: (msg) => {
          updateLive(m => {
            const empty = /empty response/i.test(msg) && !m.content.trim()
            return { ...m, streaming: false, needsContinue: empty, content: m.content.trim() ? m.content : (empty ? '' : `⚠ ${msg}`) }
          })
          dbg('error', msg)
        },
      }, effectiveModel, abortRef.current?.signal, files.length ? files : undefined)
    } catch (err: any) {
      const aborted = err?.name === 'AbortError'
      updateLive(m => ({ ...m, streaming: false, stopped: aborted || undefined, content: m.content || (aborted ? '' : `⚠ ${err.message}`) }))
      if (!aborted) dbg('error', err.message)
    } finally {
      sendingRef.current = false
      setSending(false)
      abortRef.current = null
      refreshConversations()
      const next = queueRef.current[0]
      if (next !== undefined) {
        queueRef.current = queueRef.current.slice(1)
        setQueue(queueRef.current)
        void send(next.text, next.files)
      }
    }
  }

  const stop = () => { abortRef.current?.abort() }

  const removeQueue = (i: number) => {
    queueRef.current = queueRef.current.filter((_, j) => j !== i)
    setQueue(queueRef.current)
    setQueueEdit(cur => (cur === i ? null : cur !== null && cur > i ? cur - 1 : cur))
  }

  const clearQueue = () => {
    queueRef.current = []
    setQueue([])
    setQueueEdit(null)
  }

  const sendQueuedNow = (i: number) => {
    const item = queueRef.current[i]
    if (!item || sendingRef.current) return
    removeQueue(i)
    void send(item.text, item.files)
  }

  const saveQueueEdit = () => {
    if (queueEdit === null) return
    const t = queueEditText.trim()
    if (t) { queueRef.current[queueEdit] = { ...queueRef.current[queueEdit], text: t }; setQueue(queueRef.current) }
    setQueueEdit(null)
  }

  const runTermCommand = (cmd: string) => {
    setTermCommand(cmd); setTermNonce(n => n + 1); setSkillsOpen(false); setTermOpen(true)
    if (window.innerWidth < 1024) setSidebarOpen(false)
  }

  const logout = async () => {
    try { await api.logout() } catch {}
    setToken(null); setUser(null); setMessages([]); setActiveId(null)
  }

  if (!authChecked) {
    return (
      <DeskShell>
        <div className="h-full flex flex-col items-center justify-center gap-4 bg-base-200">
          <img src="/icons/icon-192.png" alt="KABAYAN" className="w-20 h-20 rounded-2xl" />
          <span className="loading loading-spinner loading-lg text-secondary" />
        </div>
      </DeskShell>
    )
  }
  if (!user) return <DeskShell><AuthScreen onLoggedIn={() => { api.me().then(r => setUser(r.user)); refreshConversations(); refreshMemories(); api.apikeyStatus().then(setApikey).catch(() => {}); api.getSettings().then(r => { setDisabledTools(r.settings.disabledTools || []); setProjectInfo({ path: r.settings.projectPath || null, cwd: r.cwd || '', ssh: r.settings.ssh || null }) }).catch(() => {}) }} /></DeskShell>

  return (
    <DeskShell>
    <div className="h-full flex bg-base-200 overflow-hidden">
      <Sidebar
        conversations={conversations} activeId={activeId} memories={memories}
        user={user} open={sidebarOpen}
        onSelect={loadConversation} onNew={newChat} ssh={projectInfo.ssh}
        onDelete={deleteConversation}
        onDeleteMemory={async id => { await api.deleteMemory(id); refreshMemories() }}
        onAddMemory={async c => { await api.addMemory(c); refreshMemories() }}
        onLogout={logout} onClose={() => setSidebarOpen(false)}
        tools={toolInfo.tools} skills={toolInfo.skills}
        onOpenTerminal={() => { setTermOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenDebug={() => { setDebugOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenPersona={() => { setSettingsOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenProviders={() => { setProvidersOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenProject={() => { setProjectOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenSsh={() => { setSshOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenIntegrations={() => { setIntegrationsOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenEnv={() => { setEnvOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenSkills={() => { setSkillsOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenGuide={() => { setGuideOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenGuild={() => { setGuildOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenProfile={() => { setProfileOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenTasks={() => { setTasksOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        onOpenAgents={() => { setAgentsOpen(true); if (window.innerWidth < 1024) setSidebarOpen(false) }}
        disabledTools={disabledTools}
        onToggleTool={async name => {
          const next = disabledTools.includes(name)
            ? disabledTools.filter(t => t !== name)
            : [...disabledTools, name]
          setDisabledTools(next)
          try { await api.saveSettings({ disabledTools: next }) } catch { setDisabledTools(disabledTools) }
        }}
        onPurged={refreshConversations} />

      <main className="flex-1 flex flex-col min-w-0 bg-base-200">
        <header className="flex items-center gap-2 px-3 h-12 bg-base-100 border-b border-base-300">
          {!sidebarOpen && (
            <button className="kx-btn kx-btn-ghost kx-btn-icon kx-btn-sm !p-1" onClick={() => setSidebarOpen(true)} aria-label="Menu">
              <img src="/icons/icon-192.png" alt="KABAYAN" className="w-6 h-6 rounded" />
            </button>
          )}
          <span className="font-bold tracking-tight text-secondary">KABAYAN</span>
          <span className="text-xs opacity-50 ml-2 hidden sm:inline">Think Clever. Find A Way.</span>
          <div className="flex-1" />
          {debugOpen && (
            <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => setDebugOpen(false)} title="Close debug console">debug ✕</button>
          )}
          {termOpen && (
            <button className="kx-btn kx-btn-ghost kx-btn-sm" onClick={() => setTermOpen(false)} title="Close terminal">term ✕</button>
          )}
        </header>

        {apikey && !apikey.hasKey && (
          <ApiKeyBanner onSaved={() => api.apikeyStatus().then(setApikey).catch(() => {})} />
        )}

        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto select-text">
            {messages.length === 0 && (
              <div className="text-center mt-24 opacity-70">
                <div className="text-5xl mb-3">🪶</div>
                <h2 className="text-xl font-bold">KABAYAN</h2>
                <p className="text-sm mt-1">AI Agent · By Brainxiex Development</p>
                <p className="text-xs italic mt-3 opacity-60">"Think Clever. Find A Way."</p>
                <p className="text-sm mt-6">Ask anything - coding, research, writing, everyday tasks.</p>
              </div>
            )}
            {messages.map((m, i) => <MessageBubble key={i} m={m} onContinue={() => send('continue')} />)}
          </div>
        </div>

        <div className="border-t border-base-300 bg-base-100 p-3">
          <div className="max-w-3xl mx-auto">
            {queue.length > 0 && (
              <div className="mb-2 rounded-xl border border-base-300 bg-base-200/60 p-2">
                <div className="flex items-center gap-2 px-1 pb-1">
                  <span className="text-[11px] font-semibold opacity-60">PROMPT QUEUE · {queue.length}</span>
                  <div className="flex-1" />
                  <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs" onClick={clearQueue}>Batalkan semua</button>
                </div>
                {queue.map((q, i) => queueEdit === i ? (
                  <div key={i} className="flex gap-1 mb-1">
                    <input
                      className="kx-field !py-1 text-xs flex-1"
                      value={queueEditText}
                      autoFocus
                      onChange={e => setQueueEditText(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { e.preventDefault(); saveQueueEdit() }
                        if (e.key === 'Escape') setQueueEdit(null)
                      }} />
                    <button type="button" className="kx-btn kx-btn-dark kx-btn-xs" onClick={saveQueueEdit}>Simpan</button>
                  </div>
                ) : (
                  <div key={i} className="group flex items-center gap-1 rounded-lg px-2 py-1 text-xs hover:bg-base-300/60">
                    <span className="flex-1 truncate opacity-80">
                      {q.text || '(lampiran)'}{q.files.length ? ` 📎${q.files.length}` : ''}
                    </span>
                    <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100" title="Kirim sekarang" disabled={sending} onClick={() => sendQueuedNow(i)}>↑</button>
                    <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100" title="Edit prompt" onClick={() => { setQueueEdit(i); setQueueEditText(q.text) }}>✎</button>
                    <button type="button" className="kx-btn kx-btn-ghost kx-btn-xs opacity-60 group-hover:opacity-100" title="Hapus dari queue" onClick={() => removeQueue(i)}>✕</button>
                  </div>
                ))}
              </div>
            )}
            {(attachments.length > 0 || attBusy > 0) && (
              <div className="flex flex-wrap gap-1.5 mb-2">
                {attachments.map(a => (
                  <span key={a.path} className="inline-flex items-center gap-1.5 rounded-full border border-base-300 bg-base-200 px-2.5 py-1 text-[11px]">
                    {a.url && (
                      <a href={a.url} target="_blank" rel="noreferrer" className="opacity-60 hover:opacity-100" title="Buka URL publik">
                        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                      </a>
                    )}
                    <span className="max-w-40 truncate">{a.name}</span>
                    <span className="opacity-50">{Math.max(1, Math.round(a.size / 1024))}KB</span>
                    <button type="button" className="opacity-60 hover:opacity-100" title="Hapus lampiran"
                      onClick={() => setAttachments(prev => prev.filter(x => x.path !== a.path))}>✕</button>
                  </span>
                ))}
                {attBusy > 0 && <span className="inline-flex items-center rounded-full border border-base-300 bg-base-200 px-2.5 py-1 text-[11px] opacity-60">mengupload…</span>}
              </div>
            )}
            <div className="flex gap-2 items-end">
            <input ref={fileRef} type="file" multiple hidden onChange={pickFiles} />
            <button type="button" className="kx-btn kx-btn-ghost kx-btn-icon shrink-0" title="Lampirkan file/gambar"
              onClick={() => fileRef.current?.click()}>
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
              </svg>
            </button>
            <textarea
              ref={inputRef}
              className="kx-field resize-none !rounded-xl"
              rows={3}
              placeholder={inputPlaceholder}
              value={input}
              onChange={e => {
                setInput(e.target.value)
                // Auto-grow: expand with content up to ~8 rows, then scroll.
                const el = e.target
                el.style.height = 'auto'
                el.style.height = `${Math.min(el.scrollHeight, 200)}px`
              }}
              onKeyDown={e => {
                // Android soft-keyboard Enter = newline; send via the button.
                if ((window as any).KabayanAndroid) return
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
              }}
              onPaste={e => {
                const t = e.clipboardData.getData('text')
                if (t.length <= 19000) return
                e.preventDefault()
                const pos = inputRef.current?.selectionStart ?? input.length
                const f = new File([t], `pesan-${Date.now()}.txt`, { type: 'text/plain' })
                setAttBusy(b => b + 1)
                uploadFile(f)
                  .then(a => {
                    setAttachments(prev => [...prev, a])
                    const link = `[${a.name}](${a.url || a.path})`
                    setInput(cur => {
                      const p = Math.min(pos, cur.length)
                      return cur.slice(0, p) + link + cur.slice(p)
                    })
                  })
                  .catch(err => dbg('error', `Upload paste: ${err.message}`))
                  .finally(() => setAttBusy(b => b - 1))
              }}
            />
            <button className="kx-btn kx-btn-primary" onClick={() => send()} disabled={!input.trim() && attachments.length === 0}>
              {sending ? 'Queue' : 'Send'}
            </button>
            {sending && (
              <button className="kx-btn kx-btn-error" onClick={stop} title="Stop agent">■ Stop</button>
            )}
            </div>
            <div className="flex items-center gap-2 mt-2">
              {baseModels.length > 0 ? (
                <ModelSelect models={baseModels} value={selectedBase || 'cecep'} onChange={setModelChoice} />
              ) : (
                <span className="rounded-full bg-base-300 px-2.5 py-1 text-[11px] font-medium opacity-80">{convModel || 'cecep'}</span>
              )}
              {baseModels.length > 0 && (
                <label className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer select-none border
                  ${thinkOn ? 'border-secondary/60 bg-secondary/15 text-secondary' : 'border-base-300 bg-base-200 text-white/50'}`}
                  title="Think mode - enables the model's extended reasoning variant">
                  <input type="checkbox" className="hidden" checked={thinkOn} onChange={e => setThinkOn(e.target.checked)} />
                  think
                </label>
              )}
              {lastContext && (
                <span
                  className="hidden md:inline-flex items-center gap-1 rounded-full bg-base-300 px-2.5 py-1 text-[10px] font-mono opacity-70 select-none"
                  title={`Konteks dikirim ke model · budget ${Math.round((lastContext.budget || 0) / 1024)}KB${lastContext.iteration && lastContext.iteration > 1 ? ` · iterasi ${lastContext.iteration}` : ''}`}>
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="opacity-70">
                    <ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" /><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" />
                  </svg>
                  ~{Math.round((lastContext.chars || 0) / 1024)}KB
                  {lastCtxUsage.prompt_tokens ? ` · ${Number(lastCtxUsage.prompt_tokens).toLocaleString('id-ID')} tok` : ''}
                  {lastCtxCached ? <span className="text-success"> · cache {Number(lastCtxCached).toLocaleString('id-ID')}</span> : ''}
                </span>
              )}
              <div className="flex-1" />
              <button className="kx-btn kx-btn-ghost kx-btn-sm !gap-1.5 max-w-56 truncate" onClick={() => setProjectOpen(true)}
                title={projectInfo.ssh ? `SSH workspace: ${projectInfo.cwd || projectInfo.ssh.host}` : `Project folder: ${projectInfo.cwd || 'sandbox workspace'}`}>
                {projectInfo.ssh ? (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-secondary">
                    <rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" /><path d="M6 6.5h.01M6 17.5h.01" />
                  </svg>
                ) : (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-secondary">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  </svg>
                )}
                <span className="truncate">
                  {projectInfo.ssh
                    ? (projectInfo.cwd || `${projectInfo.ssh.user ? `${projectInfo.ssh.user}@` : ''}${projectInfo.ssh.host}:${projectInfo.ssh.remotePath || '~'}`)
                    : (projectInfo.path ? projectInfo.path.split('/').filter(Boolean).pop() : 'sandbox')}
                </span>
              </button>
            </div>
          </div>
        </div>
      </main>
      <DebugPanel
        open={debugOpen}
        entries={debugLog}
        onClose={() => setDebugOpen(false)}
        onClear={() => setDebugLog([])} />
      <TerminalPanel key={termNonce} open={termOpen} onClose={() => setTermOpen(false)} command={termCommand} onCommandSent={() => setTermCommand('')} />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <ProvidersModal open={providersOpen} onClose={() => setProvidersOpen(false)} onChanged={() => api.listModels().then(r => setModels(r.models)).catch(() => {})} />
      <ProjectModal open={projectOpen} onClose={() => setProjectOpen(false)} />
      <SshModal open={sshOpen} onClose={() => setSshOpen(false)} />
      <IntegrationsModal open={integrationsOpen} onClose={() => setIntegrationsOpen(false)} disabledTools={disabledTools} onToggleTool={async name => {
        const next = disabledTools.includes(name) ? disabledTools.filter(t => t !== name) : [...disabledTools, name]
        setDisabledTools(next)
        try { await api.saveSettings({ disabledTools: next }) } catch { setDisabledTools(disabledTools) }
      }} />
      <EnvModal open={envOpen} onClose={() => setEnvOpen(false)} />
      <SkillsModal open={skillsOpen} onClose={() => setSkillsOpen(false)} onInstallCommand={runTermCommand} />
      <GuideModal open={guideOpen} onClose={() => setGuideOpen(false)} />
      <GuildModal open={guildOpen} onClose={() => setGuildOpen(false)} />
      <ProfileModal open={profileOpen} onClose={() => setProfileOpen(false)} />
      <TasksModal open={tasksOpen} onClose={() => setTasksOpen(false)} onOpenConversation={async id => {
        await refreshConversations()
        loadConversation(id)
      }} />
      <AgentsModal open={agentsOpen} onClose={() => setAgentsOpen(false)} onOpenConversation={async id => {
        await refreshConversations()
        loadConversation(id)
      }} />
    </div>
    </DeskShell>
  )
}
