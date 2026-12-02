"""Calliope's Hindsight 2.0 memory scope, without the Hermes image.

The image build still runs docker/calliope/test-hermes-memory-scope.py against
the patched Hermes tree. This file covers the same audience, sensitive,
retain, first-message and bootstrap behavior against the vendored plugin.
"""
import asyncio
import hashlib
import importlib.util
import json
import os
import shutil
import sys
import threading
import types
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "docker" / "calliope" / "hermes-plugins" / "hindsight"
APPLY = ROOT / "docker" / "calliope" / "apply-hermes-memory-scope.py"
SCOPE_PATH = ROOT / "docker" / "calliope" / "hermes-memory-scope.py"
ALICE, BOB = "person:alice@example.test", "person:bob@example.test"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scope = _load("calliope_memory_scope_under_test", SCOPE_PATH)
apply = _load("apply_hermes_memory_scope_under_test", APPLY)


def test_plugin_pin_matches_vendored_bytes():
    meta = json.loads((PLUGIN / "source.json").read_text(encoding="utf-8"))
    assert meta["commit"] == "0aca9f80ec87237756c445ac27bf9e5affdc67fe"
    assert meta["version"] == "2.0.0"
    for name, digest in meta["sha256"].items():
        assert hashlib.sha256((PLUGIN / name).read_bytes()).hexdigest() == digest


def test_audience_sensitive_and_exclude_tags():
    room = {"text": "hi", "audience": [ALICE, BOB]}
    insensitive = {"not": {"tags": [scope.SENSITIVE_TAG], "match": "any_strict"}}
    shared_room = [{"or": [insensitive, {"tags": [ALICE, BOB], "match": "all_strict"}]}]
    os.environ.pop("CALLIOPE_MEMORY_SCOPE", None)
    assert scope.recall_tag_groups(None) == [insensitive]
    assert scope.recall_tag_groups(room) == shared_room
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
    unscoped = {"not": {"tags": [scope.SCOPED_TAG], "match": "any_strict"}}
    assert scope.recall_tag_groups(None) == [unscoped]
    assert scope.recall_tag_groups(room)[0]["or"][-1] == {"tags": [ALICE, BOB], "match": "all_strict"}
    # Everyone in the room could already see an everyone-tagged memory.
    assert scope.recall_tag_groups({"audience": [scope.EVERYONE]}) == [{"or": [
        unscoped, {"tags": [scope.EVERYONE], "match": "any_strict"}]}]
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
    body = {"tags": ["pinned"], "tags_match": "all", "tag_groups": [insensitive]}
    scope.apply_calliope_filter(body, room)
    assert "tags" not in body
    # The static sensitive exclusion is not ANDed onto the audience OR.
    assert insensitive not in body["tag_groups"]
    assert body["tag_groups"][0] == {"tags": ["pinned"], "match": "all"}
    assert body["tag_groups"][1:] == shared_room
    bare = {}
    scope.apply_calliope_filter(bare, None)
    assert bare == {"tag_groups": [insensitive]}


def test_retain_false_and_audience_tags():
    assert scope.parse({"text": "x", "retain": False})["retain"] is False
    assert scope.retains() is True
    with scope.bind({"text": "words", "retain": False, "audience": [ALICE]}):
        assert scope.retains() is False
        assert scope.memory_text("scaffolding", lambda message: message) == "words"
    with scope.bind({"text": "", "audience": [ALICE]}):
        assert scope.memory_text("scaffolding", lambda message: message) == ""
    assert scope.retain_tags({"audience": [ALICE, BOB]}) == [scope.SCOPED_TAG, ALICE, BOB]
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
    assert scope.observation_scopes({"audience": [ALICE, BOB]}) == [[scope.SCOPED_TAG, ALICE, BOB]]
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
    assert scope.observation_scopes({"audience": [ALICE]}) == "shared"
    assert scope.observation_scopes(None) is None


def test_bootstrap_mission_does_not_touch_existing_memories(tmp_path):
    class Banks:
        def __init__(self):
            self.configs = {}
            self.created = []
            self.updated = []
            self.deleted = []

        def get_bank_config(self, bank_id):
            if bank_id not in self.configs:
                raise scope.BankMissing(bank_id)
            return self.configs[bank_id]

        def create_bank(self, bank_id, retain_mission):
            self.created.append((bank_id, retain_mission))
            self.configs[bank_id] = {"config": {"retain_mission": retain_mission}}

        def update_bank_config(self, bank_id, retain_mission):
            self.updated.append((bank_id, retain_mission))
            self.configs[bank_id]["config"]["retain_mission"] = retain_mission

        def delete_bank(self, *_args):
            self.deleted.append(_args)

    banks = Banks()
    assert scope.apply_bank_mission(banks, "hermes", scope.RETAIN_MISSION) == "created"
    assert scope.apply_bank_mission(banks, "hermes", "other") == "kept"
    assert banks.updated == [] and banks.deleted == []
    banks.configs["present"] = {"config": {"retain_mission": None, "memories": "untouched"}}
    assert scope.apply_bank_mission(banks, "present", "Keep pricing decisions.") == "set"
    assert banks.configs["present"]["config"]["memories"] == "untouched"
    banks.configs["custom"] = {"config": {"retain_mission": "Operator mission."}}
    assert scope.apply_bank_mission(banks, "custom", scope.RETAIN_MISSION) == "kept"
    assert banks.deleted == []

    home = tmp_path / "hermes"
    (home / "hindsight").mkdir(parents=True)
    (home / "hindsight" / "config.json").write_text(json.dumps({"bank_id": "hermes"}), encoding="utf-8")
    profile = home / "profiles" / "signal-watch" / "hindsight"
    profile.mkdir(parents=True)
    (profile / "config.json").write_text(json.dumps({
        "bank_id": "calliope-signal-watch",
        "bank_mission": "Remember which signals were noise.",
    }), encoding="utf-8")
    assert scope.bootstrap_banks(home) == [
        ("hermes", scope.RETAIN_MISSION),
        ("calliope-signal-watch", "Remember which signals were noise."),
    ]


def test_patch_fails_when_an_anchor_moves(tmp_path):
    root = tmp_path / "hermes"
    dest = root / "plugins" / "memory" / "hindsight"
    dest.mkdir(parents=True)
    text = (PLUGIN / "__init__.py").read_text(encoding="utf-8")
    (dest / "__init__.py").write_text(text.replace("def register(ctx) -> None:", "def register(ctx) -> int:", 1), encoding="utf-8")
    with pytest.raises(SystemExit, match="seam changed"):
        apply.apply_edits(root, apply.PLUGIN_EDITS)


def _patched_plugin(tmp_path):
    root = tmp_path / "hermes"
    dest = root / "plugins" / "memory" / "hindsight"
    shutil.copytree(PLUGIN, dest)
    apply.apply_edits(root, apply.PLUGIN_EDITS)
    source = (dest / "__init__.py").read_text(encoding="utf-8")
    assert "apply_calliope_filter" in source
    assert "ensure_retain_mission" not in source
    assert "if not self._prefetch_queued:" in source
    assert "from gateway import calliope_memory_scope as _calliope_memory_scope" in source
    hermes_files = {path for path, _old, _new in apply.HERMES_EDITS}
    assert hermes_files == {
        "gateway/platforms/api_server_runs.py",
        "agent/memory_manager.py",
    }
    hermes_new = "\n".join(new for _path, _old, new in apply.HERMES_EDITS)
    assert "calliope_memory" in hermes_new and "retains()" in hermes_new
    return dest, source


def _install_stubs():
    agent = types.ModuleType("agent")
    secret_scope = types.ModuleType("agent.secret_scope")

    class UnscopedSecretError(Exception):
        pass

    def get_secret(name, default=""):
        return os.environ.get(name, default)

    secret_scope.UnscopedSecretError = UnscopedSecretError
    secret_scope.get_secret = get_secret
    agent.secret_scope = secret_scope

    memory_provider = types.ModuleType("agent.memory_provider")

    class MemoryProvider:
        pass

    class RecallStatus:
        def __init__(self, provider_label, count, glyph):
            self.provider_label, self.count, self.glyph = provider_label, count, glyph

    def spawn_context_thread(target, name=""):
        return threading.Thread(target=target, name=name, daemon=True)

    memory_provider.MemoryProvider = MemoryProvider
    memory_provider.RecallStatus = RecallStatus
    memory_provider.spawn_context_thread = spawn_context_thread
    agent.memory_provider = memory_provider

    hermes_cli = types.ModuleType("hermes_cli")
    config = types.ModuleType("hermes_cli.config")
    config.cfg_get = lambda *_args, **_kwargs: None
    hermes_cli.config = config
    hermes_constants = types.ModuleType("hermes_constants")
    hermes_constants.get_hermes_home = lambda: Path("/tmp/calliope-hermes-home")
    hermes_time = types.ModuleType("hermes_time")
    hermes_time.now = lambda: datetime.now(timezone.utc)
    tools = types.ModuleType("tools")
    registry = types.ModuleType("tools.registry")
    registry.tool_error = lambda message: {"error": message}
    tools.registry = registry
    utils = types.ModuleType("utils")
    utils.read_json_or_empty = lambda *_args, **_kwargs: {}
    gateway = types.ModuleType("gateway")
    gateway.calliope_memory_scope = scope

    installed = {
        "agent": agent,
        "agent.secret_scope": secret_scope,
        "agent.memory_provider": memory_provider,
        "hermes_cli": hermes_cli,
        "hermes_cli.config": config,
        "hermes_constants": hermes_constants,
        "hermes_time": hermes_time,
        "tools": tools,
        "tools.registry": registry,
        "utils": utils,
        "gateway": gateway,
        "gateway.calliope_memory_scope": scope,
    }
    previous = {name: sys.modules.get(name) for name in installed}
    sys.modules.update(installed)
    return previous


def _restore(previous):
    for name, module in previous.items():
        if module is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = module


def test_patched_plugin_scopes_recall_and_recalls_the_first_message(tmp_path):
    dest, _source = _patched_plugin(tmp_path)
    previous = _install_stubs()
    sys.path.insert(0, str(dest.parent))
    sys.modules.pop("hindsight", None)
    try:
        import hindsight as plugin
    finally:
        sys.path.pop(0)
        _restore(previous)
    # The name must stay bound on the module the methods close over.
    plugin._calliope_memory_scope = scope

    calls = []

    class Client:
        async def arecall(self, **kwargs):
            calls.append(("recall", kwargs))
            return SimpleNamespace(results=[SimpleNamespace(text="Priya manages Northwind.")])

        async def areflect(self, **kwargs):
            calls.append(("reflect", kwargs))
            return SimpleNamespace(text="reflected")

    def run(operation, repeatable=True):
        return asyncio.run(operation(Client()))

    def provider():
        made = plugin.HindsightMemoryProvider()
        made._recall_tags = made._recall_exclude_tags = made._reflect_tags = None
        made._recall_min_scores = None
        made._recall_types = ["observation"]
        made._retain_tags = []
        made._observation_scopes = None
        made._run_hindsight_operation = run
        return made

    room = {"text": "hi", "audience": [ALICE, BOB]}
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
    made = provider()
    with scope.bind(room):
        assert [item.text for item in made._recall("q")] == ["Priya manages Northwind."]
        assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)
        assert made._reflect("q") == "reflected"
        assert calls[-1][0] == "reflect"
        assert set(made._build_retain_kwargs("fact")["tags"]) >= {scope.SCOPED_TAG, ALICE, BOB}
        assert made._build_retain_kwargs("fact")["observation_scopes"] == "shared"
        made._session_id, made._parent_session_id = "s1", ""
        made._retain_async, made._retain_context, made._turn_index = False, None, 0
        made._build_metadata = lambda **_kwargs: {}
        pending = made._make_turn_retain_job(
            ["{}"], document_id="d1", update_mode="append", label="retain", track_ops=False)
        assert set(pending.item["tags"]) >= {"session:s1", scope.SCOPED_TAG, ALICE, BOB}
    made._recall("later")
    assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)

    os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
    with scope.bind(room):
        made._recall("q")
        assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)
        assert made._build_retain_kwargs("fact")["observation_scopes"] == [[scope.SCOPED_TAG, ALICE, BOB]]

    fresh = provider()
    os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
    fresh._recall("q")
    insensitive = {"not": {"tags": [scope.SENSITIVE_TAG], "match": "any_strict"}}
    assert calls[-1][1]["tag_groups"] == [insensitive]

    sync = provider()
    sync._recall_sync = True
    sync._prefetch_queued = False
    assert "Priya manages Northwind." in sync.prefetch("any reason not to take amoxicillin?")
    assert calls[-1][1]["query"] == "any reason not to take amoxicillin?"

    first = provider()
    first._recall_sync = False
    first._prefetch_queued = False
    started = []

    def queue_prefetch(query, session_id=""):
        started.append(query)
        first._prefetch_queued = True
        first._prefetch_result, first._prefetch_count = "penicillin allergy", 1

    first.queue_prefetch = queue_prefetch
    first._join_prefetch = lambda *_args, **_kwargs: None
    assert "penicillin allergy" in first.prefetch("first question")
    assert started == ["first question"]
    started.clear()
    first.prefetch("second question")
    assert started == []

    with scope.bind({"text": "the decision", "audience": [ALICE], "retain": False}):
        assert scope.retains() is False
        sync._recall("the decision")
        assert calls[-1][1]["query"] == "the decision"
        assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups({"audience": [ALICE]})
