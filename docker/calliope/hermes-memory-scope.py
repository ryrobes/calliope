"""Calliope memory scope for one /v1/runs execution (Hindsight).

Calliope sends ``calliope_memory`` with a run: ``text`` is what the person
actually said this turn, and ``audience`` names everyone who can read the
conversation as tag tokens (``person:<email>``, ``team:<id>`` or
``audience:everyone``). The turn's user message also carries Calliope's per-turn
context and tool guidance; without the scope Hindsight stored that scaffolding
as "facts" and recalled on it.

* Memory reads and writes use ``text`` instead of the whole message; an empty
  text (a system-driven run) writes nothing and recalls nothing.
* New memories always carry ``calliope:scoped`` plus the audience tokens.
* ``retain: false`` means Calliope writes this turn's memories itself (its own
  extractor): recall runs as usual, Hindsight's own retain is skipped.
* A memory tagged ``calliope:sensitive`` (Calliope's extractor marks personal or
  restricted remarks) is recalled only where everyone present was in its
  source's audience, even when memory is otherwise shared.
* ``CALLIOPE_MEMORY_SCOPE`` decides what recall may show. ``shared`` (the
  default) keeps one memory per agent across every conversation: what Callie
  worked out with one person helps the next. ``audience`` shows a memory only
  when everyone in the current audience could read its source (its tokens cover
  the current audience, or it was shared with everyone); memories written
  without the tags stay visible as they always were, and a run without a scope
  sees only those. Any other value is treated as ``audience``.

Plugin 2.0 sends ``tag_groups`` on the native client. A pure exclusion is the
same NOT group ``recall_exclude_tags`` builds. A per-run OR across people and
teams is not expressible as exclude-tags, or as ``{user}`` / ``{chat}``
placeholders, so that case is a tag_groups hook. The retain mission is not
applied on the retain path; bootstrap sets it on the bank once.
"""
from __future__ import annotations

import json
import os
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Callable, Optional

SCOPED_TAG = "calliope:scoped"
SENSITIVE_TAG = "calliope:sensitive"
EVERYONE = "audience:everyone"
_TOKEN_PREFIXES = ("person:", "team:", "audience:")
_MAX_TOKENS = 64
_MAX_TEXT = 20000

_scope: ContextVar[Optional[dict]] = ContextVar("calliope_memory_scope", default=None)


class BankMissing(Exception):
    """The bank has no config yet. Creating it does not delete memories."""


def parse(raw: Any) -> Optional[dict]:
    """Normalize the request field; None when absent or unusable."""
    if not isinstance(raw, dict):
        return None
    scope: dict = {}
    if "text" in raw:
        text = raw.get("text")
        scope["text"] = text.strip()[:_MAX_TEXT] if isinstance(text, str) else ""
    if raw.get("retain") is False:
        scope["retain"] = False
    tokens = raw.get("audience")
    if isinstance(tokens, list):
        audience = sorted({
            token.strip().lower() for token in tokens
            if isinstance(token, str) and token.strip().lower().startswith(_TOKEN_PREFIXES)
        })
        if EVERYONE in audience:
            audience = [EVERYONE]
        if audience and len(audience) <= _MAX_TOKENS:
            scope["audience"] = audience
    return scope or None


def current() -> Optional[dict]:
    return _scope.get()


@contextmanager
def bind(scope: Optional[dict]):
    token = _scope.set(scope)
    try:
        yield
    finally:
        _scope.reset(token)


def retains() -> bool:
    """False when Calliope writes this turn's memories itself."""
    scope = _scope.get()
    return not (scope is not None and scope.get("retain") is False)


def memory_text(message: Any, default: Callable[[Any], Any]) -> Any:
    """What memory providers read for this turn (MemoryManager seam)."""
    scope = _scope.get()
    if scope is not None and "text" in scope:
        return scope["text"]
    return default(message)


def retain_tags(scope: Optional[dict]) -> list[str]:
    audience = (scope or {}).get("audience") or []
    return [SCOPED_TAG, *audience] if audience else []


def scoped_recall() -> bool:
    return os.environ.get("CALLIOPE_MEMORY_SCOPE", "shared").strip().lower() not in ("", "shared")


def recall_tag_groups(scope: Optional[dict]) -> list[dict]:
    """The recall filter. Shared memory still keeps sensitive memories to the
    people who could see them.

    A single ``not`` group is what plugin 2.0's ``recall_exclude_tags`` encodes.
    An ``or`` group is the per-run audience case exclude-tags cannot express.
    """
    audience = (scope or {}).get("audience") or []
    if not scoped_recall():
        insensitive = {"not": {"tags": [SENSITIVE_TAG], "match": "any_strict"}}
        if not audience:
            return [insensitive]
        return [{"or": [insensitive, {"tags": list(audience), "match": "all_strict"}]}]
    unscoped = {"not": {"tags": [SCOPED_TAG], "match": "any_strict"}}
    if not audience:
        return [unscoped]
    branches = [unscoped, {"tags": [EVERYONE], "match": "any_strict"}]
    if audience != [EVERYONE]:
        branches.append({"tags": list(audience), "match": "all_strict"})
    return [{"or": branches}]


def _sensitive_only_exclude(group: Any) -> bool:
    inner = group.get("not") if isinstance(group, dict) else None
    return (
        isinstance(inner, dict)
        and inner.get("tags") == [SENSITIVE_TAG]
        and inner.get("match") == "any_strict"
        and set(inner) <= {"tags", "match"}
    )


def apply_calliope_filter(kwargs: dict, scope: Optional[dict]) -> None:
    """Fold this run's filter into a native recall or reflect body.

    Plugin 2.0 already turns static ``recall_exclude_tags`` into a NOT group
    and sends ``tag_groups`` on ``client.arecall`` / ``client.areflect``. A
    pure exclusion from this run uses that same shape. An audience is an OR
    across the people and teams in the room; exclude-tags cannot say that, so
    the hook adds one tag_groups entry. The server ANDs top-level groups and
    rejects ``tags`` together with ``tag_groups``. A static exclude of only
    ``calliope:sensitive`` is dropped when the OR already re-includes those
    memories for the people who could see them — ANDing it would hide them
    from that audience.
    """
    groups = recall_tag_groups(scope)
    if not groups:
        return
    static = list(kwargs.pop("tag_groups", None) or [])
    if "tags" in kwargs:
        static.insert(0, {"tags": kwargs.pop("tags"), "match": kwargs.pop("tags_match", "any")})
    if any(isinstance(group, dict) and "or" in group for group in groups):
        static = [group for group in static if not _sensitive_only_exclude(group)]
    kwargs["tag_groups"] = [*static, *groups]


def observation_scopes(scope: Optional[dict]) -> Any:
    """Where Hindsight merges a new memory into observations.

    Plugin 2.0 defaults observation consolidation to ``shared`` and can fill
    ``{user}`` and ``{chat}`` placeholders, but neither names the people and
    teams in this run. Shared memory keeps the bank-wide merge. Audience
    memory merges per audience. A run without an audience keeps the configured
    scopes (a specialist's static scope, for example).
    """
    audience = (scope or {}).get("audience") or []
    if not audience:
        return None
    return [[SCOPED_TAG, *audience]] if scoped_recall() else "shared"


def provider_scope(provider: Any) -> Optional[dict]:
    """The run's scope, remembered on the provider instance for work that runs
    after the run's context is gone (the retain writer thread)."""
    scope = _scope.get()
    if scope is not None:
        try:
            provider._calliope_memory_scope = scope
        except AttributeError:
            pass
        return scope
    return getattr(provider, "_calliope_memory_scope", None)


RETAIN_MISSION = (
    "Record durable facts about the business, its data, its people, and their decisions, "
    "preferences and plans, and note who stated each one, even when the data may disagree. "
    "Record what the assistant built or found for people. Skip what the assistant says about "
    "its own memory, knowledge or uncertainty (for example that it does not know something or "
    "that its notes conflict), facts the assistant only repeated from memory or earlier context, "
    "and instructions about tools, formatting or how the assistant should work."
)


def bootstrap_action(config: Optional[dict]) -> str:
    """What bootstrap should do with one bank's retain mission.

    ``create`` — no bank yet. Creating an empty bank does not delete memories.
    ``set`` — the bank exists and ``retain_mission`` is empty.
    ``kept`` — a mission is already stored, including one that differs from the
    text this image would write. Bootstrap does not overwrite it and does not
    delete or rewrite memories.
    """
    if config is None:
        return "create"
    current = (config.get("config") or {}).get("retain_mission")
    if isinstance(current, str) and current.strip():
        return "kept"
    return "set"


def apply_bank_mission(client: Any, bank_id: str, mission: str) -> str:
    """Apply ``mission`` once. Returns ``created``, ``set`` or ``kept``.

    The client must offer ``get_bank_config``, ``create_bank`` and
    ``update_bank_config``. A missing bank raises :class:`BankMissing` from
    ``get_bank_config``. This never deletes a bank or its memories; ``create_bank``
    runs only when the bank is absent, and ``update_bank_config`` sends only
    ``retain_mission`` when that field is empty.
    """
    try:
        config = client.get_bank_config(bank_id)
    except BankMissing:
        client.create_bank(bank_id, retain_mission=mission)
        return "created"
    if bootstrap_action(config) == "kept":
        return "kept"
    client.update_bank_config(bank_id, retain_mission=mission)
    return "set"


def _read_json(path: Path) -> dict:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


def bootstrap_banks(home: Path) -> list[tuple[str, str]]:
    """Banks whose retain mission bootstrap may set, in apply order.

    The coordinator bank (``hindsight/config.json``, default ``hermes``) gets
    :data:`RETAIN_MISSION`. Each specialist profile that names ``bank_mission``
    gets that text on its own bank. Plugin 2.0 reads ``bank_mission`` and never
    sends it; bootstrap is the one write. A repeated bank id keeps the first
    mission.
    """
    config = _read_json(Path(home) / "hindsight" / "config.json")
    bank = str(config.get("bank_id") or "hermes").strip() or "hermes"
    found = [(bank, RETAIN_MISSION)]
    seen = {bank}
    profiles = Path(home) / "profiles"
    if not profiles.is_dir():
        return found
    for path in sorted(profiles.glob("*/hindsight/config.json")):
        profile = _read_json(path)
        bank_id = str(profile.get("bank_id") or "").strip()
        mission = str(profile.get("bank_mission") or "").strip()
        if not bank_id or not mission or bank_id in seen:
            continue
        found.append((bank_id, mission))
        seen.add(bank_id)
    return found
