"""Cleanup inspects only what its listing leaves possible; the inspect decides."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from metrics_book.dev import test_resources
from metrics_book.dev.test_resources import (
    CHECK_RUN,
    CHECKOUT,
    OWNER,
    RUN,
    cleanup_resources,
)


class FakeDocker:
    """Networks only. `listed` is what ls reports, `actual` what inspect reports."""

    def __init__(
        self,
        listed: dict[str, dict[str, str]],
        actual: dict[str, dict[str, str]] | None = None,
    ):
        self.listed = listed
        self.actual = actual if actual is not None else listed
        self.inspected: list[str] = []
        self.removed: list[str] = []

    def __call__(self, *arguments: str) -> str:
        kind, verb = arguments[0], arguments[1]
        if kind != "network":
            return ""
        if verb == "ls":
            wanted = [
                a.removeprefix("--filter=label=").partition("=")
                for a in arguments
                if a.startswith("--filter=label=")
            ]
            rows = []
            for identifier, labels in self.listed.items():
                if all(
                    name in labels and (not sep or labels[name] == value)
                    for name, sep, value in wanted
                ):
                    fields = [
                        json.dumps(labels.get(n, ""), ensure_ascii=False)
                        for n in (CHECKOUT, RUN, OWNER, CHECK_RUN)
                    ]
                    rows.append("\t".join([identifier, *fields]))
            return "\n".join(rows)
        if verb == "inspect":
            self.inspected.append(arguments[-1])
            return json.dumps(self.actual[arguments[-1]])
        if verb == "rm":
            self.removed.append(arguments[-1])
            self.listed.pop(arguments[-1], None)
        return ""


def labels(tmp_path: Path, run: str, owner: int) -> dict[str, str]:
    return {CHECKOUT: str(tmp_path.resolve()), RUN: run, OWNER: str(owner)}


@pytest.fixture
def gone_pid() -> int:
    child = subprocess.Popen(["true"])
    child.wait()
    return child.pid


def use(monkeypatch: pytest.MonkeyPatch, fake: FakeDocker) -> None:
    monkeypatch.setattr(shutil, "which", lambda _: "docker")
    monkeypatch.setattr(test_resources, "_docker", fake)


def test_cleanup_run_scope_inspects_none_of_other_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gone_pid: int
) -> None:
    objects = {f"other{i}": labels(tmp_path, f"run{i}", gone_pid) for i in range(50)}
    objects["mine"] = labels(tmp_path, "mine-run", os.getpid())
    fake = FakeDocker(objects)
    use(monkeypatch, fake)
    cleanup_resources(tmp_path, "mine-run")
    assert (len(fake.inspected), fake.inspected, fake.removed) == (
        1,
        ["mine"],
        ["mine"],
    )


def test_cleanup_stale_sweep_inspects_none_with_a_live_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gone_pid: int
) -> None:
    objects = {f"live{i}": labels(tmp_path, f"run{i}", os.getpid()) for i in range(50)}
    objects["dead"] = labels(tmp_path, "dead-run", gone_pid)
    fake = FakeDocker(objects)
    use(monkeypatch, fake)
    cleanup_resources(tmp_path)
    assert (fake.inspected, fake.removed) == (["dead"], ["dead"])


def test_cleanup_listing_never_authorizes_removal_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gone_pid: int
) -> None:
    listed = {"swapped": labels(tmp_path, "mine-run", gone_pid)}
    actual = {"swapped": labels(tmp_path, "other-run", os.getpid())}
    fake = FakeDocker(listed, actual)
    use(monkeypatch, fake)
    cleanup_resources(tmp_path, "mine-run")
    cleanup_resources(tmp_path)
    assert (fake.inspected, fake.removed) == (["swapped", "swapped"], [])


def test_cleanup_label_with_tab_or_newline_stays_one_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, gone_pid: int
) -> None:
    # A value with a newline must not split into a second row whose text is
    # then inspected and removed by name.
    objects = {
        f"live{i}": {
            **labels(tmp_path, f"run{i}", os.getpid()),
            CHECK_RUN: "a\tb\nc\u0085d",
        }
        for i in range(3)
    }
    objects["dead"] = labels(tmp_path, "dead-run", gone_pid)
    fake = FakeDocker(objects)
    use(monkeypatch, fake)
    cleanup_resources(tmp_path)
    assert (fake.inspected, fake.removed) == (["dead"], ["dead"])
