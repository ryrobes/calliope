/**
 * Pure Calliope turn-stream contract for the DataRabbit dock.
 *
 * The browser never talks to Hermes. It parses the session turn SSE that
 * Calliope already emits (the same names the notebook handles in calliope.js)
 * plus `calliope.desktop_commands`, which carries validated DataRabbit ops.
 *
 * No imports: the contract test loads this file under plain Node.
 */

export const CALLIOPE_TURN_EVENTS = [
  "assistant.delta",
  "assistant.completed",
  "tool.started",
  "tool.completed",
  "tool.failed",
  "tool.result_ready",
  "artifact.progress",
  "calliope.turn.started",
  "calliope.turn.completed",
  "calliope.surfaces",
  "calliope.plan",
  "calliope.specialist",
  "calliope.visual_check",
  "calliope.error",
  "calliope.draft",
  "calliope.progress",
  "calliope.desktop_commands",
  "error",
] as const

export type CalliopeTurnEventName = (typeof CALLIOPE_TURN_EVENTS)[number]

/** Same 15 ops as rvbbit.desktop_commands.v1 / datarabbit_desktop.DESKTOP_OPS. */
export const DESKTOP_OPS = [
  "create_block",
  "update_block",
  "close_block",
  "focus_block",
  "emit_param",
  "capture",
  "upsert_plate",
  "patch_plate",
  "open_plate",
  "upsert_layout",
  "patch_layout",
  "open_layout",
  "register_kit",
  "open_panel",
  "publish_deck",
] as const

export type DesktopOp = (typeof DESKTOP_OPS)[number]

const DESKTOP_OP_SET = new Set<string>(DESKTOP_OPS)

export interface ParsedSseFrame {
  event: string
  data: Record<string, unknown>
}

export interface CalliopeToolRow {
  callId: string
  name: string
  status: "running" | "complete" | "failed"
  detail?: string
}

export interface DesktopCommandBatch {
  callId: string
  commands: Array<Record<string, unknown>>
}

export interface TurnStreamState {
  text: string
  tools: CalliopeToolRow[]
  /** Command batches not yet handed to the dock applier. */
  commandBatches: DesktopCommandBatch[]
  turnId: string | null
  clientTurnId: string | null
  done: boolean
  error: string | null
  errorCode: string | null
}

export function emptyTurnStreamState(clientTurnId: string | null = null): TurnStreamState {
  return {
    text: "",
    tools: [],
    commandBatches: [],
    turnId: null,
    clientTurnId,
    done: false,
    error: null,
    errorCode: null,
  }
}

export function parseSseBuffer(buffer: string): { frames: ParsedSseFrame[]; rest: string } {
  const frames: ParsedSseFrame[] = []
  const parts = buffer.split(/\r?\n\r?\n/)
  const rest = parts.pop() ?? ""
  for (const part of parts) {
    const frame = parseSseFrame(part)
    if (frame) frames.push(frame)
  }
  return { frames, rest }
}

export function parseSseFrame(part: string): ParsedSseFrame | null {
  let event = "message"
  const dataLines: string[] = []
  for (const line of part.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
  }
  if (!dataLines.length && event === "message") return null
  const raw = dataLines.join("\n")
  let data: Record<string, unknown> = {}
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      data = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : { value: parsed }
    } catch {
      data = { message: raw }
    }
  }
  return { event, data }
}

export function isDesktopCommand(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const op = (value as { op?: unknown }).op
  return typeof op === "string" && DESKTOP_OP_SET.has(op)
}

export function desktopCommandsFromEvent(data: Record<string, unknown>): Array<Record<string, unknown>> {
  const commands = data.commands
  if (!Array.isArray(commands)) return []
  return commands.filter(isDesktopCommand).slice(0, 12)
}

function toolName(data: Record<string, unknown>): string {
  const name = data.tool_name ?? data.tool
  return typeof name === "string" && name.trim() ? name.trim() : "tool"
}

function callId(data: Record<string, unknown>, fallback: string): string {
  const id = data.call_id
  return typeof id === "string" && id ? id : fallback
}

function upsertTool(
  tools: CalliopeToolRow[],
  row: CalliopeToolRow,
): CalliopeToolRow[] {
  const index = tools.findIndex((tool) => tool.callId === row.callId && row.callId !== "")
  if (index < 0) return [...tools, row]
  const next = tools.slice()
  next[index] = { ...next[index], ...row, detail: row.detail || next[index].detail }
  return next
}

/** Drop a quoted Hermes tool envelope so the dock does not render raw JSON. */
export function assistantTextForDisplay(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  if (looksLikeToolEnvelope(trimmed)) return ""
  const stripped = trimmed.replace(/\n*(\{[\s\S]*\})\s*$/, (block, jsonText: string) => (
    looksLikeToolEnvelope(jsonText.trim()) ? "" : block
  ))
  return stripped.trim()
}

function looksLikeToolEnvelope(text: string): boolean {
  if (!text.startsWith("{") || !text.endsWith("}")) return false
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
    if ("result" in parsed && !("delta" in parsed)) return true
    return "commands" in parsed && ("ok" in parsed || "schema_version" in parsed)
  } catch {
    return false
  }
}

function visibleText(value: unknown, fallback = ""): string {
  const text = typeof value === "string" ? value : fallback
  return assistantTextForDisplay(text).slice(0, 40_000)
}

/** Fold one SSE event into the visible turn. Unknown events are ignored. */
export function reduceTurnEvent(state: TurnStreamState, frame: ParsedSseFrame): TurnStreamState {
  const data = frame.data
  switch (frame.event) {
    case "assistant.delta": {
      const delta = typeof data.delta === "string" ? data.delta : ""
      return { ...state, text: assistantTextForDisplay(state.text + delta).slice(0, 40_000) }
    }
    case "calliope.draft": {
      return { ...state, text: visibleText(data.text) }
    }
    case "calliope.progress": {
      return { ...state, text: visibleText(data.text, state.text) }
    }
    case "assistant.completed": {
      return { ...state, text: visibleText(data.content, state.text) }
    }
    case "calliope.turn.started":
      return {
        ...state,
        turnId: typeof data.turn_id === "string" ? data.turn_id : state.turnId,
        clientTurnId: typeof data.client_turn_id === "string" ? data.client_turn_id : state.clientTurnId,
      }
    case "calliope.turn.completed": {
      const message = typeof data.assistant_message === "string" ? data.assistant_message : state.text
      return { ...state, text: assistantTextForDisplay(message).slice(0, 40_000), done: true }
    }
    case "tool.started":
      return {
        ...state,
        tools: upsertTool(state.tools, {
          callId: callId(data, `start-${state.tools.length}`),
          name: toolName(data),
          status: "running",
          detail: typeof data.preview === "string" ? data.preview : undefined,
        }),
      }
    case "tool.completed":
    case "tool.result_ready":
      return {
        ...state,
        tools: upsertTool(state.tools, {
          callId: callId(data, `done-${state.tools.length}`),
          name: toolName(data),
          status: "complete",
        }),
      }
    case "tool.failed":
      return {
        ...state,
        tools: upsertTool(state.tools, {
          callId: callId(data, `fail-${state.tools.length}`),
          name: toolName(data),
          status: "failed",
          detail: typeof data.message === "string" ? data.message : undefined,
        }),
      }
    case "calliope.desktop_commands": {
      const commands = desktopCommandsFromEvent(data)
      if (!commands.length) return state
      const batch: DesktopCommandBatch = {
        callId: typeof data.call_id === "string" ? data.call_id : `batch-${state.commandBatches.length}`,
        commands,
      }
      if (state.commandBatches.some((item) => item.callId === batch.callId)) return state
      return { ...state, commandBatches: [...state.commandBatches, batch] }
    }
    case "calliope.error":
    case "error":
      return {
        ...state,
        done: true,
        error: typeof data.message === "string" && data.message
          ? data.message
          : "Calliope could not complete the turn",
        errorCode: typeof data.code === "string" ? data.code : null,
      }
    default:
      return state
  }
}

export interface SelectedCellSnapshot {
  source: string
  row_index: number | null
  column: string | null
  row: Record<string, unknown>
}

/** The cached transcript is behind the session row the event stream just reported. */
export function transcriptNeedsServerRefresh(
  cachedUpdatedAt: string | null | undefined,
  sessionUpdatedAt: string | null | undefined,
): boolean {
  if (!sessionUpdatedAt) return false
  return cachedUpdatedAt !== sessionUpdatedAt
}

/** True when the server has an assistant reply the local pane has not shown. */
export function serverTranscriptIsNewer(
  local: Array<{ role: string; text?: string }>,
  server: Array<{ role: string; text?: string }>,
): boolean {
  const lastServer = [...server].reverse().find((message) => message.role === "assistant" && message.text?.trim())
  if (!lastServer) return server.length > local.length
  return !local.some((message) => message.role === "assistant" && message.text?.trim() === lastServer.text?.trim())
}

/** Bound a grid selection before it rides client_context. */
export function boundedSelectedCells(value: unknown, limit = 8): SelectedCellSnapshot[] {
  if (!Array.isArray(value)) return []
  const out: SelectedCellSnapshot[] = []
  for (const item of value) {
    if (out.length >= limit) break
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const rowIn = record.row
    const row: Record<string, unknown> = {}
    if (rowIn && typeof rowIn === "object" && !Array.isArray(rowIn)) {
      for (const [key, cell] of Object.entries(rowIn).slice(0, 40)) {
        row[key.slice(0, 80)] = typeof cell === "string" ? cell.slice(0, 200) : cell
      }
    }
    out.push({
      source: typeof record.source === "string" ? record.source.slice(0, 160) : "grid",
      row_index: typeof record.row_index === "number" ? record.row_index : null,
      column: typeof record.column === "string" ? record.column.slice(0, 120) : null,
      row,
    })
  }
  return out
}
