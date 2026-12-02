"""Install the Calliope memory scope (calliope_memory_scope) for Hindsight.

/v1/runs accepts ``calliope_memory`` and binds it for the run. Memory providers
then read the person's own words instead of the whole Calliope turn, and new
Hindsight memories carry the conversation's audience. With
CALLIOPE_MEMORY_SCOPE=audience, recall and reflect only return memories
everyone present could see; the default keeps memory shared. Runs on the
hermes-run-context patch (bind_run_id).

The Hindsight plugin is the vendored 2.0 tree, not whatever the Hermes base
image bundled. Every anchor must match exactly once. A miss exits non-zero so
the image build fails instead of shipping a silent no-op.
"""
import os
import sys
from pathlib import Path

ROOT = Path(os.environ.get("HERMES_SOURCE_ROOT", "/opt/hermes"))


def patch(root: Path, file: str, old: str, new: str) -> None:
    path = root / file
    if not path.is_file():
        raise SystemExit(f"Calliope memory scope target missing: {file}")
    source = path.read_text(encoding="utf-8")
    count = source.count(old)
    if count != 1:
        raise SystemExit(f"Calliope memory scope seam changed: {file}: {count} matches for {old[:80]!r}")
    path.write_text(source.replace(old, new, 1), encoding="utf-8")


def apply_edits(root: Path, edits: list[tuple[str, str, str]]) -> None:
    for file, old, new in edits:
        patch(root, file, old, new)


RUNS = "gateway/platforms/api_server_runs.py"
HERMES_EDITS = [
    (RUNS,
     "from gateway.platforms.api_server_run_idempotency import TERMINAL_STATUSES\n",
     "from gateway.platforms.api_server_run_idempotency import TERMINAL_STATUSES\n"
     "from gateway import calliope_memory_scope as _calliope_memory_scope\n"),
    (RUNS,
     "    turn_author: Optional[Dict[str, Any]] = None  # memory-attribution label only; grants nothing\n",
     "    turn_author: Optional[Dict[str, Any]] = None  # memory-attribution label only; grants nothing\n"
     "    calliope_memory: Optional[Dict[str, Any]] = None  # Calliope: memory text + audience; grants nothing\n"),
    (RUNS,
     "        turn_author=turn_author)\n"
     "    self._activate_admitted_request()\n",
     "        turn_author=turn_author,\n"
     "        calliope_memory=_calliope_memory_scope.parse(body.get(\"calliope_memory\")))\n"
     "    self._activate_admitted_request()\n"),
    (RUNS,
     "    from gateway.calliope_run_context import bind_run_id\n",
     "    from gateway.calliope_run_context import bind_run_id\n"
     "    from gateway.calliope_memory_scope import bind as bind_memory_scope\n"),
    (RUNS,
     "    with self._profile_scope(run.request_profile), bind_run_id(run.run_id):\n",
     "    with self._profile_scope(run.request_profile), bind_run_id(run.run_id), \\\n"
     "            bind_memory_scope(run.calliope_memory):\n"),
    ("agent/memory_manager.py",
     "    _strip_skill_scaffolding = staticmethod(extract_user_instruction_from_skill_message)\n",
     "    @staticmethod\n"
     "    def _strip_skill_scaffolding(message):\n"
     "        # Calliope: a /v1/runs turn names the person's own words for memory;\n"
     "        # the message itself also carries Calliope's per-turn context.\n"
     "        from gateway.calliope_memory_scope import memory_text\n"
     "        return memory_text(message, extract_user_instruction_from_skill_message)\n"),
    ("agent/memory_manager.py",
     "        clean_user_content = self._strip_skill_scaffolding(user_content) if providers else None\n"
     "        if not clean_user_content:\n"
     "            return\n",
     "        clean_user_content = self._strip_skill_scaffolding(user_content) if providers else None\n"
     "        if not clean_user_content:\n"
     "            return\n"
     "        from gateway.calliope_memory_scope import retains\n"
     "        if not retains():  # Calliope: its own extractor writes this turn's memories\n"
     "            return\n"),
]

HINDSIGHT = "plugins/memory/hindsight/__init__.py"
PLUGIN_EDITS = [
    (HINDSIGHT,
     "        if self._recall_min_scores:\n"
     "            kwargs[\"min_scores\"] = self._recall_min_scores\n"
     "\n"
     "        async def _recall_all(client):\n",
     "        if self._recall_min_scores:\n"
     "            kwargs[\"min_scores\"] = self._recall_min_scores\n"
     "        # Calliope: native exclude-tags when the filter is a pure exclusion;\n"
     "        # a per-run OR across the audience has to be tag_groups.\n"
     "        _calliope_memory_scope.apply_calliope_filter(\n"
     "            kwargs, _calliope_memory_scope.provider_scope(self))\n"
     "\n"
     "        async def _recall_all(client):\n"),
    (HINDSIGHT,
     "        if self._reflect_tags:\n"
     "            kwargs.update(tags=self._reflect_tags, tags_match=self._reflect_tags_match)\n"
     "        try:\n"
     "            resp = self._run_hindsight_operation(lambda client: client.areflect(**kwargs))\n",
     "        if self._reflect_tags:\n"
     "            kwargs.update(tags=self._reflect_tags, tags_match=self._reflect_tags_match)\n"
     "        # Calliope: reflect over the same memories recall may show.\n"
     "        _calliope_memory_scope.apply_calliope_filter(\n"
     "            kwargs, _calliope_memory_scope.provider_scope(self))\n"
     "        try:\n"
     "            resp = self._run_hindsight_operation(lambda client: client.areflect(**kwargs))\n"),
    (HINDSIGHT,
     "        merged_tags = _normalize_string_list(list(self._retain_tags) + _normalize_string_list(tags))\n"
     "        item.update({k: v for k, v in ((\"context\", context), (\"update_mode\", update_mode)) if v is not None})\n"
     "        item.update({k: v for k, v in ((\"tags\", merged_tags), (\"observation_scopes\", self._observation_scopes)) if v})\n",
     "        merged_tags = _normalize_string_list(list(self._retain_tags) + _normalize_string_list(tags)\n"
     "                                             + _calliope_memory_scope.retain_tags(_calliope_memory_scope.provider_scope(self)))\n"
     "        item.update({k: v for k, v in ((\"context\", context), (\"update_mode\", update_mode)) if v is not None})\n"
     "        item.update({k: v for k, v in ((\"tags\", merged_tags), (\"observation_scopes\", self._observation_scopes)) if v})\n"
     "        # Calliope: {user}/{chat} placeholders and a static observation_scopes cannot\n"
     "        # name this turn's people and teams.\n"
     "        _calliope_scopes = _calliope_memory_scope.observation_scopes(_calliope_memory_scope.provider_scope(self))\n"
     "        if _calliope_scopes is not None:\n"
     "            item[\"observation_scopes\"] = _calliope_scopes\n"),
    (HINDSIGHT,
     "def register(ctx) -> None:\n"
     "    \"\"\"Register Hindsight as a memory provider plugin.\"\"\"\n",
     "from gateway import calliope_memory_scope as _calliope_memory_scope  # noqa: E402  (Calliope)\n"
     "\n\n"
     "def register(ctx) -> None:\n"
     "    \"\"\"Register Hindsight as a memory provider plugin.\"\"\"\n"),
]


def main() -> None:
    apply_edits(ROOT, HERMES_EDITS + PLUGIN_EDITS)
    print("calliope memory scope: applied")


if __name__ == "__main__":
    try:
        main()
    except SystemExit as exc:
        if exc.code not in (None, 0):
            print(exc, file=sys.stderr)
        raise
