"""Build-time gate for the Calliope memory scope (apply-hermes-memory-scope.py).

Runs inside the image with cwd /opt/hermes and the Hermes venv python. The
plugin under test is Hindsight's Hermes plugin 2.0, already patched.
"""
import asyncio
import inspect
import os
import sys
import threading
from types import SimpleNamespace

sys.path.insert(0, "/opt/hermes")

from gateway import calliope_memory_scope as scope  # noqa: E402
from gateway.platforms import api_server_runs as runs  # noqa: E402
from agent.memory_manager import MemoryManager  # noqa: E402
import plugins.memory.hindsight as hindsight  # noqa: E402

ALICE, BOB = "person:alice@example.test", "person:bob@example.test"
PLUGIN = "/opt/hermes/plugins/memory/hindsight/__init__.py"

# -- request field ----------------------------------------------------------
assert scope.parse(None) is None and scope.parse("text") is None and scope.parse({}) is None
parsed = scope.parse({"text": "  what did we decide?  ", "audience": [BOB, ALICE.upper(), "evil", 3]})
assert parsed == {"text": "what did we decide?", "audience": [ALICE, BOB]}, parsed
assert scope.parse({"text": None}) == {"text": ""}
assert scope.parse({"audience": [ALICE, scope.EVERYONE]}) == {"audience": [scope.EVERYONE]}
assert "audience" not in (scope.parse({"text": "x", "audience": [f"person:{i}@x" for i in range(65)]}) or {})

# -- tags and filters -------------------------------------------------------
room = {"text": "hi", "audience": [ALICE, BOB]}
assert scope.retain_tags(room) == [scope.SCOPED_TAG, ALICE, BOB]
assert scope.retain_tags({"text": "hi"}) == [] and scope.retain_tags(None) == []
insensitive = {"not": {"tags": [scope.SENSITIVE_TAG], "match": "any_strict"}}
shared_room = [{"or": [insensitive, {"tags": [ALICE, BOB], "match": "all_strict"}]}]
os.environ.pop("CALLIOPE_MEMORY_SCOPE", None)
assert scope.recall_tag_groups(room) == shared_room and scope.recall_tag_groups(None) == [insensitive]
os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
assert scope.recall_tag_groups(room) == shared_room
os.environ["CALLIOPE_MEMORY_SCOPE"] = "private"  # unknown values fail closed
assert scope.recall_tag_groups(room) != shared_room
os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
unscoped = {"not": {"tags": [scope.SCOPED_TAG], "match": "any_strict"}}
assert scope.recall_tag_groups(None) == [unscoped]
assert scope.recall_tag_groups(room) == [{"or": [
    unscoped, {"tags": [scope.EVERYONE], "match": "any_strict"},
    {"tags": [ALICE, BOB], "match": "all_strict"}]}]
assert scope.recall_tag_groups({"audience": [scope.EVERYONE]}) == [{"or": [
    unscoped, {"tags": [scope.EVERYONE], "match": "any_strict"}]}]

# A pure exclusion is the native exclude-tags shape. An audience OR drops a
# static exclude of only calliope:sensitive so those memories stay visible to
# the people who could see them, and still ANDs any other static filter.
os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
body = {}
scope.apply_calliope_filter(body, None)
assert body == {"tag_groups": [insensitive]}, body
body = {"tags": ["pinned"], "tags_match": "all", "tag_groups": [insensitive]}
scope.apply_calliope_filter(body, room)
assert "tags" not in body and body["tag_groups"] == [
    {"tags": ["pinned"], "match": "all"}, *shared_room], body

# -- /v1/runs carries and binds the field -----------------------------------
assert "calliope_memory" in runs._RunLaunch.__dataclass_fields__
assert '_calliope_memory_scope.parse(body.get("calliope_memory"))' in inspect.getsource(runs._handle_runs)
assert "bind_memory_scope(run.calliope_memory)" in inspect.getsource(runs._run_agent_sync)

# -- Calliope's own extractor can take over the writing ----------------------
assert scope.parse({"text": "x", "retain": False}) == {"text": "x", "retain": False}
assert "retain" not in scope.parse({"text": "x", "retain": True})
assert scope.retains()
with scope.bind({"text": "x", "retain": False}):
    assert not scope.retains()
with scope.bind({"text": "x"}):
    assert scope.retains()
assert "retains()" in inspect.getsource(MemoryManager.sync_all)

# -- memory providers read the person's words -------------------------------
full = "[Alice] what did we decide?\n\n[CALLIOPE SOLO MODE]\nHandle this yourself.\n[/CALLIOPE SOLO MODE]"
assert MemoryManager._strip_skill_scaffolding(full) == full  # unbound: upstream behaviour
with scope.bind({"text": "[Alice] what did we decide?", "audience": [ALICE]}):
    assert MemoryManager._strip_skill_scaffolding(full) == "[Alice] what did we decide?"
with scope.bind({"text": "", "audience": [ALICE]}):
    assert MemoryManager._strip_skill_scaffolding(full) == ""  # system turn: no read, no write
with scope.bind({"audience": [ALICE]}):
    assert MemoryManager._strip_skill_scaffolding(full) == full

plugin_source = open(PLUGIN, encoding="utf-8").read()
assert "apply_calliope_filter" in plugin_source
assert "ensure_retain_mission" not in plugin_source
assert "urllib.request" not in inspect.getsource(scope)
# Plugin 2.0 recalls on the first message of a session. The patch must leave that path.
assert "if not self._prefetch_queued:" in plugin_source
assert "the first turn of a session has no previous turn" in plugin_source

calls = []


class _Client:
    async def arecall(self, **kwargs):
        calls.append(("recall", kwargs))
        return SimpleNamespace(results=[SimpleNamespace(text="Priya manages Northwind.", type="observation")])

    async def areflect(self, **kwargs):
        calls.append(("reflect", kwargs))
        return SimpleNamespace(text="reflected")


def _run(operation, repeatable=True):
    return asyncio.run(operation(_Client()))


def provider():
    p = hindsight.HindsightMemoryProvider()
    p._bank_id = p._budget = "hermes"
    p._budget, p._reflect_budget = "mid", "mid"
    p._recall_max_tokens = 1024
    p._recall_tags = p._recall_exclude_tags = p._reflect_tags = None
    p._recall_types = ["observation"]
    p._recall_min_scores = None
    p._retain_tags = []
    p._observation_scopes = None
    p._run_hindsight_operation = _run
    return p


os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
bare = provider()
assert [r.text for r in bare._recall("q")] == ["Priya manages Northwind."]
assert calls[-1][0] == "recall" and calls[-1][1]["tag_groups"] == [unscoped], calls[-1]
assert calls[-1][1]["types"] == ["observation"] and calls[-1][1]["bank_id"] == "hermes"

p = provider()
with scope.bind(room):
    p._recall("q")
    assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)
    assert p._reflect("q") == "reflected"
    assert calls[-1][0] == "reflect" and calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)
    assert "bank_id" in calls[-1][1]
    item = p._build_retain_kwargs("fact", tags=["mine"])
    assert set(item["tags"]) >= {"mine", scope.SCOPED_TAG, ALICE, BOB}, item
    p._session_id, p._parent_session_id = "s1", ""
    p._retain_async, p._retain_context, p._turn_index = False, None, 0
    p._build_metadata = lambda **_k: {}
    pending = p._make_turn_retain_job(
        ["{}"], document_id="d1", update_mode="append", label="retain", track_ops=False)

assert set(pending.item["tags"]) >= {"session:s1", scope.SCOPED_TAG, ALICE, BOB}, pending.item


def _recall_later():
    p._recall("q")


writer = threading.Thread(target=_recall_later)  # outside the run's context
writer.start()
writer.join()
assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups(room)

# Shared: sensitive memories stay with the people who could see them.
os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
with scope.bind(room):
    p._recall("q")
    assert calls[-1][1]["tag_groups"] == shared_room, calls[-1]
    p._reflect("q")
    assert calls[-1][0] == "reflect" and calls[-1][1]["tag_groups"] == shared_room
    assert set(p._build_retain_kwargs("fact")["tags"]) >= {scope.SCOPED_TAG, ALICE, BOB}
p._recall("q")  # no audience in context: the stash from the run still applies
assert calls[-1][1]["tag_groups"] == shared_room

fresh = provider()
fresh._recall("q")  # a provider that never saw a run excludes sensitive memories
assert calls[-1][1]["tag_groups"] == [insensitive], calls[-1]

# -- observations: static scopes cannot name this run's people ---------------
os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
assert scope.observation_scopes(room) == "shared" and scope.observation_scopes(None) is None
with scope.bind(room):
    assert p._build_retain_kwargs("fact")["observation_scopes"] == "shared"
os.environ["CALLIOPE_MEMORY_SCOPE"] = "audience"
assert scope.observation_scopes(room) == [[scope.SCOPED_TAG, ALICE, BOB]]
with scope.bind(room):
    assert p._build_retain_kwargs("fact")["observation_scopes"] == [[scope.SCOPED_TAG, ALICE, BOB]]
plain = provider()
plain._observation_scopes = ["mine"]  # a run without a scope keeps the configured scopes
assert plain._build_retain_kwargs("fact")["observation_scopes"] == ["mine"]

# -- first message of a session recalls --------------------------------------
os.environ["CALLIOPE_MEMORY_SCOPE"] = "shared"
sync = provider()
sync._recall_sync = True
sync._prefetch_queued = False
text = sync.prefetch("any reason not to take amoxicillin?")
assert "Priya manages Northwind." in text, text
assert calls[-1][0] == "recall" and calls[-1][1]["query"] == "any reason not to take amoxicillin?"

first = provider()
first._recall_sync = False
first._prefetch_queued = False
started = []


def queue_prefetch(query, session_id=""):
    started.append(query)
    first._prefetch_queued = True
    first._prefetch_result, first._prefetch_count = "penicillin allergy", 1


first.queue_prefetch = queue_prefetch
first._join_prefetch = lambda *args, **kwargs: None
assert "penicillin allergy" in first.prefetch("first question")
assert started == ["first question"], started
started.clear()
assert first.prefetch("second question") == ""
assert started == []  # a later turn does not take the first-message path

# retain:false still recalls. The skip lives in MemoryManager.sync_all, asserted above.
with scope.bind({"text": "the decision", "audience": [ALICE], "retain": False}):
    assert not scope.retains()
    sync._recall("the decision")
    assert calls[-1][1]["query"] == "the decision"
    assert calls[-1][1]["tag_groups"] == scope.recall_tag_groups({"audience": [ALICE]})

# -- bootstrap mission: create when absent, set when empty, never overwrite ---
class _Banks:
    def __init__(self):
        self.created = []
        self.updated = []
        self.deleted = []
        self.configs = {}

    def get_bank_config(self, bank_id):
        if bank_id not in self.configs:
            raise scope.BankMissing(bank_id)
        return self.configs[bank_id]

    def create_bank(self, bank_id, retain_mission):
        assert bank_id not in self.configs
        self.created.append((bank_id, retain_mission))
        self.configs[bank_id] = {"config": {"retain_mission": retain_mission}}

    def update_bank_config(self, bank_id, retain_mission):
        self.updated.append((bank_id, retain_mission))
        self.configs[bank_id] = {"config": {"retain_mission": retain_mission, "kept": True}}

    def delete_bank(self, bank_id):
        self.deleted.append(bank_id)


banks = _Banks()
assert scope.apply_bank_mission(banks, "hermes", scope.RETAIN_MISSION) == "created"
assert banks.created == [("hermes", scope.RETAIN_MISSION)] and banks.deleted == []
assert scope.apply_bank_mission(banks, "hermes", "a different mission") == "kept"
assert banks.updated == [] and banks.configs["hermes"]["config"]["retain_mission"] == scope.RETAIN_MISSION
banks.configs["empty"] = {"config": {"retain_mission": "  "}}
assert scope.apply_bank_mission(banks, "empty", "Keep pricing decisions.") == "set"
assert banks.updated == [("empty", "Keep pricing decisions.")]
assert banks.configs["empty"]["config"]["kept"] is True  # other config survives the mission write
banks.configs["custom"] = {"config": {"retain_mission": "Operator mission."}}
assert scope.apply_bank_mission(banks, "custom", scope.RETAIN_MISSION) == "kept"
assert all(item[0] != "custom" for item in banks.updated)
assert banks.deleted == []

print("calliope memory scope gate: OK")
