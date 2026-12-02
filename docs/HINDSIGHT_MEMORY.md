# Hindsight memory (1.3)

Calliope 1.3 keeps the Hindsight server on `ghcr.io/vectorize-io/hindsight-api:1.2.1-slim`. The Hermes image no longer uses the plugin 1.0.0 that Hermes 0.21.4 bundles. It bakes Hindsight's Hermes plugin 2.0.0 (`vectorize-io/hindsight` commit `0aca9f80`) and installs `hindsight-client` 1.2.1 and `hindsight-embed` 1.2.1 into the Hermes venv. A later Hermes base can drop its bundled plugin; the image replaces that directory either way. Customer machines do not fetch the plugin at runtime.

What the memory path does:

- A turn's `calliope_memory.text` is what Hindsight reads and writes. The rest of the Calliope prompt stays out of the bank.
- `retain: false` means Calliope's own extractor writes the turn. Recall still runs.
- New memories are tagged with the conversation's audience. `calliope:sensitive` memories are recalled only for people who were in that audience, including when memory is otherwise shared (`CALLIOPE_MEMORY_SCOPE=shared`, the default). `audience` shows a memory only when everyone present could see its source.
- Plugin 2.0 sends those filters on the client as tag groups. A plain exclusion uses the same NOT group as `recall_exclude_tags`. A per-run OR across people and teams is a small hook, because exclude-tags and the `{user}` / `{chat}` placeholders cannot name that list. Observation scopes for an audience run are set the same way.
- The retain mission is written once at container start (`bootstrap-hindsight-mission.py`). The plugin no longer sends `bank_mission`. Bootstrap creates a missing bank, or sets `retain_mission` when the field is empty. It does not delete memories, and it does not replace a mission that is already stored.
- `page_tools` and `mirror_builtin_memory` are off, so the agent does not get Hindsight's page tools and Hermes' `MEMORY.md` / `USER.md` notes are not copied into the bank.
- `recall_cron` is off. Hermes cron, including the signal-watch specialist, starts every prompt with a fixed notice that is longer than the recall query, so automatic recall would search that notice and inject unrelated memories. The recall and reflect tools still work in those runs. Signal-watch investigates current warehouse evidence with its pinned tools; its profile says current evidence outranks remembered interpretations.
- The coordinator keeps `recall_sync`, so the first message of a session is recalled against that message. Plugin 2.0 also recalls on the first message when synchronous recall is off, waiting up to 3 seconds.

## Server 1.3.0

Not in this change. Hindsight 1.3.0 turns knowledge banks on by default and renders consolidation and reflect times in the bank's time zone. That is a server bump with new behavior, not a drop-in for the 1.2.1 API this image calls. Treat it as a follow-up after a live check against the appliance.

## Existing installs

Smooth migration is not part of this change. There is one install on the previous memory path; move it by hand.

- Do not delete the Hindsight database or its volume. Bootstrap never removes memories. An existing `retain_mission` is left as written; clear that field and restart Hermes if that bank should take the 1.3 mission text.
- Recreate Hermes from the new image. The old bundled plugin is not on the new image.
- `HERMES_HOME/hindsight/config.json` is kept when it already exists. Boot fills `page_tools`, `mirror_builtin_memory`, and `recall_cron` only when those keys are absent, and does not overwrite a value already set. After the first boot, confirm the three keys are false unless you chose otherwise.
- Specialist profiles are rewritten by the reconciler. Their `bank_mission` text is applied to the bank only when that bank has no retain mission yet.
