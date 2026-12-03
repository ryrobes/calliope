/**
 * Pure DataRabbit collaboration contract: specialist cards, agent-turn
 * labels, mention parsing, cost readout, and exactly-once ambient apply.
 *
 * No imports and no browser globals. The dock and the node test share this.
 */

export interface CollabAgent {
  key: string
  name: string
}

export interface SpecialistCard {
  threadId: string
  runId: string
  round: number
  status: "running" | "complete" | "failed" | "cancelled" | "queued"
  specialist: CollabAgent & { profile?: string }
  progress: string
  tools: Array<{ callId: string; name: string; status: "running" | "complete" | "failed" }>
  plan: unknown
  reply: string
}

export interface AmbientDesktopBatch {
  turnId: string
  callId: string
  commands: Array<Record<string, unknown>>
  agent: CollabAgent | null
  sequence: number
}

export interface LedgerEvent {
  sequence?: number
  event_type?: string
  payload?: Record<string, unknown>
}

const DESKTOP_OP_SET = new Set([
  "create_block", "update_block", "close_block", "focus_block", "emit_param", "capture",
  "upsert_plate", "patch_plate", "open_plate", "upsert_layout", "patch_layout", "open_layout",
  "register_kit", "open_panel", "publish_deck",
])

export function emptySpecialistCards(): SpecialistCard[] {
  return []
}

function specialistOf(value: unknown): CollabAgent & { profile?: string } {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {}
  const key = typeof record.key === "string" ? record.key : ""
  const name = typeof record.name === "string" && record.name ? record.name : key || "Specialist"
  const profile = typeof record.profile === "string" ? record.profile : undefined
  return { key, name, profile }
}

function statusOf(value: unknown, type: string): SpecialistCard["status"] {
  if (value === "complete" || value === "failed" || value === "cancelled" || value === "queued" || value === "running") {
    return value
  }
  if (type === "completed") return "complete"
  if (type === "failed") return "failed"
  return "running"
}

/** Fold one `calliope.specialist` frame onto the cards for this parent turn. */
export function reduceSpecialistFrame(
  cards: SpecialistCard[],
  data: Record<string, unknown>,
): SpecialistCard[] {
  const threadId = typeof data.thread_id === "string" ? data.thread_id : ""
  const runId = typeof data.run_id === "string" ? data.run_id : ""
  if (!threadId && !runId) return cards
  const type = typeof data.type === "string" ? data.type : "progress"
  const index = cards.findIndex((card) => card.runId === runId && card.threadId === threadId)
  const current: SpecialistCard = index >= 0
    ? cards[index]
    : {
        threadId,
        runId,
        round: typeof data.round === "number" ? data.round : 1,
        status: "running",
        specialist: specialistOf(data.specialist),
        progress: "",
        tools: [],
        plan: null,
        reply: "",
      }
  const next: SpecialistCard = {
    ...current,
    round: typeof data.round === "number" ? data.round : current.round,
    specialist: data.specialist ? specialistOf(data.specialist) : current.specialist,
    status: statusOf(data.status, type),
  }
  if (type === "progress" && typeof data.text === "string") next.progress = data.text
  if (type === "assistant" && typeof data.text === "string") {
    next.reply = data.text
    next.status = "complete"
  }
  if (type === "plan") next.plan = data.plan ?? null
  if (type === "tool.started" || type === "tool.completed" || type === "tool.failed") {
    const callId = typeof data.call_id === "string" && data.call_id ? data.call_id : `tool-${next.tools.length}`
    const name = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "tool"
    const status = type === "tool.started" ? "running" : type === "tool.failed" ? "failed" : "complete"
    const tools = next.tools.slice()
    const toolIndex = tools.findIndex((tool) => tool.callId === callId)
    const row = { callId, name, status } as const
    if (toolIndex < 0) tools.push(row)
    else tools[toolIndex] = row
    next.tools = tools
  }
  const copy = cards.slice()
  if (index < 0) copy.push(next)
  else copy[index] = next
  return copy
}

export function agentFromEvent(data: Record<string, unknown>): CollabAgent | null {
  const agent = data.agent
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return null
  const record = agent as Record<string, unknown>
  const key = typeof record.key === "string" ? record.key.trim() : ""
  if (!key) return null
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : key
  return { key, name }
}

export interface AgentTurnLabel {
  label: string
  kind: "reply" | "question" | "failed" | "note"
}

const AGENT_HEADER = /^\[AGENT MESSAGE —\s*(\w+)\s+from\s+([^\]·]+)/

/** How an agent_message turn should read. A normal chat turn has no label. */
export function agentTurnLabel(turn: {
  turn_kind?: string
  user_message?: string
  author_display_name?: string
  author?: { display_name?: string }
}): AgentTurnLabel | null {
  if (turn.turn_kind !== "agent_message") return null
  const text = typeof turn.user_message === "string" ? turn.user_message : ""
  const match = AGENT_HEADER.exec(text)
  const kindRaw = match?.[1]?.toLowerCase() || "note"
  const kind: AgentTurnLabel["kind"] = kindRaw === "question" || kindRaw === "failed" || kindRaw === "reply"
    ? kindRaw
    : "note"
  const from = (match?.[2] || turn.author_display_name || turn.author?.display_name || "Agent").trim()
  if (kind === "question") return { label: `${from} asks Callie`, kind }
  if (kind === "failed") return { label: `${from} failed`, kind }
  if (kind === "reply") return { label: `${from} replied`, kind }
  return { label: from, kind }
}

export function mentionQuery(draft: string): string | null {
  const match = /(?:^|\s)@([a-z0-9-]{0,40})$/i.exec(draft)
  return match ? match[1].toLowerCase() : null
}

export function agentMentionsForDraft(
  draft: string,
  agents: Array<{ key: string; name: string; primary?: boolean }>,
): string[] {
  const keys = new Set<string>()
  if (/@all\b/i.test(draft)) {
    for (const agent of agents) {
      if (!agent.primary && agent.key && agent.key !== "calliope") keys.add(agent.key)
    }
    return [...keys].slice(0, 16)
  }
  const pattern = /@([a-z0-9-]+)/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(draft))) {
    const token = match[1].toLowerCase()
    const agent = agents.find((item) => item.key === token || item.name.toLowerCase().replace(/\s+/g, "-") === token)
    if (agent && !agent.primary && agent.key !== "calliope") keys.add(agent.key)
    if (keys.size >= 4) break
  }
  return [...keys]
}

export function specialistMentionHint(agentKey: string | null | undefined): string | null {
  if (!agentKey || agentKey === "calliope") return null
  return "Ask Callie to bring in another specialist. This chat cannot delegate."
}

export function formatCollaborationCost(cost: {
  tokens?: number
  usd?: number | null
  agents?: number
  estimate?: boolean
  cost_source?: string
} | null | undefined): string | null {
  if (!cost || !cost.tokens) return null
  const tokens = cost.tokens >= 1000 ? `${(cost.tokens / 1000).toFixed(1)}k` : String(cost.tokens)
  const agents = cost.agents || 1
  const who = `${agents} agent${agents === 1 ? "" : "s"}`
  if (typeof cost.usd !== "number") {
    return `this request: ${tokens} tokens across ${who} (price unavailable)`
  }
  const usd = cost.usd >= 0.01 ? cost.usd.toFixed(2) : cost.usd.toFixed(4)
  if (cost.estimate || cost.cost_source === "estimate" || cost.cost_source === "model_rate" || cost.cost_source === "openrouter_catalog") {
    return `this request: ${tokens} tokens / ~$${usd} across ${who} (catalog estimate)`
  }
  return `this request: ${tokens} tokens / $${usd} across ${who}`
}

export function liveSpecialistRuns(threads: Array<{
  thread_id?: string
  last_run_id?: string
  last_run_status?: string
}> | null | undefined): Array<{ threadId: string; runId: string }> {
  const out: Array<{ threadId: string; runId: string }> = []
  for (const thread of threads || []) {
    const status = thread.last_run_status
    if (status !== "running" && status !== "queued") continue
    if (!thread.last_run_id || !thread.thread_id) continue
    out.push({ threadId: thread.thread_id, runId: thread.last_run_id })
  }
  return out
}

function commandsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const commands = payload.commands
  if (!Array.isArray(commands)) return []
  return commands.filter((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    const op = (item as { op?: unknown }).op
    return typeof op === "string" && DESKTOP_OP_SET.has(op)
  }).slice(0, 12) as Array<Record<string, unknown>>
}

/**
 * Canvas batches from a turn the pane did not stream.
 *
 * `afterSequence === null` is the first sight of this turn: record the high
 * water mark and apply nothing, so opening an old chat does not replay it.
 * A later sequence applies once, unless `claimHas` already owns the call.
 */
export function selectAmbientCommands(
  events: LedgerEvent[],
  options: {
    turnId: string
    afterSequence: number | null
    claimHas?: (callId: string) => boolean
  },
): { batches: AmbientDesktopBatch[]; nextSequence: number } {
  let nextSequence = options.afterSequence ?? 0
  const batches: AmbientDesktopBatch[] = []
  const ordered = events.slice().sort((a, b) => (a.sequence || 0) - (b.sequence || 0))
  for (const event of ordered) {
    const sequence = typeof event.sequence === "number" ? event.sequence : 0
    if (sequence > nextSequence) nextSequence = sequence
    if (options.afterSequence === null) continue
    if (sequence <= options.afterSequence) continue
    if (event.event_type !== "calliope.desktop_commands") continue
    const payload = event.payload && typeof event.payload === "object" ? event.payload : {}
    const commands = commandsOf(payload)
    if (!commands.length) continue
    const callId = typeof payload.call_id === "string" ? payload.call_id : ""
    if (!callId || options.claimHas?.(callId)) continue
    batches.push({
      turnId: options.turnId,
      callId,
      commands,
      agent: agentFromEvent(payload),
      sequence,
    })
  }
  return { batches, nextSequence }
}

export function blockAttribution(
  agent: CollabAgent | null | undefined,
  callId: string,
  at: string,
): { agent: CollabAgent; callId: string; at: string } | undefined {
  if (!agent?.key) return undefined
  return { agent: { key: agent.key, name: agent.name || agent.key }, callId, at }
}
