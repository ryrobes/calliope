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
} from "../src/lib/desktop/calliope-turn.ts"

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

test("desktop ops match the server validator", () => {
  const python = read("services/calliope/datarabbit_desktop.py")
  const block = python.match(/DESKTOP_OPS = \(([^)]+)\)/s)
  assert.ok(block)
  const serverOps = [...block[1].matchAll(/"([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(serverOps, [...DESKTOP_OPS])
  assert.equal(DESKTOP_OPS.length, 15)
})
