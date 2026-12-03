import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CALLIOPE_TURN_EVENTS,
  DESKTOP_OPS,
  assistantTextForDisplay,
  boundedSelectedCells,
  desktopCommandsFromEvent,
  emptyTurnStreamState,
  parseSseBuffer,
  reduceTurnEvent,
  serverTranscriptIsNewer,
  transcriptNeedsServerRefresh,
} from "../src/lib/desktop/calliope-turn.ts"
import {
  agentTurnLabel,
  formatCollaborationCost,
  selectAmbientCommands,
} from "../src/lib/desktop/calliope-collab.ts"
import {
  activeTurnToReattach,
  claimDesktopCall,
  closeDockWindow,
  createClaimStore,
  desktopCallKey,
  emptyDockWindows,
  enqueueApply,
  focusDockWindow,
  markDockActivity,
  normalizeDockWindows,
  openDockWindow,
  retitleDockWindows,
  sessionEventIsActivity,
  unreadAfterRefresh,
  withMigratedPrimary,
} from "../src/lib/desktop/calliope-windows.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, "../..")

function read(relative) {
  return fs.readFileSync(path.join(repo, relative), "utf8")
}

test("parses a turn stream the way the notebook does, including desktop commands", () => {
  const raw = [
    'event: calliope.turn.started',
    'data: {"turn_id":"t1","client_turn_id":"c1","ordinal":3}',
    "",
    "event: assistant.delta",
    'data: {"delta":"Hello "}',
    "",
    "event: calliope.draft",
    'data: {"text":"Hello there"}',
    "",
    "event: tool.started",
    'data: {"tool_name":"run_sql","preview":"select 1","call_id":"sql-1"}',
    "",
    "event: tool.completed",
    'data: {"tool_name":"run_sql","call_id":"sql-1"}',
    "",
    "event: calliope.desktop_commands",
    'data: {"turn_id":"t1","call_id":"desk-1","commands":[{"op":"focus_block","target":"revenue"},{"op":"drop_table"}]}',
    "",
    "event: calliope.turn.completed",
    'data: {"turn_id":"t1","assistant_message":"Hello there"}',
    "",
    "",
  ].join("\n")
  const { frames, rest } = parseSseBuffer(raw)
  assert.equal(rest, "")
  let state = emptyTurnStreamState("c1")
  for (const frame of frames) state = reduceTurnEvent(state, frame)
  assert.equal(state.turnId, "t1")
  assert.equal(state.text, "Hello there")
  assert.equal(state.done, true)
  assert.equal(state.tools.length, 1)
  assert.equal(state.tools[0].status, "complete")
  assert.equal(state.tools[0].name, "run_sql")
  assert.equal(state.commandBatches.length, 1)
  assert.deepEqual(desktopCommandsFromEvent(frames.find((frame) => frame.event === "calliope.desktop_commands").data), [
    { op: "focus_block", target: "revenue" },
  ])
  const again = reduceTurnEvent(state, frames.find((frame) => frame.event === "calliope.desktop_commands"))
  assert.equal(again.commandBatches.length, 1)
})

test("a dropped stream can be reduced from a reattach replay without a second batch", () => {
  const first = parseSseBuffer('event: calliope.desktop_commands\ndata: {"call_id":"desk-9","commands":[{"op":"open_panel","panel":"sql"}]}\n\n')
  let state = reduceTurnEvent(emptyTurnStreamState(), first.frames[0])
  const replay = parseSseBuffer('event: calliope.desktop_commands\ndata: {"call_id":"desk-9","commands":[{"op":"open_panel","panel":"sql"}]}\n\n')
  state = reduceTurnEvent(state, replay.frames[0])
  assert.equal(state.commandBatches.length, 1)
})

test("error events finish the turn with the server message", () => {
  const { frames } = parseSseBuffer('event: calliope.error\ndata: {"message":"Hermes run failed","code":"TURN_FAILED"}\n\n')
  const state = reduceTurnEvent(emptyTurnStreamState(), frames[0])
  assert.equal(state.done, true)
  assert.equal(state.error, "Hermes run failed")
  assert.equal(state.errorCode, "TURN_FAILED")
})

test("a quoted tool envelope is not the reply", () => {
  const envelope = '{"result":"{\\"ok\\":true,\\"commands\\":[{\\"op\\":\\"focus_block\\"}]}"}'
  assert.equal(assistantTextForDisplay(envelope), "")
  assert.equal(assistantTextForDisplay(`Focused revenue.\n${envelope}`), "Focused revenue.")
  assert.equal(assistantTextForDisplay("Focused revenue."), "Focused revenue.")
})

test("selected grid cells are bounded before they leave the browser", () => {
  const cells = boundedSelectedCells([
    {
      source: "revenue",
      row_index: 2,
      column: "amount",
      row: { amount: "12", note: "x".repeat(500), extra: 1 },
    },
    "nope",
  ])
  assert.equal(cells.length, 1)
  assert.equal(cells[0].row.note.length, 200)
  assert.equal(cells[0].column, "amount")
})

test("the client names every browser turn event and every durable server event", () => {
  const notebook = read("services/calliope/calliope/calliope.js")
  const server = read("services/calliope/calliope.py")
  const browserEvents = new Set()
  for (const match of notebook.matchAll(/event === "([^"]+)"/g)) {
    const name = match[1]
    if (
      name.startsWith("calliope.")
      || name.startsWith("assistant.")
      || name.startsWith("tool.")
      || name === "error"
      || name === "artifact.progress"
    ) browserEvents.add(name)
  }
  for (const match of notebook.matchAll(/"(calliope\.[a-z0-9_.]+|assistant\.[a-z0-9_.]+|tool\.[a-z0-9_.]+|artifact\.progress)"/g)) {
    if (match[1].includes(" ")) continue
    // Only the turn-stream literals, not every string in the notebook bundle.
  }
  const durable = server.match(/_DURABLE_TURN_EVENT_TYPES = \{([^}]+)\}/s)
  assert.ok(durable, "durable turn event set missing")
  const durableEvents = [...durable[1].matchAll(/"([^"]+)"/g)].map((match) => match[1])
  const known = new Set(CALLIOPE_TURN_EVENTS)
  for (const name of browserEvents) {
    assert.ok(known.has(name), `calliope.js handles ${name}, the DataRabbit client does not`)
  }
  for (const name of durableEvents) {
    assert.ok(known.has(name), `server persists ${name}, the DataRabbit client does not`)
  }
  for (const required of ["assistant.delta", "assistant.completed", "tool.result_ready", "artifact.progress", "calliope.desktop_commands"]) {
    assert.ok(known.has(required), required)
  }
  assert.match(server, /calliope\.desktop_commands/)
  assert.match(server, /client_context/)
  assert.match(server, /origin_client/)
})

function callieWindow(id, agentKey = "calliope", title = "Callie") {
  return { id, kind: "callie", agentKey, title, rect: null }
}

test("two windows apply one desktop call once, including after a refresh", () => {
  const raw = 'event: calliope.desktop_commands\ndata: {"call_id":"desk-1","commands":[{"op":"focus_block","target":"revenue"}]}\n\n'
  const frame = parseSseBuffer(raw).frames[0]
  const left = reduceTurnEvent(emptyTurnStreamState(), frame)
  const right = reduceTurnEvent(emptyTurnStreamState(), frame)
  const store = createClaimStore()
  const applied = []
  for (const batch of [...left.commandBatches, ...right.commandBatches]) {
    const key = desktopCallKey(batch.callId, batch.commands)
    if (claimDesktopCall(key, store)) applied.push(key)
  }
  assert.deepEqual(applied, ["desk-1"])
  const afterRefresh = createClaimStore(store.ids())
  assert.equal(claimDesktopCall("desk-1", afterRefresh), false)
  assert.equal(claimDesktopCall(desktopCallKey("", [{ op: "open_panel", panel: "sql" }]), afterRefresh), true)
  assert.equal(claimDesktopCall(desktopCallKey("", [{ op: "open_panel", panel: "sql" }]), afterRefresh), false)
})

test("open windows, unread, and a mid-turn reattach survive a refresh", () => {
  let state = openDockWindow(emptyDockWindows(), callieWindow("s-callie", "calliope", "Callie"))
  state = openDockWindow(state, callieWindow("s-studio", "dashboard-studio", "Studio"))
  assert.equal(state.focusedId, "s-studio")
  assert.equal(state.windows.length, 2)
  const again = openDockWindow(state, callieWindow("s-callie", "calliope", "Callie"))
  assert.equal(again.windows.length, 2)
  assert.equal(again.focusedId, "s-callie")

  const restored = normalizeDockWindows(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(restored.windows.map((window) => window.id), ["s-callie", "s-studio"])
  assert.equal(restored.focusedId, "s-studio")

  const baseline = unreadAfterRefresh(restored, [
    { id: "s-callie", updated_at: "1", active_turn_id: null },
    { id: "s-studio", updated_at: "1", active_turn_id: "turn-live" },
  ])
  assert.deepEqual(baseline.unread, [])
  const moved = unreadAfterRefresh(baseline, [
    { id: "s-callie", updated_at: "2", active_turn_id: null },
    { id: "s-studio", updated_at: "1", active_turn_id: "turn-live" },
  ])
  assert.deepEqual(moved.unread, ["s-callie"])
  assert.deepEqual(unreadAfterRefresh(moved, [
    { id: "s-callie", updated_at: "2", active_turn_id: null },
    { id: "s-studio", updated_at: "1", active_turn_id: "turn-live" },
  ]).unread, ["s-callie"])
  assert.equal(markDockActivity(moved, "s-studio").unread.length, 1)
  const focused = focusDockWindow(moved, "s-callie")
  assert.deepEqual(focused.unread, [])
  assert.equal(activeTurnToReattach({ active_turn_id: "turn-live", active_turn_client_id: "client-9" }), "client-9")
  assert.equal(activeTurnToReattach({ active_turn_id: null, active_turn_client_id: "client-9" }), null)
  assert.equal(sessionEventIsActivity("calliope.sessions.changed"), true)
  assert.equal(sessionEventIsActivity("calliope.sessions.ready"), false)

  const closed = closeDockWindow(focused, "s-studio")
  assert.deepEqual(closed.windows.map((window) => window.id), ["s-callie"])
  const migrated = withMigratedPrimary(emptyDockWindows(), "s-callie", { x: 12, y: 40, width: 440, height: 640 })
  assert.equal(migrated.windows[0].rect.x, 12)
  assert.equal(withMigratedPrimary(migrated, "other", null).windows.length, 1)
  const titled = retitleDockWindows(migrated, [{ id: "s-callie", title: "DataRabbit · Studio", specialist_key: "dashboard-studio" }])
  assert.equal(titled.windows[0].title, "DataRabbit · Studio")
  assert.equal(titled.windows[0].agentKey, "dashboard-studio")
})

test("a cached transcript refreshes when the session stamp moves", () => {
  assert.equal(transcriptNeedsServerRefresh(null, null), false)
  assert.equal(transcriptNeedsServerRefresh("t1", "t1"), false)
  assert.equal(transcriptNeedsServerRefresh("t1", "t2"), true)
  assert.equal(transcriptNeedsServerRefresh(null, "t2"), true)
  const local = [
    { role: "user", text: "hi" },
    { role: "assistant", text: "hello" },
  ]
  assert.equal(serverTranscriptIsNewer(local, local), false)
  assert.equal(serverTranscriptIsNewer(local, [
    ...local,
    { role: "user", text: "again" },
    { role: "assistant", text: "the reply from the other client" },
  ]), true)
})

test("canvas applies from several windows run one at a time", async () => {
  const order = []
  const first = enqueueApply(async () => {
    order.push("start-a")
    await new Promise((resolve) => setTimeout(resolve, 15))
    order.push("end-a")
    return "a"
  })
  const second = enqueueApply(async () => {
    order.push("b")
    return "b"
  })
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"])
  assert.deepEqual(order, ["start-a", "end-a", "b"])
})

test("desktop ops match the server validator", () => {
  const python = read("services/calliope/datarabbit_desktop.py")
  const block = python.match(/DESKTOP_OPS = \(([^)]+)\)/s)
  assert.ok(block)
  const serverOps = [...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(serverOps, [...DESKTOP_OPS])
  assert.equal(DESKTOP_OPS.length, 15)
})

test("a specialist frame becomes a live card and an attributed batch is kept once", () => {
  let state = emptyTurnStreamState()
  state = reduceTurnEvent(state, {
    event: "calliope.specialist",
    data: {
      type: "started",
      thread_id: "thread-1",
      run_id: "run-1",
      round: 1,
      specialist: { key: "signal-watch", name: "Argus" },
      status: "running",
    },
  })
  state = reduceTurnEvent(state, {
    event: "calliope.specialist",
    data: { type: "progress", thread_id: "thread-1", run_id: "run-1", text: "checking revenue" },
  })
  state = reduceTurnEvent(state, {
    event: "calliope.desktop_commands",
    data: {
      call_id: "argus-1",
      agent: { key: "signal-watch", name: "Argus" },
      for: "ada@example.com",
      commands: [{ op: "create_block", name: "argus-weekly" }],
    },
  })
  assert.equal(state.specialists.length, 1)
  assert.equal(state.specialists[0].specialist.name, "Argus")
  assert.equal(state.specialists[0].progress, "checking revenue")
  assert.equal(state.commandBatches[0].agent.name, "Argus")
  assert.equal(state.commandBatches[0].callId, "argus-1")
  const again = reduceTurnEvent(state, {
    event: "calliope.desktop_commands",
    data: { call_id: "argus-1", commands: [{ op: "create_block", name: "argus-weekly" }] },
  })
  assert.equal(again.commandBatches.length, 1)
  const done = reduceTurnEvent(state, {
    event: "calliope.specialist",
    data: {
      type: "assistant",
      thread_id: "thread-1",
      run_id: "run-1",
      text: "done",
      specialist: { key: "signal-watch", name: "Argus" },
    },
  })
  assert.equal(done.specialists[0].status, "complete")
  assert.equal(done.specialists[0].reply, "done")
})

test("agent-initiated canvas commands apply exactly once, including across a refresh", () => {
  const events = [
    { sequence: 2, event_type: "assistant.completed", payload: {} },
    {
      sequence: 3,
      event_type: "calliope.desktop_commands",
      payload: {
        call_id: "mail-1",
        agent: { key: "signal-watch", name: "Argus" },
        commands: [{ op: "focus_block", target: "revenue" }],
      },
    },
  ]
  const firstSight = selectAmbientCommands(events, { turnId: "t-old", afterSequence: null })
  assert.deepEqual(firstSight.batches, [])
  assert.equal(firstSight.nextSequence, 3)
  const landed = selectAmbientCommands(events, { turnId: "t-new", afterSequence: 0 })
  assert.equal(landed.batches.length, 1)
  assert.equal(landed.batches[0].callId, "mail-1")
  assert.equal(landed.batches[0].agent.name, "Argus")
  const claimed = new Set(["mail-1"])
  const refresh = selectAmbientCommands(events, {
    turnId: "t-new",
    afterSequence: 0,
    claimHas: (callId) => claimed.has(callId),
  })
  assert.deepEqual(refresh.batches, [])
  const later = selectAmbientCommands([
    ...events,
    {
      sequence: 4,
      event_type: "calliope.desktop_commands",
      payload: { call_id: "mail-2", commands: [{ op: "close_block", target: "old" }] },
    },
  ], { turnId: "t-new", afterSequence: 3, claimHas: (callId) => claimed.has(callId) })
  assert.deepEqual(later.batches.map((batch) => batch.callId), ["mail-2"])
})

test("agent turns are labelled and the cost readout names this request", () => {
  assert.deepEqual(agentTurnLabel({
    turn_kind: "agent_message",
    user_message: "[AGENT MESSAGE — reply from Argus · thread abc]\nlooks fine\n[/AGENT MESSAGE]",
  }), { label: "Argus replied", kind: "reply" })
  assert.equal(agentTurnLabel({
    turn_kind: "agent_message",
    user_message: "[AGENT MESSAGE — question from Argus]\nwhich year?\n[/AGENT MESSAGE]",
  }).label, "Argus asks Callie")
  assert.equal(agentTurnLabel({ turn_kind: "chat", user_message: "hello" }), null)
  assert.match(formatCollaborationCost({ tokens: 3000, usd: 1.25, agents: 2, cost_source: "reported", estimate: false }), /this request: 3\.0k tokens \/ \$1\.25 across 2 agents/)
  assert.match(formatCollaborationCost({ tokens: 3000, usd: 1.25, agents: 2, estimate: true, cost_source: "estimate" }), /catalog estimate/)
  assert.match(formatCollaborationCost({ tokens: 3000, usd: null, agents: 1, cost_source: "unavailable" }), /price unavailable/)
})
