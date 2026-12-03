"use client"

/**
 * DataRabbit's door to Callie: the Calliope session API on the same origin.
 *
 * Caddy on the DataRabbit door already proxies `/api/calliope/*` with the
 * warehouse session cookie. This client does not call Hermes and does not add
 * a route. The dock picker passes `agentKey`; each open chat passes `slot`
 * so that window keeps its own session id. Sessions are ordinary Calliope
 * sessions (title-tagged, `origin_client=datarabbit`), so Calliope's own UI
 * and its sharing model can see them without a second store.
 */

import type { AssistantCommand } from "./assistant"
import { agentTurnLabel } from "./calliope-collab"
import {
  emptyTurnStreamState,
  parseSseBuffer,
  reduceTurnEvent,
  type CalliopeToolRow,
  type TurnStreamState,
} from "./calliope-turn"

const API = "/api/calliope/sessions"
const MODE_KEY = "rvbbit-lens.assistant.mode.v1"

export type AssistantChatMode = "callie" | "classic"

export function loadAssistantChatMode(): AssistantChatMode {
  if (typeof window === "undefined") return "callie"
  return window.localStorage.getItem(MODE_KEY) === "classic" ? "classic" : "callie"
}

export function saveAssistantChatMode(mode: AssistantChatMode): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(MODE_KEY, mode)
}
const SLOT_KEY = "rvbbit-lens.assistant.calliope-slot.v1"
const APPLIED_KEY = "rvbbit-lens.assistant.calliope-applied.v1"
const AMBIENT_KEY = "rvbbit-lens.assistant.calliope-ambient.v1"
const TRANSCRIPT_KEY = "rvbbit-lens.assistant.calliope-transcript.v1"
const TRANSCRIPT_STAMP_KEY = "rvbbit-lens.assistant.calliope-transcript-stamp.v1"

export interface SpecialistThreadSummary {
  thread_id: string
  status?: string
  objective?: string
  round_count?: number
  last_run_id?: string
  last_run_status?: string
  updated_at?: string
  specialist?: { key?: string; name?: string; profile?: string }
}

export interface CollaborationCost {
  tokens?: number
  input_tokens?: number
  output_tokens?: number
  agents?: number
  usd?: number | null
  cost_source?: string
  estimate?: boolean
  root_turn_id?: string | null
}

export interface CalliopeSessionSummary {
  id: string
  title: string
  origin_client?: string
  specialist_key?: string | null
  updated_at?: string
  active_turn_id?: string | null
  active_turn_client_id?: string | null
  specialist_threads?: SpecialistThreadSummary[]
  collaboration?: CollaborationCost
}

export interface CalliopeAgent {
  key: string
  name: string
  role_label?: string
  description?: string
  primary?: boolean
  profile?: string | null
  capabilities?: string[]
}

export const CALLIE_AGENT: CalliopeAgent = {
  key: "calliope",
  name: "Callie",
  role_label: "Warehouse muse",
  primary: true,
  profile: null,
}

const AGENTS = "/api/calliope/agents"

export async function listCalliopeAgents(): Promise<CalliopeAgent[]> {
  const response = await fetch(AGENTS, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  })
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { agents?: CalliopeAgent[] }
  const agents = Array.isArray(body.agents) ? body.agents.filter((agent) => agent && typeof agent.key === "string" && agent.key) : []
  if (!agents.some((agent) => agent.key === "calliope")) agents.unshift(CALLIE_AGENT)
  return agents
}

export interface CalliopeTurnRecord {
  id?: string
  user_message?: string
  assistant_message?: string | null
  status?: string
  error?: string | null
  turn_kind?: string
  author_display_name?: string
  author?: { display_name?: string }
  response_receipt?: {
    desktop_commands?: Array<{ call_id?: string; commands?: AssistantCommand[]; agent?: { key?: string; name?: string } | null }>
  }
}

export interface CallieTranscriptMessage {
  id: string
  role: "user" | "assistant"
  text: string
  at: number
  commands?: AssistantCommand[]
  tools?: CalliopeToolRow[]
  error?: boolean
  agentLabel?: string
  agentKind?: "reply" | "question" | "failed" | "note"
}

export class CalliopeSessionError extends Error {
  status: number
  code: string | null
  constructor(message: string, status: number, code: string | null = null) {
    super(message)
    this.name = "CalliopeSessionError"
    this.status = status
    this.code = code
  }
}

async function readError(response: Response): Promise<CalliopeSessionError> {
  let message = `Calliope request failed (${response.status})`
  let code: string | null = null
  try {
    const body = await response.json() as { error?: { message?: string; code?: string } }
    if (body.error?.message) message = body.error.message
    if (body.error?.code) code = body.error.code
  } catch {
    // The status line is the message.
  }
  return new CalliopeSessionError(message, response.status, code)
}

export async function createCalliopeSession(options: {
  title?: string
  agentKey?: string
  originClient?: "datarabbit" | "calliope"
} = {}): Promise<CalliopeSessionSummary> {
  const response = await fetch(API, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      title: options.title ?? "desktop",
      agent_key: options.agentKey ?? "calliope",
      origin_client: options.originClient ?? "datarabbit",
    }),
  })
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { session?: CalliopeSessionSummary }
  if (!body.session?.id) throw new CalliopeSessionError("Calliope did not return a session", 502)
  return body.session
}

export async function listCalliopeSessions(originClient = "datarabbit"): Promise<CalliopeSessionSummary[]> {
  const query = originClient ? `?origin_client=${encodeURIComponent(originClient)}` : ""
  const response = await fetch(`${API}${query}`, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  })
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { sessions?: CalliopeSessionSummary[] }
  return Array.isArray(body.sessions) ? body.sessions : []
}

export async function getCalliopeSession(sessionId: string): Promise<{
  session: CalliopeSessionSummary
  turns: CalliopeTurnRecord[]
}> {
  const response = await fetch(`${API}/${encodeURIComponent(sessionId)}`, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  })
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { session?: CalliopeSessionSummary; turns?: CalliopeTurnRecord[] }
  if (!body.session?.id) throw new CalliopeSessionError("Calliope did not return a session", 502)
  return { session: body.session, turns: Array.isArray(body.turns) ? body.turns : [] }
}

export async function stopCalliopeTurn(sessionId: string, ids: {
  turnId?: string | null
  clientTurnId?: string | null
}): Promise<void> {
  const response = await fetch(`${API}/${encodeURIComponent(sessionId)}/turn/stop`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      turn_id: ids.turnId ?? undefined,
      client_turn_id: ids.clientTurnId ?? undefined,
    }),
  })
  if (!response.ok && response.status !== 404) throw await readError(response)
}

export interface StreamTurnOptions {
  sessionId: string
  message?: string
  clientTurnId: string
  clientContext?: Record<string, unknown> | null
  attachments?: Array<{ name?: string; data_url: string }>
  agentMentions?: string[]
  reattach?: boolean
  signal?: AbortSignal
  onUpdate?: (state: TurnStreamState) => void
}

/**
 * POST one turn and follow SSE, reattaching with the same client_turn_id when
 * the stream drops before `calliope.turn.completed`. A 202 means the turn is
 * queued behind another; we wait and reattach rather than opening a second run.
 */
export async function streamCalliopeTurn(options: StreamTurnOptions): Promise<TurnStreamState> {
  let state = emptyTurnStreamState(options.clientTurnId)
  let reattach = options.reattach ?? false
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (options.signal?.aborted) throw new DOMException("The turn was stopped", "AbortError")
    const response = await fetch(`${API}/${encodeURIComponent(options.sessionId)}/turn`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      signal: options.signal,
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(reattach
        ? { client_turn_id: options.clientTurnId, reattach: true }
        : {
            message: options.message ?? "",
            client_turn_id: options.clientTurnId,
            turn_kind: "chat",
            addressed_to: "callie",
            ...(options.clientContext ? { client_context: options.clientContext } : {}),
            ...(options.attachments?.length ? { attachments: options.attachments } : {}),
            ...(options.agentMentions?.length ? { agent_mentions: options.agentMentions } : {}),
          }),
    })
    if (response.status === 202) {
      reattach = true
      await delay(800 + attempt * 400, options.signal)
      continue
    }
    if (!response.ok) throw await readError(response)
    const type = response.headers.get("content-type") || ""
    if (type.includes("application/json")) {
      const body = await response.json() as { queued?: boolean; error?: { message?: string } }
      if (body.queued) {
        reattach = true
        await delay(800, options.signal)
        continue
      }
      throw new CalliopeSessionError(body.error?.message || "Calliope did not start a stream", response.status)
    }
    state = await readEventStream(response, state, options.onUpdate, options.signal)
    if (state.done || state.error) return state
    reattach = true
  }
  if (!state.done && !state.error) {
    state = {
      ...state,
      done: true,
      error: "The turn stream ended before Calliope finished. Reopen the chat to catch up.",
    }
  }
  return state
}

async function readEventStream(
  response: Response,
  initial: TurnStreamState,
  onUpdate: StreamTurnOptions["onUpdate"],
  signal: AbortSignal | undefined,
): Promise<TurnStreamState> {
  const reader = response.body?.getReader()
  if (!reader) throw new CalliopeSessionError("Calliope returned an empty stream", 502)
  const decoder = new TextDecoder()
  let buffer = ""
  let state = initial
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("The turn was stopped", "AbortError")
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      const parsed = parseSseBuffer(buffer)
      buffer = parsed.rest
      for (const frame of parsed.frames) {
        state = reduceTurnEvent(state, frame)
        onUpdate?.(state)
        if (state.error) return state
      }
    }
  } finally {
    reader.releaseLock()
  }
  return state
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(new DOMException("The turn was stopped", "AbortError"))
    }, { once: true })
  })
}

interface SlotRecord {
  [slot: string]: string
}

export function loadCallieSessionId(slot = "primary"): string | null {
  if (typeof window === "undefined") return null
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SLOT_KEY) || "{}") as SlotRecord
    return typeof parsed[slot] === "string" ? parsed[slot] : null
  } catch {
    return null
  }
}

export function saveCallieSessionId(sessionId: string | null, slot = "primary"): void {
  if (typeof window === "undefined") return
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SLOT_KEY) || "{}") as SlotRecord
    if (sessionId) parsed[slot] = sessionId
    else delete parsed[slot]
    window.localStorage.setItem(SLOT_KEY, JSON.stringify(parsed))
  } catch {
    // best-effort
  }
}

export function loadAppliedDesktopCalls(): string[] {
  if (typeof window === "undefined") return []
  try {
    const parsed = JSON.parse(window.localStorage.getItem(APPLIED_KEY) || "[]") as unknown
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string").slice(-200) : []
  } catch {
    return []
  }
}

export function rememberAppliedDesktopCall(callId: string): void {
  if (!callId || typeof window === "undefined") return
  const ids = loadAppliedDesktopCalls().filter((id) => id !== callId)
  ids.push(callId)
  try {
    window.localStorage.setItem(APPLIED_KEY, JSON.stringify(ids.slice(-200)))
  } catch {
    // best-effort
  }
}

export function loadCallieTranscript(sessionId: string): CallieTranscriptMessage[] {
  if (typeof window === "undefined" || !sessionId) return []
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TRANSCRIPT_KEY) || "{}") as Record<string, CallieTranscriptMessage[]>
    const messages = parsed[sessionId]
    return Array.isArray(messages) ? messages : []
  } catch {
    return []
  }
}

export function loadCallieTranscriptStamp(sessionId: string): string | null {
  if (typeof window === "undefined" || !sessionId) return null
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TRANSCRIPT_STAMP_KEY) || "{}") as Record<string, unknown>
    const stamp = parsed[sessionId]
    return typeof stamp === "string" && stamp ? stamp : null
  } catch {
    return null
  }
}

export function saveCallieTranscriptStamp(sessionId: string, updatedAt: string | null | undefined): void {
  if (typeof window === "undefined" || !sessionId || !updatedAt) return
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TRANSCRIPT_STAMP_KEY) || "{}") as Record<string, string>
    parsed[sessionId] = updatedAt
    window.localStorage.setItem(TRANSCRIPT_STAMP_KEY, JSON.stringify(parsed))
  } catch {
    // best-effort
  }
}

export function saveCallieTranscript(sessionId: string, messages: CallieTranscriptMessage[]): void {
  if (typeof window === "undefined" || !sessionId) return
  try {
    const parsed = JSON.parse(window.localStorage.getItem(TRANSCRIPT_KEY) || "{}") as Record<string, CallieTranscriptMessage[]>
    parsed[sessionId] = messages.slice(-80)
    window.localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(parsed))
  } catch {
    // A large HTML command can blow the quota. Keep the tail of the text.
    try {
      const slim = messages.slice(-40).map((message) => ({
        ...message,
        commands: undefined,
      }))
      const parsed = JSON.parse(window.localStorage.getItem(TRANSCRIPT_KEY) || "{}") as Record<string, CallieTranscriptMessage[]>
      parsed[sessionId] = slim
      window.localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(parsed))
    } catch {
      // best-effort
    }
  }
}

/** History chips from a stored session. These are not re-applied. */
export function messagesFromTurns(turns: CalliopeTurnRecord[]): CallieTranscriptMessage[] {
  const messages: CallieTranscriptMessage[] = []
  turns.forEach((turn, index) => {
    const at = index
    const agent = agentTurnLabel(turn)
    if (typeof turn.user_message === "string" && turn.user_message.trim()) {
      messages.push({
        id: `${turn.id || index}:user`,
        role: "user",
        text: turn.user_message,
        at,
        ...(agent ? { agentLabel: agent.label, agentKind: agent.kind } : {}),
      })
    }
    const reply = typeof turn.assistant_message === "string" ? turn.assistant_message : ""
    const commands = (turn.response_receipt?.desktop_commands || [])
      .flatMap((batch) => (Array.isArray(batch.commands) ? batch.commands : []))
    if (reply || commands.length || turn.error) {
      messages.push({
        id: `${turn.id || index}:assistant`,
        role: "assistant",
        text: reply || (turn.error ? String(turn.error) : ""),
        at: at + 0.5,
        commands: commands.length ? commands : undefined,
        error: Boolean(turn.error) || turn.status === "failed",
      })
    }
  })
  return messages
}

export async function getCalliopeTurnEvents(sessionId: string, turnId: string): Promise<Array<{
  sequence: number
  event_type: string
  payload: Record<string, unknown>
}>> {
  const response = await fetch(
    `${API}/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/events`,
    { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  )
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { events?: Array<{ sequence?: number; event_type?: string; payload?: Record<string, unknown> }> }
  return (body.events || []).map((event) => ({
    sequence: typeof event.sequence === "number" ? event.sequence : 0,
    event_type: typeof event.event_type === "string" ? event.event_type : "",
    payload: event.payload && typeof event.payload === "object" ? event.payload : {},
  }))
}

export async function putDesktopContext(sessionId: string, context: Record<string, unknown>, rev?: number): Promise<void> {
  const response = await fetch(`${API}/${encodeURIComponent(sessionId)}/desktop-context`, {
    method: "PUT",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(typeof rev === "number" ? { "If-Match": String(rev) } : {}),
    },
    body: JSON.stringify({ context }),
  })
  if (!response.ok && response.status !== 409) throw await readError(response)
}

export async function postDesktopApplyReport(
  sessionId: string,
  callId: string,
  report: Array<{ op: string; status: string; target?: string; detail?: string }>,
): Promise<void> {
  const response = await fetch(`${API}/${encodeURIComponent(sessionId)}/desktop-apply-report`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ call_id: callId, report }),
  })
  if (!response.ok) throw await readError(response)
}

export async function stopCalliopeSpecialistRun(sessionId: string, runId: string): Promise<void> {
  const response = await fetch(
    `${API}/${encodeURIComponent(sessionId)}/specialist-runs/${encodeURIComponent(runId)}/stop`,
    { method: "POST", credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } },
  )
  if (!response.ok && response.status !== 404) throw await readError(response)
}

export async function getSpecialistThread(threadId: string): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/calliope/specialist-threads/${encodeURIComponent(threadId)}`, {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  })
  if (!response.ok) throw await readError(response)
  const body = await response.json() as { thread?: Record<string, unknown> }
  return body.thread || {}
}

export function loadAmbientWatermarks(sessionId: string): Record<string, number> {
  if (typeof window === "undefined" || !sessionId) return {}
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AMBIENT_KEY) || "{}") as Record<string, Record<string, number>>
    const marks = parsed[sessionId]
    if (!marks || typeof marks !== "object") return {}
    const out: Record<string, number> = {}
    for (const [turnId, sequence] of Object.entries(marks)) {
      if (typeof sequence === "number") out[turnId] = sequence
    }
    return out
  } catch {
    return {}
  }
}

export function saveAmbientWatermark(sessionId: string, turnId: string, sequence: number): void {
  if (typeof window === "undefined" || !sessionId || !turnId) return
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AMBIENT_KEY) || "{}") as Record<string, Record<string, number>>
    const marks = parsed[sessionId] && typeof parsed[sessionId] === "object" ? parsed[sessionId] : {}
    marks[turnId] = sequence
    parsed[sessionId] = marks
    window.localStorage.setItem(AMBIENT_KEY, JSON.stringify(parsed))
  } catch {
    // best-effort
  }
}

export function sessionHasAmbientWatermark(sessionId: string): boolean {
  if (typeof window === "undefined") return false
  try {
    const parsed = JSON.parse(window.localStorage.getItem(AMBIENT_KEY) || "{}") as Record<string, unknown>
    return Object.prototype.hasOwnProperty.call(parsed, sessionId)
  } catch {
    return false
  }
}

export function rememberAmbientSession(sessionId: string): void {
  if (sessionHasAmbientWatermark(sessionId)) return
  saveAmbientWatermark(sessionId, "_primed", 0)
}
