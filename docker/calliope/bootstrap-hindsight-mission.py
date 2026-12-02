#!/usr/bin/env python3
"""Set each Calliope bank's retain mission once. Does not delete or rewrite memories.

Plugin 2.0 reads ``bank_mission`` and never sends it. The old provider applied
the mission on the retain path. Bootstrap does that write at container start:
create a missing bank, or set ``retain_mission`` when it is empty. A mission
that is already stored is left as it is, including one an operator changed.
"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, "/opt/hermes")

from gateway.calliope_memory_scope import (  # noqa: E402
    BankMissing,
    apply_bank_mission,
    bootstrap_banks,
)


def _transient(exc: BaseException) -> bool:
    """Hindsight is still starting, or the network to it dropped."""
    if isinstance(exc, BankMissing):
        return False
    status = getattr(exc, "status", None)
    if isinstance(status, int) and status >= 500:
        return True
    name = f"{type(exc).__module__}.{type(exc).__name__}"
    if any(token in name for token in (
        "ClientConnector", "ServerDisconnected", "ClientOSError", "ClientTimeout",
        "ConnectionTimeout", "ServerTimeout",
    )):
        return True
    return isinstance(exc, (ConnectionError, TimeoutError, OSError)) and "Response" not in type(exc).__name__


class _Client:
    """The bits of hindsight-client bootstrap uses. 404 becomes BankMissing."""

    def __init__(self, raw: object) -> None:
        self._raw = raw

    def get_bank_config(self, bank_id: str) -> dict:
        import aiohttp

        try:
            config = self._raw.get_bank_config(bank_id)
        except aiohttp.ClientResponseError as exc:
            if exc.status == 404:
                raise BankMissing(bank_id) from exc
            raise
        if not isinstance(config, dict):
            raise RuntimeError(f"Hindsight config for {bank_id} was {type(config).__name__}")
        return config

    def create_bank(self, bank_id: str, retain_mission: str) -> object:
        return self._raw.create_bank(bank_id, retain_mission=retain_mission)

    def update_bank_config(self, bank_id: str, retain_mission: str) -> object:
        return self._raw.update_bank_config(bank_id, retain_mission=retain_mission)


def connect() -> _Client:
    from hindsight_client import Hindsight

    url = os.environ.get("HINDSIGHT_API_URL", "http://hindsight:8888").rstrip("/")
    key = os.environ.get("HINDSIGHT_API_KEY") or None
    return _Client(Hindsight(base_url=url, api_key=key, timeout=10))


def apply_all(client: object, home: Path) -> list[str]:
    return [
        f"{bank_id}:{apply_bank_mission(client, bank_id, mission)}"
        for bank_id, mission in bootstrap_banks(home)
    ]


def main() -> int:
    home = Path(os.environ.get("HERMES_HOME", "/opt/data"))
    attempts = max(1, int(os.environ.get("CALLIOPE_HINDSIGHT_BOOTSTRAP_ATTEMPTS", "12")))
    delay = float(os.environ.get("CALLIOPE_HINDSIGHT_BOOTSTRAP_DELAY", "5"))
    last: BaseException | None = None
    for attempt in range(1, attempts + 1):
        try:
            actions = apply_all(connect(), home)
        except Exception as exc:
            last = exc
            if not _transient(exc) or attempt == attempts:
                break
            time.sleep(delay)
            continue
        print("[calliope] Hindsight retain mission: " + ", ".join(actions))
        return 0
    print(
        "[calliope] Hindsight retain mission not applied "
        f"({type(last).__name__}: {last}). Bank contents were not modified. "
        "The next boot tries again.",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
