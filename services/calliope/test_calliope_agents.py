"""Access control for the non-admin chat roster."""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import calliope_agents
import demo_mode


class JSONResponse:
    def __init__(self, value, status_code=200):
        self.body = json.dumps(value).encode()
        self.status_code = status_code


class Conn:
    def __init__(self, rows):
        self.rows = rows
        self.sql = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=None):
        self.sql.append(sql)
        rows = self.rows
        return type("Result", (), {"fetchall": lambda _self: rows})()


def _route(rows, *, owner="analyst@example.com", session=None, profiles=None):
    routes = {}
    mcp = type("MCP", (), {
        "custom_route": staticmethod(lambda path, methods=None: (lambda fn: routes.setdefault(path, fn) or fn)),
    })()
    conn = Conn(rows)
    calliope_agents.register(
        mcp,
        lambda: conn,
        lambda request: (owner, None) if owner else (None, JSONResponse({"error": {"code": "UNAUTHORIZED"}}, status_code=401)),
        lambda value, status=200: JSONResponse(value, status_code=status),
        profiles=profiles,
        read_session=lambda request: (owner, session),
    )
    return routes[calliope_agents.ROUTE], conn


def _body(response):
    return json.loads(response.body)


def _keys(value):
    found = set()
    if isinstance(value, dict):
        found.update(value)
        for item in value.values():
            found.update(_keys(item))
    elif isinstance(value, list):
        for item in value:
            found.update(_keys(item))
    return found


_ROSTER = [
    {
        "specialist_key": "dashboard-studio",
        "profile_name": "dashboard-studio",
        "display_name": "Dashboard Studio",
        "description": "Builds dashboards.",
        "capabilities": ["dashboard_build", "api_key_leak", {"secret": "nope"}],
        "status": "active",
        "owner_email": "other@example.com",
        "soul_markdown": "private soul",
        "routing_hint": "private routing",
        "secret_bindings": {"token": "sk-live"},
    },
    {
        "specialist_key": "paused-steward",
        "profile_name": "paused-steward",
        "display_name": "Paused Steward",
        "description": "Should stay hidden.",
        "capabilities": [],
        "status": "paused",
        "owner_email": "other@example.com",
    },
    {
        "specialist_key": "retired-expert",
        "profile_name": "retired-expert",
        "display_name": "Retired Expert",
        "description": "Gone.",
        "status": "retired",
    },
]


def test_non_admin_gets_callie_and_active_specialists_without_admin_fields():
    def profiles():
        return {"profiles": [
            {
                "key": "default",
                "name": "Calliope",
                "role_label": "Warehouse muse",
                "description": "The muse.",
                "model": "secret-model",
                "config_hash": "abc",
                "soul_hash": "def",
                "speech_persona": "do not leak",
                "secret_bindings": {"api_key": "sk-admin"},
                "skills_enabled": 40,
            },
            {
                "key": "dashboard-studio",
                "name": "Studio",
                "role_label": "Dashboard specialist",
                "description": "Live identity.",
                "model": "other-model",
                "soul_hash": "hide-me",
            },
            {
                "key": "not-on-the-roster",
                "name": "Unlisted Hermes profile",
                "model": "nope",
            },
        ]}

    route, conn = _route(_ROSTER, profiles=profiles)
    response = asyncio.run(route(object()))
    assert response.status_code == 200
    body = _body(response)
    assert [agent["key"] for agent in body["agents"]] == ["calliope", "dashboard-studio"]
    callie, studio = body["agents"]
    assert callie["primary"] is True and callie["name"] == "Callie" and callie["profile"] is None
    assert studio["name"] == "Studio"
    assert studio["role_label"] == "Dashboard specialist"
    assert studio["description"] == "Live identity."
    assert studio["capabilities"] == ["dashboard_build"]
    assert studio["profile"] == "dashboard-studio"
    leaked = _keys(body)
    for forbidden in (
        "model", "config_hash", "soul_hash", "secret_bindings", "speech_persona",
        "skills_enabled", "owner_email", "soul_markdown", "routing_hint", "status",
        "can_administer", "api_key",
    ):
        assert forbidden not in leaked
    encoded = json.dumps(body)
    assert "sk-live" not in encoded and "sk-admin" not in encoded
    assert "other@example.com" not in encoded and "private soul" not in encoded
    assert "Unlisted Hermes profile" not in encoded and "Paused Steward" not in encoded
    assert "status='active'" in conn.sql[0]
    assert "soul" not in conn.sql[0] and "routing_hint" not in conn.sql[0]
    assert "owner_email" not in conn.sql[0]


def test_anonymous_is_unauthorized_and_a_hermes_outage_still_lists_the_database():
    def boom():
        raise RuntimeError("control plane down")

    route, _conn = _route(_ROSTER[:1], owner=None, profiles=boom)
    denied = asyncio.run(route(object()))
    assert denied.status_code == 401
    assert _body(denied)["error"]["code"] == "UNAUTHORIZED"

    route, _conn = _route(_ROSTER[:1], profiles=boom)
    response = asyncio.run(route(object()))
    assert response.status_code == 200
    body = _body(response)
    assert body["agents"][1]["name"] == "Dashboard Studio"
    assert body["agents"][1]["description"] == "Builds dashboards."


def test_demo_guest_is_refused_the_way_other_calliope_routes_are(monkeypatch):
    monkeypatch.setenv("CALLIOPE_DEMO_MODE", "1")
    assert demo_mode.enabled()
    assert demo_mode.route_allowed("/api/calliope/agents", "GET") is False
    allow = Path(demo_mode.__file__).read_text(encoding="utf-8")
    block = allow.split("def route_allowed", 1)[1].split("def _peer_ip", 1)[0]
    assert "/api/calliope/agents" not in block
    guest = {"guest": True, "identity": demo_mode.GUEST_EMAIL}
    route, conn = _route(_ROSTER, owner=demo_mode.GUEST_EMAIL, session=guest)
    response = asyncio.run(route(object()))
    assert response.status_code == 403
    assert _body(response)["error"] == {
        "code": "FORBIDDEN",
        "message": "Demo guests cannot open that page.",
    }
    assert conn.sql == []


def test_route_is_registered_from_calliope_and_copied_into_the_image():
    calliope = (_HERE / "calliope.py").read_text(encoding="utf-8")
    dockerfile = (_HERE / "Dockerfile").read_text(encoding="utf-8")
    assert "calliope_agents.register(" in calliope
    assert "hermes_admin_access" not in calliope.split("calliope_agents.register(", 1)[1].split("import system_console", 1)[0]
    assert "calliope_agents.py" in dockerfile
    imports = list(__import__("re").findall(r'RUN python -c "import ([^"]+)"', dockerfile))
    assert any("calliope_agents" in line for line in imports)
    copied = "\n".join(line for line in dockerfile.splitlines() if "COPY " in line)
    assert "calliope_agents.py" in copied


def test_projection_ignores_a_non_list_and_a_duplicate_key():
    agents = calliope_agents.project_agents([
        {"specialist_key": "warehouse-steward", "display_name": "Warehouse Steward", "status": "active"},
        {"specialist_key": "warehouse-steward", "display_name": "Again", "status": "active"},
        {"specialist_key": "Bad Key", "display_name": "Nope", "status": "active"},
        "not-a-row",
    ], {})
    assert [agent["key"] for agent in agents] == ["calliope", "warehouse-steward"]
    assert calliope_agents.project_agents(None, {})[0]["key"] == "calliope"
