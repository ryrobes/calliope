"""Child-thread desktop gate, attribution, cost brakes, and the direct-pane block."""
from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest


_HERE = Path(__file__).resolve().parent


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


collab = _load("datarabbit_collab")
desktop = _load("datarabbit_desktop")


def test_child_thread_desktop_gate_allows_a_datarabbit_root_only():
    allowed = collab.child_desktop_gate(thread_found=True, origin_client="datarabbit")
    assert allowed == {"ok": True}
    refused = collab.child_desktop_gate(thread_found=True, origin_client="calliope")
    assert refused["ok"] is False
    assert refused["error"]["code"] == "DATARABBIT_SESSION_REQUIRED"
    missing = collab.child_desktop_gate(thread_found=False, origin_client="datarabbit")
    assert missing["error"]["code"] == "DATARABBIT_SESSION_REQUIRED"
    blank = collab.child_desktop_gate(thread_found=True, origin_client=None)
    assert blank["ok"] is False


def test_child_thread_tool_name_is_accepted_and_attributed():
    """The child calls the canvas tool under whatever MCP server its profile uses.

    Specialist is the normal name. A profile-specific server still counts when
    the forwarder marks the event as a child thread. An unknown server on the
    parent path does not.
    """
    assert "mcp__Specialist__datarabbit_desktop" in desktop.DESKTOP_TOOL_NAMES
    assert desktop.is_desktop_tool("mcp__Specialist__datarabbit_desktop")
    assert desktop.is_desktop_tool("mcp__Profile__datarabbit_desktop", child_thread=True)
    assert not desktop.is_desktop_tool("mcp__Profile__datarabbit_desktop")
    assert not desktop.is_desktop_tool("mcp__Specialist/evil__datarabbit_desktop", child_thread=True)
    event = desktop.desktop_event_from_tool(
        "datarabbit",
        "tool.result_ready",
        {
            "tool_name": "mcp__Profile__datarabbit_desktop",
            "call_id": "child-1",
            "result": {"ok": True, "commands": [{"op": "create_block", "name": "argus-weekly"}]},
        },
        set(),
        agent={"key": "signal-watch", "name": "Argus"},
        owner_email="Owner@Example.com",
        thread_id="thread-1",
        run_id="run-1",
        child_thread=True,
    )
    assert event["call_id"] == "child-1"
    assert event["commands"][0]["name"] == "argus-weekly"
    assert event["agent"] == {"key": "signal-watch", "name": "Argus"}
    assert event["for"] == "owner@example.com"
    assert event["thread_id"] == "thread-1"
    assert event["run_id"] == "run-1"
    # A notebook origin is still refused, even for a child wire name.
    assert desktop.desktop_event_from_tool(
        "calliope",
        "tool.result_ready",
        {
            "tool_name": "mcp__Specialist__datarabbit_desktop",
            "call_id": "nope",
            "result": {"commands": [{"op": "focus_block", "target": "revenue"}]},
        },
        set(),
        child_thread=True,
    ) is None


def test_callie_batches_are_attributed_as_the_owner_without_an_agent():
    event = collab.attribute_desktop_event(
        {"call_id": "c1", "commands": [{"op": "focus_block", "target": "revenue"}]},
        agent=None,
        owner_email="ada@example.com",
    )
    assert event["agent"] is None
    assert event["for"] == "ada@example.com"
    assert collab.session_desktop_agent({"specialist_key": None}) is None
    assert collab.session_desktop_agent({"specialist_key": "calliope"}) is None
    assert collab.session_desktop_agent({"specialist_key": "signal-watch", "display_name": "Argus"}) == {
        "key": "signal-watch",
        "name": "Argus",
    }


def test_cost_brakes_use_the_approved_defaults_and_are_configurable(monkeypatch):
    monkeypatch.delenv("CALLIOPE_AGENT_CHAIN_MAX_TURNS", raising=False)
    monkeypatch.delenv("CALLIOPE_SPECIALIST_MAX_ROUNDS", raising=False)
    monkeypatch.delenv("CALLIOPE_SPECIALIST_MAX_ACTIVE_RUNS", raising=False)
    assert collab.chain_max_turns() == 8
    assert collab.max_rounds_per_thread() == 6
    assert collab.max_active_runs() == 4
    assert collab.chain_refused(7) is False
    assert collab.chain_refused(8) is True
    assert "Ask the human" in collab.chain_limit_note()
    assert collab.round_refused(6) is False
    assert collab.round_refused(7) is True
    assert collab.active_run_refused(3) is False
    assert collab.active_run_refused(4) is True
    monkeypatch.setenv("CALLIOPE_AGENT_CHAIN_MAX_TURNS", "2")
    monkeypatch.setenv("CALLIOPE_SPECIALIST_MAX_ROUNDS", "3")
    monkeypatch.setenv("CALLIOPE_SPECIALIST_MAX_ACTIVE_RUNS", "1")
    assert collab.chain_refused(2) is True
    assert collab.chain_refused(1) is False
    assert collab.round_refused(4) is True
    assert collab.round_refused(3) is False
    assert collab.active_run_refused(1) is True
    # Garbage and out-of-range values stay inside the hard bounds.
    monkeypatch.setenv("CALLIOPE_AGENT_CHAIN_MAX_TURNS", "nope")
    assert collab.chain_max_turns() == 8
    monkeypatch.setenv("CALLIOPE_SPECIALIST_MAX_ACTIVE_RUNS", "0")
    assert collab.max_active_runs() == 1
    monkeypatch.setenv("CALLIOPE_SPECIALIST_MAX_ROUNDS", "999")
    assert collab.max_rounds_per_thread() == 64


def test_request_cost_uses_reported_or_catalog_prices_and_not_a_flat_rate():
    rows = [
        {"root_turn_id": "turn-a", "specialist_key": "signal-watch",
         "usage": {"input_tokens": 1000, "output_tokens": 500, "cost_usd": 1.25}},
        {"root_turn_id": "turn-a", "specialist_key": "signal-watch",
         "usage": {"prompt_tokens": 1_000_000, "completion_tokens": 1_000_000},
         "input_per_mtok": 5.0, "output_per_mtok": 15.0},
        {"root_turn_id": "turn-b", "specialist_key": "dashboard-studio",
         "usage": {"input_tokens": 9_000_000, "output_tokens": 9_000_000}},
    ]
    cost = collab.request_cost(rows, "turn-a")
    assert cost["input_tokens"] == 1_001_000
    assert cost["output_tokens"] == 1_000_500
    assert cost["agents"] == 1
    # 1.25 reported plus 5 + 15 from the catalog rate. Not the old $0.15/$0.60 flat.
    assert cost["usd"] == round(1.25 + 20.0, 6)
    assert cost["estimate"] is True
    assert cost["cost_source"] == "estimate"
    unpriced = collab.request_cost([rows[2]], "turn-b")
    assert unpriced["usd"] is None
    assert unpriced["cost_source"] == "unavailable"
    catalog = collab.price_usage(
        {"input_tokens": 1_000_000, "output_tokens": 0, "model": "openai/gpt-6.1-sol"},
        prompt_per_token=0.000005,
        completion_per_token=0.000015,
    )
    assert catalog["source"] == "openrouter_catalog"
    assert catalog["usd"] == 5.0
    reported = collab.price_usage({"input_tokens": 10, "cost": {"usd": 0.42}})
    assert reported == {"usd": 0.42, "source": "reported", "estimate": False}


def test_direct_pane_specialists_cannot_delegate():
    assert collab.direct_specialist_delegation_block(None) is None
    assert collab.direct_specialist_delegation_block("") is None
    assert collab.direct_specialist_delegation_block("calliope") is None
    blocked = collab.direct_specialist_delegation_block("signal-watch")
    assert blocked
    assert "cannot delegate" in blocked
    assert "ask_calliope" in blocked
    assert collab.is_specialist_thread_ref("calliope_specialist_thread_abc") is True
    assert collab.is_specialist_thread_ref("calliope_123") is False
    assert collab.messages_are_specialist_chain([{"from_kind": "system"}]) is False
    assert collab.messages_are_specialist_chain([{"from_kind": "specialist", "thread_id": "t"}]) is True


def test_server_wires_the_gate_the_brakes_and_the_direct_pane_block():
    server = (_HERE / "server.py").read_text(encoding="utf-8")
    calliope = (_HERE / "calliope.py").read_text(encoding="utf-8")
    stage = (_HERE / "stage_delivery.py").read_text(encoding="utf-8")
    gate = server.split("def _datarabbit_desktop_tool", 1)[1].split("def _mcp_datarabbit_desktop", 1)[0]
    assert "_resolve_datarabbit_desktop_target" in gate
    assert "desktop_origin_allowed" in gate
    # The gate stays the session origin. Profile identity is not what refuses.
    assert "specialist_key" not in gate
    assert "profile_name" not in gate
    resolver = server.split("def _resolve_datarabbit_desktop_target", 1)[1].split("def _datarabbit_desktop_tool", 1)[0]
    assert "child_desktop_gate" in resolver
    assert "is_specialist_thread_ref" in resolver
    assert "require_participant" in resolver
    runner = server.split("async def _run_calliope_specialist(", 1)[1].split("async def _launch_specialist_round(", 1)[0]
    assert "direct_specialist_delegation_block" in runner
    assert "round_refused" in runner
    assert "active_run_refused" in runner
    awaiter = server.split("async def _mcp_await_calliope_specialists(", 1)[1].split("async def _mcp_ask_calliope(", 1)[0]
    assert "direct_specialist_delegation_block" in awaiter
    specialist_round = server.split("async def _execute_specialist_round(", 1)[1].split("async def _mcp_delegate_calliope_specialist(", 1)[0]
    assert "desktop_event_from_tool" in specialist_round
    assert "child_thread=True" in specialist_round
    assert "record_desktop_commands" in specialist_round
    assert "datarabbit_desktop_context" in server
    assert 'mcp.tool(name="datarabbit_desktop_context")' in server
    assert "datarabbit_desktop_context" in stage
    assert "chain_refused" in calliope
    assert "desktop-context" in calliope
    assert "desktop-apply-report" in calliope
    assert "calliope_desktop_snapshots" in calliope
    delivery = calliope.split("async def deliver_agent_messages(", 1)[1].split("async def deliver_sms", 1)[0]
    assert "chain_refused" in delivery
    assert "_insert_chain_limit_turn" in delivery


def test_image_copies_the_collab_module():
    dockerfile = (_HERE / "Dockerfile").read_text(encoding="utf-8")
    assert "datarabbit_collab.py" in dockerfile
    assert "datarabbit_collab" in dockerfile.split("import server, calliope", 1)[-1][:800]


def test_specialist_message_kinds_the_server_writes_are_allowed():
    """0302's check rejected desktop_commands and failed the specialist round.

    The published migration stays immutable. Server startup replaces the check
    so a 1.4.0 database accepts the new kind without a postgres image rebuild.
    Every kind string the server inserts has to be in that replacement check.
    """
    import re
    migration = (_HERE.parents[1] / "crates/pg_rvbbit/sql/migrations/0302_calliope_specialists.sql").read_text(encoding="utf-8")
    calliope = (_HERE / "calliope.py").read_text(encoding="utf-8")
    server = (_HERE / "server.py").read_text(encoding="utf-8")
    followups = (_HERE / "specialist_followups.py").read_text(encoding="utf-8")
    startup = calliope.split("calliope_specialist_messages_kind_check", 1)[1].split("END", 1)[0]
    allowed = set(re.findall(r"'([a-z_]+)'", startup))
    assert "desktop_commands" in allowed
    assert "DROP CONSTRAINT IF EXISTS calliope_specialist_messages_kind_check" in calliope
    written = set(re.findall(
        r'append_message,\s*"[^"]+",\s*"([a-z_]+)"',
        server,
    ))
    written |= set(re.findall(r'"(tool_completed|tool_failed)"', server))
    written |= set(re.findall(r"'calliope','([a-z_]+)'", server + followups))
    written |= set(re.findall(
        r'_append_specialist_message\(\s*[^;\n]*?"(?:specialist|calliope|tool|system)",\s*"([a-z_]+)"',
        server,
    ))
    assert "desktop_commands" in written
    assert "handoff" in written
    missing = sorted(written - allowed)
    assert missing == []
    # The original migration is the 1.4.0 constraint and does not list the new kind.
    assert "desktop_commands" not in migration


def test_billing_classifier_requires_a_real_credit_refusal():
    import re
    source = (_HERE / "calliope.py").read_text(encoding="utf-8")
    start = source.index("_PROVIDER_FAILURE_PATTERNS")
    end = source.index("_PROVIDER_FAILURE_ADVICE")
    namespace = {"re": re, "Any": object}
    exec(source[start:end], namespace)
    classify = namespace["classify_provider_failure"]
    assert classify("RuntimeError: HTTP 402: This request requires more credits") == "billing"
    assert classify("Error code: 402 - insufficient credits") == "billing"
    assert classify("token count 1402 exceeded the window") == "unknown"
    assert classify("credential file was unreadable") == "unknown"
    assert classify('column "payment_id" does not exist') == "unknown"
    assert classify("billing_mode was not set on the receipt") == "unknown"
    assert classify("[Errno 32] Broken pipe") == "transport"


def test_context_snapshot_staleness():
    assert collab.context_is_stale(None) is True
    assert collab.context_is_stale(2) is False
    assert collab.context_is_stale(31) is True
