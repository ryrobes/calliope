"""DataRabbit agent collaboration policy.

Pure decisions for the specialist chain: who may delegate, when a child
thread may drive the shared canvas, and the hard brakes on mailbox turns,
rounds, and concurrent runs. The server applies these; nothing here opens
a database connection or talks to Hermes.
"""
from __future__ import annotations

import os
from typing import Any

SPECIALIST_THREAD_PREFIX = "calliope_specialist_thread_"

# Approved defaults. Installations raise them with the environment.
DEFAULT_CHAIN_MAX_TURNS = 8
DEFAULT_MAX_ROUNDS = 6
DEFAULT_MAX_ACTIVE_RUNS = 4

# Display-only estimate for the pane readout. Not a billing charge.
DEFAULT_USD_PER_MILLION_INPUT = 0.15
DEFAULT_USD_PER_MILLION_OUTPUT = 0.60


def _bounded_int(name: str, default: int, lo: int, hi: int) -> int:
    raw = str(os.environ.get(name) or "").strip()
    try:
        value = int(raw) if raw else default
    except (TypeError, ValueError):
        value = default
    return max(lo, min(hi, value))


def chain_max_turns() -> int:
    """Mailbox-woken turns allowed for one human request."""
    return _bounded_int("CALLIOPE_AGENT_CHAIN_MAX_TURNS", DEFAULT_CHAIN_MAX_TURNS, 1, 64)


def max_rounds_per_thread() -> int:
    """Rounds one specialist thread may take for one human request."""
    return _bounded_int("CALLIOPE_SPECIALIST_MAX_ROUNDS", DEFAULT_MAX_ROUNDS, 1, 64)


def max_active_runs() -> int:
    """Specialist runs that may be queued or running in one session."""
    return _bounded_int("CALLIOPE_SPECIALIST_MAX_ACTIVE_RUNS", DEFAULT_MAX_ACTIVE_RUNS, 1, 16)


def is_specialist_thread_ref(session_ref: Any) -> bool:
    return str(session_ref or "").startswith(SPECIALIST_THREAD_PREFIX)


def direct_specialist_delegation_block(specialist_key: Any) -> str | None:
    """A specialist opened in its own pane is not Callie.

    Child threads are already refused by their session-ref prefix. A direct
    pane has an ordinary Hermes session, so the block is the session's
    specialist identity. Callie (empty or ``calliope``) may delegate.
    """
    key = str(specialist_key or "").strip().lower()
    if not key or key == "calliope":
        return None
    return (
        "A specialist opened in its own chat cannot delegate to other specialists. "
        "Ask Callie to bring them in. You can still answer, and you can ask Callie "
        "a question with ask_calliope."
    )


def chain_refused(mailbox_turns_already: int, limit: int | None = None) -> bool:
    """True when another mailbox-woken turn would pass the chain cap.

    ``mailbox_turns_already`` counts agent_message turns already delivered
    for this human request, not the one about to start.
    """
    try:
        done = int(mailbox_turns_already or 0)
    except (TypeError, ValueError):
        done = 0
    cap = chain_max_turns() if limit is None else int(limit)
    return done >= cap


def chain_limit_note(limit: int | None = None) -> str:
    cap = chain_max_turns() if limit is None else int(limit)
    return (
        f"Chain limit reached ({cap} agent replies for this request). "
        "Ask the human before continuing. No further specialist rounds were started."
    )


def round_refused(next_round: int, limit: int | None = None) -> bool:
    """True when ``next_round`` (1-based) would exceed the per-request cap."""
    try:
        number = int(next_round or 0)
    except (TypeError, ValueError):
        number = 0
    cap = max_rounds_per_thread() if limit is None else int(limit)
    return number > cap


def round_limit_message(limit: int | None = None) -> str:
    cap = max_rounds_per_thread() if limit is None else int(limit)
    return (
        f"This specialist thread has used its {cap} rounds for this request. "
        "Ask the human before continuing."
    )


def active_run_refused(active_count: int, limit: int | None = None) -> bool:
    """True when another running or queued specialist run would pass the cap."""
    try:
        active = int(active_count or 0)
    except (TypeError, ValueError):
        active = 0
    cap = max_active_runs() if limit is None else int(limit)
    return active >= cap


def active_run_message(limit: int | None = None) -> str:
    cap = max_active_runs() if limit is None else int(limit)
    return (
        f"This session already has {cap} specialist runs in flight. "
        "The assignment is queued and will start when one finishes. "
        "Do not delegate it again."
    )


def messages_are_specialist_chain(messages: list[dict[str, Any]] | None) -> bool:
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        if str(message.get("from_kind") or "") == "specialist" or message.get("thread_id"):
            return True
    return False


def child_desktop_gate(*, thread_found: bool, origin_client: Any) -> dict[str, Any]:
    """A child thread may drive the canvas only through a DataRabbit root.

    The caller still has to be a participant of that root session. A missing
    thread, or a root that was not opened from DataRabbit, is the same refusal
    a normal notebook gets.
    """
    from datarabbit_desktop import desktop_origin_allowed

    if not thread_found or not desktop_origin_allowed(origin_client):
        return {
            "ok": False,
            "error": {
                "code": "DATARABBIT_SESSION_REQUIRED",
                "message": "This session was not opened from DataRabbit.",
            },
        }
    return {"ok": True}


def session_desktop_agent(session: dict[str, Any] | None) -> dict[str, str] | None:
    """Attribution for a direct pane. Callie is null, not an agent badge."""
    row = session or {}
    key = str(row.get("specialist_key") or "").strip().lower()
    if not key or key == "calliope":
        return None
    name = str(row.get("display_name") or row.get("specialist_name") or key).strip() or key
    return {"key": key, "name": name}


def attribute_desktop_event(
    event: dict[str, Any] | None,
    *,
    agent: dict[str, Any] | None = None,
    owner_email: Any = None,
    thread_id: Any = None,
    run_id: Any = None,
) -> dict[str, Any] | None:
    """Stamp who asked for a canvas batch, and which human's desktop it is."""
    if not isinstance(event, dict):
        return None
    stamped = dict(event)
    clean_agent = None
    if isinstance(agent, dict):
        key = str(agent.get("key") or "").strip().lower()
        name = str(agent.get("name") or key).strip()
        if key:
            clean_agent = {"key": key, "name": name or key}
    stamped["agent"] = clean_agent
    owner = str(owner_email or "").strip().lower()
    stamped["for"] = owner or None
    if thread_id:
        stamped["thread_id"] = str(thread_id)
    if run_id:
        stamped["run_id"] = str(run_id)
    return stamped


def usage_tokens(usage: Any) -> tuple[int, int]:
    if not isinstance(usage, dict):
        return 0, 0
    def one(*keys: str) -> int:
        for key in keys:
            raw = usage.get(key)
            try:
                value = int(raw)
            except (TypeError, ValueError):
                continue
            if value > 0:
                return value
        return 0
    return (
        one("input_tokens", "prompt_tokens"),
        one("output_tokens", "completion_tokens"),
    )


def estimate_usd(input_tokens: int, output_tokens: int) -> float:
    try:
        rate_in = float(os.environ.get("CALLIOPE_CHAIN_USD_PER_MILLION_INPUT") or DEFAULT_USD_PER_MILLION_INPUT)
    except (TypeError, ValueError):
        rate_in = DEFAULT_USD_PER_MILLION_INPUT
    try:
        rate_out = float(os.environ.get("CALLIOPE_CHAIN_USD_PER_MILLION_OUTPUT") or DEFAULT_USD_PER_MILLION_OUTPUT)
    except (TypeError, ValueError):
        rate_out = DEFAULT_USD_PER_MILLION_OUTPUT
    return (max(0, input_tokens) * rate_in + max(0, output_tokens) * rate_out) / 1_000_000


def request_cost(rows: list[dict[str, Any]] | None, root_turn_id: str = "") -> dict[str, Any]:
    """Tokens and a rough dollar figure for one human request's specialist runs.

    When ``root_turn_id`` is set, only runs on threads rooted at that turn
    count. An empty root includes every row, which is the whole chat.
    """
    incoming = 0
    outgoing = 0
    agents: set[str] = set()
    root = str(root_turn_id or "")
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        if root and str(row.get("root_turn_id") or "") != root:
            continue
        inp, out = usage_tokens(row.get("usage"))
        incoming += inp
        outgoing += out
        key = str(row.get("specialist_key") or "").strip().lower()
        if key:
            agents.add(key)
    return {
        "input_tokens": incoming,
        "output_tokens": outgoing,
        "tokens": incoming + outgoing,
        "agents": len(agents),
        "usd": round(estimate_usd(incoming, outgoing), 4),
        "root_turn_id": root or None,
    }


def context_is_stale(captured_at_age_seconds: float | None, *, stale_after: float = 30.0) -> bool:
    """The dock pushes the snapshot about every two seconds while a tab is open.

    Older than ``stale_after`` means that tab is not connected.
    """
    if captured_at_age_seconds is None:
        return True
    try:
        age = float(captured_at_age_seconds)
    except (TypeError, ValueError):
        return True
    return age > stale_after
