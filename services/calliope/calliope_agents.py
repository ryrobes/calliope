"""Chat roster for people who are not Hermes admins.

``/api/calliope/admin/hermes/profiles`` returns models, hashes, skills, and
documents. This list is the picker: Callie, plus active rows in
``rvbbit.calliope_specialists``. That is the same gate session creation uses
(``_specialist_profile``). Paused, retired, and still-provisioning profiles
stay off the list. Demo guests are refused with the same response the rest
of Calliope gives them. Nothing here reads another person's sessions,
threads, SOULs, or secret bindings.
"""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any, Callable

import demo_mode

ROUTE = "/api/calliope/agents"
_LIST_SQL = (
    "SELECT specialist_key, profile_name, display_name, description, capabilities, status "
    "FROM rvbbit.calliope_specialists WHERE status='active' "
    "ORDER BY display_name LIMIT 80"
)
_KEY = re.compile(r"^[a-z][a-z0-9-]{1,62}$")
_CAPABILITY = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_SECRET = re.compile(r"(password|passwd|secret|token|api[_-]?key|authorization|credential)", re.I)
_PUBLIC_FIELDS = ("key", "name", "role_label", "description", "primary", "profile", "capabilities")

_CALLIE_DESCRIPTION = (
    "Warehouse muse — explores the company brain, coordinates specialists, "
    "and turns questions into durable analysis and artifacts."
)


def _clean_text(value: Any, limit: int) -> str:
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]


def _capabilities(value: Any) -> list[str]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return []
    if not isinstance(value, list):
        return []
    kept: list[str] = []
    for item in value:
        if not isinstance(item, str) or not _CAPABILITY.fullmatch(item) or _SECRET.search(item):
            continue
        if item not in kept:
            kept.append(item)
        if len(kept) >= 12:
            break
    return kept


def _identity_for(profiles: dict[str, Any], *keys: str) -> dict[str, Any]:
    for key in keys:
        found = profiles.get(str(key or "").strip().lower())
        if isinstance(found, dict):
            return found
    return {}


def _index_profiles(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {}
    items = payload.get("profiles")
    if not isinstance(items, list):
        return {}
    indexed: dict[str, Any] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip().lower()
        if key and key not in indexed:
            indexed[key] = item
    return indexed


def project_agents(rows: Any, profiles: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Public picker rows. Unknown columns on a specialist row are dropped."""
    identities = profiles or {}
    callie = _identity_for(identities, "default", "calliope")
    raw_name = _clean_text(callie.get("name"), 80)
    agents = [{
        "key": "calliope",
        "name": "Callie" if raw_name.lower() in {"", "calliope"} else raw_name,
        "role_label": _clean_text(callie.get("role_label"), 80) or "Warehouse muse",
        "description": _clean_text(callie.get("description"), 400) or _CALLIE_DESCRIPTION,
        "primary": True,
        "profile": None,
        "capabilities": ["company_brain", "analysis", "coordination", "artifacts"],
    }]
    seen = {"calliope"}
    if not isinstance(rows, list):
        return agents
    for row in rows:
        if not isinstance(row, dict):
            continue
        if "status" in row and str(row.get("status") or "") != "active":
            continue
        key = str(row.get("specialist_key") or "").strip().lower()
        if not _KEY.fullmatch(key) or key in seen:
            continue
        profile_name = str(row.get("profile_name") or "").strip().lower()
        if profile_name and not _KEY.fullmatch(profile_name):
            profile_name = ""
        identity = _identity_for(identities, profile_name, key)
        name = _clean_text(identity.get("name") or row.get("display_name"), 80) or key
        agents.append({
            "key": key,
            "name": name,
            "role_label": _clean_text(identity.get("role_label"), 80) or "Specialist",
            "description": _clean_text(identity.get("description") or row.get("description"), 400),
            "primary": False,
            "profile": profile_name or None,
            "capabilities": _capabilities(row.get("capabilities")),
        })
        seen.add(key)
    return agents


def _load_rows(conn_factory: Callable[..., Any]) -> list[dict[str, Any]]:
    with conn_factory() as conn:
        fetched = conn.execute(_LIST_SQL).fetchall()
    return [dict(row) for row in fetched or []]


def _viewer_session(request: Any, read_session: Callable[..., Any] | None) -> dict[str, Any] | None:
    if read_session is None:
        import auth
        session = auth.read_session_full(request)
    else:
        found = read_session(request)
        session = found[1] if isinstance(found, tuple) else found
    return session if isinstance(session, dict) else None


def register(
    mcp: Any,
    conn_factory: Callable[..., Any],
    api_owner: Callable[..., Any],
    json_response: Callable[..., Any],
    *,
    profiles: Callable[[], Any] | None = None,
    read_session: Callable[..., Any] | None = None,
) -> None:
    """GET /api/calliope/agents — authenticated, not an admin route."""

    @mcp.custom_route(ROUTE, methods=["GET"])
    async def list_chat_agents(request):
        _owner, err = api_owner(request)
        if err:
            return err
        if demo_mode.is_guest(_viewer_session(request, read_session)):
            return json_response({
                "error": {
                    "code": "FORBIDDEN",
                    "message": "Demo guests cannot open that page.",
                },
            }, 403)
        try:
            rows = await asyncio.to_thread(_load_rows, conn_factory)
        except Exception:
            return json_response({
                "error": {
                    "code": "AGENTS_UNAVAILABLE",
                    "message": "The agent roster is unavailable.",
                },
            }, 503)
        identities: dict[str, Any] = {}
        if profiles is not None:
            try:
                identities = _index_profiles(await asyncio.to_thread(profiles))
            except Exception:
                identities = {}
        agents = project_agents(rows, identities)
        return json_response({"agents": [
            {field: agent[field] for field in _PUBLIC_FIELDS} for agent in agents
        ]})
