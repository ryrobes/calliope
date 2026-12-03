/**
 * Which DataRabbit chats are on the dock, and which desktop call already ran.
 *
 * One window per Calliope session. The list is what a refresh restores.
 * Command apply is claimed by call id across every window, including a
 * reattach that replays a call the previous page already performed.
 * No React and no browser globals: the dock and the node test share this.
 */

export const CLASSIC_WINDOW_ID = "classic"
export const MAX_DOCK_WINDOWS = 6
export const DOCK_WINDOWS_KEY = "rvbbit-lens.assistant.windows.v1"

export interface DockRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DockWindowRecord {
  id: string
  kind: "callie" | "classic" | "thread"
  agentKey: string
  title: string
  rect: DockRect | null
  /** Parent Callie session for a read-only specialist thread pane. */
  parentSessionId?: string
}

export interface DockWindowsState {
  windows: DockWindowRecord[]
  focusedId: string | null
  unread: string[]
  /** Last session fingerprint seen. A later change on a background window is unread. */
  fingerprints: Record<string, string>
}

export interface SessionFingerprintSource {
  id: string
  updated_at?: string | null
  active_turn_id?: string | null
  specialist_key?: string | null
  title?: string | null
  specialist_threads?: Array<{ thread_id?: string; last_run_status?: string; updated_at?: string }>
}

export function emptyDockWindows(): DockWindowsState {
  return { windows: [], focusedId: null, unread: [], fingerprints: {} }
}

function cleanFingerprints(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const id = cleanId(key)
    if (!id || typeof item !== "string") continue
    out[id] = item.slice(0, 200)
    if (Object.keys(out).length >= 40) break
  }
  return out
}

export function loadDockWindows(): DockWindowsState {
  if (typeof window === "undefined") return emptyDockWindows()
  try {
    return normalizeDockWindows(JSON.parse(window.localStorage.getItem(DOCK_WINDOWS_KEY) || "null"))
  } catch {
    return emptyDockWindows()
  }
}

export function saveDockWindows(state: DockWindowsState): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(DOCK_WINDOWS_KEY, JSON.stringify(normalizeDockWindows(state)))
  } catch {
    // best-effort
  }
}

function cleanId(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 80) : ""
}

function cleanTitle(value: unknown, fallback: string): string {
  const title = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 120) : ""
  return title || fallback
}

function cleanRect(value: unknown): DockRect | null {
  if (!value || typeof value !== "object") return null
  const rect = value as Record<string, unknown>
  const x = Number(rect.x)
  const y = Number(rect.y)
  const width = Number(rect.width)
  const height = Number(rect.height)
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(320, Math.round(width)),
    height: Math.max(280, Math.round(height)),
  }
}

export function normalizeDockWindows(value: unknown): DockWindowsState {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {}
  const windows: DockWindowRecord[] = []
  const seen = new Set<string>()
  const listed = Array.isArray(raw.windows) ? raw.windows : []
  for (const item of listed) {
    if (windows.length >= MAX_DOCK_WINDOWS) break
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const kind = record.kind === "classic" ? "classic" : record.kind === "thread" ? "thread" : "callie"
    const id = kind === "classic" ? CLASSIC_WINDOW_ID : cleanId(record.id)
    if (!id || seen.has(id) || (kind === "classic" && seen.has(CLASSIC_WINDOW_ID))) continue
    seen.add(id)
    const agentKey = kind === "classic"
      ? "classic"
      : cleanId(record.agentKey).toLowerCase() || "calliope"
    const parentSessionId = kind === "thread" ? cleanId(record.parentSessionId) : ""
    windows.push({
      id,
      kind,
      agentKey,
      title: cleanTitle(record.title, kind === "classic" ? "Desktop (classic)" : kind === "thread" ? "Thread" : "Callie"),
      rect: cleanRect(record.rect),
      ...(parentSessionId ? { parentSessionId } : {}),
    })
  }
  const openIds = new Set(windows.map((window) => window.id))
  const requested = cleanId(raw.focusedId)
  const unread = Array.isArray(raw.unread)
    ? raw.unread.map(cleanId).filter((id, index, all) => id && openIds.has(id) && all.indexOf(id) === index)
    : []
  const focusedId = requested && openIds.has(requested) ? requested : windows[0]?.id ?? null
  return {
    windows,
    focusedId,
    unread: unread.filter((id) => id !== focusedId),
    fingerprints: cleanFingerprints(raw.fingerprints),
  }
}

export function openDockWindow(state: DockWindowsState, window: DockWindowRecord): DockWindowsState {
  const next = normalizeDockWindows(state)
  const id = window.kind === "classic" ? CLASSIC_WINDOW_ID : cleanId(window.id)
  if (!id) return next
  const existing = next.windows.find((item) => item.id === id)
  if (existing) {
    return focusDockWindow({
      ...next,
      windows: next.windows.map((item) => item.id === id ? {
        ...item,
        title: cleanTitle(window.title, item.title),
        agentKey: window.kind === "classic" ? "classic" : cleanId(window.agentKey).toLowerCase() || item.agentKey,
        rect: window.rect ?? item.rect,
      } : item),
    }, id)
  }
  if (next.windows.length >= MAX_DOCK_WINDOWS) return next
  return focusDockWindow(normalizeDockWindows({
    ...next,
    windows: [...next.windows, { ...window, id }],
    focusedId: id,
  }), id)
}

export function closeDockWindow(state: DockWindowsState, id: string): DockWindowsState {
  const next = normalizeDockWindows(state)
  const windows = next.windows.filter((window) => window.id !== id)
  const focusedId = next.focusedId === id ? windows[windows.length - 1]?.id ?? null : next.focusedId
  return normalizeDockWindows({ ...next, windows, focusedId, unread: next.unread.filter((item) => item !== id) })
}

export function focusDockWindow(state: DockWindowsState, id: string): DockWindowsState {
  const next = normalizeDockWindows(state)
  if (!next.windows.some((window) => window.id === id)) return next
  return {
    ...next,
    focusedId: id,
    unread: next.unread.filter((item) => item !== id),
  }
}

export function placeDockWindow(state: DockWindowsState, id: string, rect: DockRect): DockWindowsState {
  const next = normalizeDockWindows(state)
  return {
    ...next,
    windows: next.windows.map((window) => window.id === id ? { ...window, rect: cleanRect(rect) } : window),
  }
}

export function markDockActivity(state: DockWindowsState, sessionId: string): DockWindowsState {
  const id = cleanId(sessionId)
  if (!id || id === state.focusedId) return state
  if (!state.windows.some((window) => window.id === id)) return state
  if (state.unread.includes(id)) return state
  return { ...state, unread: [...state.unread, id] }
}

export function sessionFingerprint(session: SessionFingerprintSource): string {
  const threads = (session.specialist_threads || [])
    .map((thread) => `${thread.thread_id ?? ""}:${thread.last_run_status ?? ""}:${thread.updated_at ?? ""}`)
    .join(",")
  return `${session.updated_at ?? ""}|${session.active_turn_id ?? ""}|${threads}`
}

/**
 * First sight of a session is a baseline, not unread. A later fingerprint
 * change on a background window is activity (a reply landed, or the turn moved).
 * The result is a pure function of `state` so a repeated update does not drop a badge.
 */
export function unreadAfterRefresh(
  state: DockWindowsState,
  sessions: SessionFingerprintSource[],
): DockWindowsState {
  const previous = state.fingerprints
  const open = new Set(state.windows.map((window) => window.id))
  const fingerprints: Record<string, string> = {}
  for (const id of open) {
    if (previous[id] !== undefined) fingerprints[id] = previous[id]
  }
  let next = state
  for (const session of sessions) {
    if (!open.has(session.id)) continue
    const fingerprint = sessionFingerprint(session)
    const prior = previous[session.id]
    fingerprints[session.id] = fingerprint
    if (prior !== undefined && prior !== fingerprint) next = markDockActivity(next, session.id)
  }
  return { ...next, fingerprints }
}

export function retitleDockWindows(
  state: DockWindowsState,
  sessions: SessionFingerprintSource[],
): DockWindowsState {
  const byId = new Map(sessions.map((session) => [session.id, session]))
  return {
    ...state,
    windows: state.windows.map((window) => {
      const session = byId.get(window.id)
      if (!session || window.kind !== "callie") return window
      const agentKey = cleanId(session.specialist_key).toLowerCase() || window.agentKey
      return {
        ...window,
        agentKey,
        title: cleanTitle(session.title, window.title),
      }
    }),
  }
}

export function withMigratedPrimary(
  state: DockWindowsState,
  primarySessionId: string | null,
  rect: DockRect | null,
): DockWindowsState {
  const next = normalizeDockWindows(state)
  if (next.windows.length || !primarySessionId) return next
  return openDockWindow(next, {
    id: primarySessionId,
    kind: "callie",
    agentKey: "calliope",
    title: "Callie",
    rect,
  })
}

export function cascadedRect(index: number, viewport: { width: number; height: number }): DockRect {
  const shift = (Math.max(0, index) % MAX_DOCK_WINDOWS) * 28
  const width = 440
  const height = Math.min(640, Math.max(360, viewport.height - 160))
  return {
    x: Math.max(16, viewport.width - width - 24 - shift),
    y: Math.max(48, 84 + shift),
    width,
    height,
  }
}

/** A scoped session-events frame that means a background window changed. */
export function sessionEventIsActivity(eventName: string): boolean {
  return eventName === "calliope.sessions.changed"
}

/** The turn still running after a refresh. Null means there is nothing to reattach. */
export function activeTurnToReattach(summary: {
  active_turn_id?: string | null
  active_turn_client_id?: string | null
} | null | undefined): string | null {
  const turnId = summary?.active_turn_id
  const clientId = summary?.active_turn_client_id
  if (typeof turnId === "string" && turnId && typeof clientId === "string" && clientId) return clientId
  return null
}

export interface ClaimStore {
  has(id: string): boolean
  add(id: string): void
  ids(): string[]
}

export function createClaimStore(seed: readonly string[] = []): ClaimStore {
  const ids = new Set(seed.filter((id) => typeof id === "string" && id))
  return {
    has: (id) => ids.has(id),
    add: (id) => {
      if (id) ids.add(id)
    },
    ids: () => [...ids],
  }
}

/**
 * True when this caller should apply the commands. A second window, or the
 * same window after a refresh, gets false for a call id already claimed.
 * An empty id is keyed by the command payload so two panes still apply it once.
 */
export function desktopCallKey(callId: string, commands: unknown): string {
  const id = callId.trim()
  if (id) return id.slice(0, 160)
  const text = JSON.stringify(commands ?? [])
  return `anon:${text.slice(0, 180)}:${text.length}`
}

export function claimDesktopCall(callId: string, store: ClaimStore): boolean {
  const id = callId.trim()
  if (!id || store.has(id)) return false
  store.add(id)
  return true
}

let tail: Promise<void> = Promise.resolve()

/** Canvas applies from several windows run one after another. */
export function enqueueApply<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job, job)
  tail = run.then(() => undefined, () => undefined)
  return run
}
