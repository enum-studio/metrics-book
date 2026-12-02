"""Synthetic declarations for lane environment probes."""

import os
import shutil
import sys
import sysconfig
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import yaml
from runner_support import write_project

from metrics_book_runner.lane_environment import CONSOLE_ENTRY

FIRST = "DESTINATION__FIRST__TOKEN"
SECOND = "DESTINATION__SECOND__API_KEY"
SOURCE = "SOURCES__TEST__TOKEN"


def lane_project(root: Path) -> Path:
    root = write_project(root)
    syncs = [
        {
            "name": name,
            "owner": "@owner",
            "principal": "sync_" + name,
            "model": "model.project.contacts",
            "columns": {"id": "id"},
            "primary_key": ["id"],
            "trigger": "manual",
            "destination": {
                "adapter": "test_contacts",
                "origin": "https://example.com",
                "secret_names": [secret],
            },
        }
        for name, secret in (("first", FIRST), ("second", SECOND))
    ]
    (root / "syncs.yml").write_text(yaml.safe_dump({"version": 1, "syncs": syncs}))
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.extend(dict(entries[0], name=name) for name in (FIRST, SECOND))
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    return root


@contextmanager
def embedded_lane_entry() -> Iterator[None]:
    token = CONSOLE_ENTRY.set(False)
    try:
        yield
    finally:
        CONSOLE_ENTRY.reset(token)


def install_lane_probe(console: Path, probe: str) -> Path:
    import metrics_book_runner

    packages = console.parent.parent / Path(sysconfig.get_path("purelib")).relative_to(
        sys.prefix
    )
    runner = packages / "metrics_book_runner"
    shutil.copytree(Path(metrics_book_runner.__file__).parent, runner)
    policy = runner / "lane_environment.py"
    policy.write_text(
        policy.read_text() + "\n_original_enter_lane = enter_lane\n" + probe
    )
    return runner


@contextmanager
def lane_lifeline() -> Iterator[int]:
    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as pipe, os.fdopen(writer, "wb"):
        yield pipe.fileno()
