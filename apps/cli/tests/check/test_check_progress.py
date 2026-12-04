import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import UTC, datetime, timedelta
from itertools import count
from pathlib import Path
from types import SimpleNamespace

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks import report as check_report
from metrics_book.checks.registry import Check, register
from metrics_book.cli import app
from metrics_book.commands import check as check_command

BLOCKED_RUN = r"""
import sys
from metrics_book.checks import registry
from metrics_book.cli import app
registry.load_checks()
registry._checks.clear()
label = sys.argv[1]
child = "import time; from pathlib import Path; " + \
    f"Path('{label}.ready').touch(); " + \
    "exec(\"while not Path('release').exists(): time.sleep(0.01)\")"
for name, code in [('first-' + label, 'pass'), ('second-' + label, child)]:
    registry.register(registry.Check(name, 'progress',
        (sys.executable, '-c', code), lambda path: True, required=True))
app(args=['check', '--jobs', '1', '--json'])
"""


@pytest.fixture(autouse=True)
def ignore_state(repository: Repository, monkeypatch: pytest.MonkeyPatch) -> None:
    repository.write(".gitignore", ".metrics_book/state/\n")
    repository.commit("Ignore local state")
    seconds = count()
    monkeypatch.setattr(
        check_command,
        "datetime",
        SimpleNamespace(
            now=lambda zone: (
                datetime(2026, 11, 20, tzinfo=UTC)
                + timedelta(seconds=next(seconds) // 2)
            )
        ),
        raising=False,
    )


def register_child(name: str, source: str) -> None:
    argv = (sys.executable, "-c", source)
    register(Check(name, "progress", argv, lambda _: True, required=True))


@pytest.mark.parametrize("exit_code", [0, 7])
def test_progress_matches_the_report_and_preserves_the_previous_run(
    repository: Repository,
    isolated_registry: None,
    exit_code: int,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(shutil, "which", lambda _: None)
    finding = dict(
        file="sample.py",
        line=1,
        what="failure detail",
        code="test_failed",
        field="sample",
        value=7,
        rule="exits 0",
        suggestion="Fix the check",
    )
    register_child("first", "pass")
    register_child(
        "second", f"print({json.dumps(json.dumps(finding))}); exit({exit_code})"
    )
    folder = repository.root / ".metrics_book/state/check"
    previous: dict[Path, bytes] = {}
    for _ in range(2):
        result = CliRunner().invoke(app, ["check", "--jobs", "1", "--json"])
        document = json.loads(result.stdout)
        assert result.exit_code == (1 if exit_code else 0), result.output
        files = set(folder.glob("progress-*.jsonl"))
        (progress,) = files - previous.keys()
        assert re.fullmatch(
            r"progress-\d{8}T\d{6}Z-" + f"{os.getpid():010d}" + r"\.jsonl",
            progress.name,
        )
        assert all(path.read_bytes() == data for path, data in previous.items())
        previous[progress] = progress.read_bytes()
        lines = [json.loads(line) for line in progress.read_text().splitlines()]
        assert [line["status"] for line in lines[:-1:2]] == ["started"] * 2
        log, table = result.stderr.split("\n\n")
        assert log.splitlines()[0] == f"progress: {progress}"
        assert [line.split("] ", 1)[1] for line in log.splitlines()[1:]] == [
            "start first (weight 1)",
            "end first: passed after "
            f"{document['checks'][0]['duration_ms'] / 1000:.1f}s, cpu "
            f"{document['checks'][0]['cpu_ms'] / 1000:.1f}s",
            "start second (weight 1)",
            f"end second: {'failed' if exit_code else 'passed'} after "
            f"{document['checks'][1]['duration_ms'] / 1000:.1f}s, cpu "
            f"{document['checks'][1]['cpu_ms'] / 1000:.1f}s",
        ]
        # Beside --json, the closing table goes to stderr with the log.
        header, *rows, total = table.splitlines()
        assert header.startswith("check  ") and total.startswith("2 checks: ")
        assert [row.split()[:2] for row in rows] == [
            ["first", "pass"],
            ["second", "FAIL" if exit_code else "pass"],
        ]
        run_id = progress.stem.removeprefix("progress-")
        for started, entry in zip(lines[:-1:2], document["checks"], strict=True):
            assert started == {
                "run_id": run_id,
                "status": "started",
                "name": entry["name"],
                "area": "progress",
                "weight": 1,
                "started_ms": started["started_ms"],
                "start_order": entry["start_order"],
            }
            assert 0 <= started["started_ms"] <= entry["started_ms"]
        assert not (repository.root / ".mb").exists()
        for line, entry in zip(lines[1:-1:2], document["checks"], strict=True):
            assert line == {
                **entry,
                "run_id": progress.stem.removeprefix("progress-"),
                "status": "passed" if entry["passed"] else "failed",
                "exit_code": exit_code if entry["name"] == "second" else 0,
                "duration_seconds": entry["duration_ms"] / 1000,
            }
        assert lines[-1] == {
            "run_id": progress.stem.removeprefix("progress-"),
            "status": "finished",
            "container_cpu": "unavailable: docker CLI not found",
            "passed": exit_code == 0,
            "exit_code": 1 if exit_code else 0,
        }
        assert lines[3]["findings"] == [finding]
        assert not repository.git("ls-files", "--others", "--exclude-standard").strip()
    before = progress.read_bytes()
    result = CliRunner().invoke(app, ["check", "--dry-run", "--json"])
    assert result.exit_code == 0
    assert progress.read_bytes() == before


def test_stopping_the_run_keeps_the_first_and_marks_the_second_stopped(
    repository: Repository, isolated_registry: None
) -> None:
    register_child("first", "pass")
    register_child(
        "second",
        "import os, signal; os.kill(os.getppid(), signal.SIGTERM); signal.pause()",
    )

    result = CliRunner().invoke(app, ["check", "--jobs", "1", "--json"])

    assert result.exit_code != 0
    assert result.stdout == ""
    (progress,) = (repository.root / ".metrics_book/state/check").glob(
        "progress-*.jsonl"
    )
    lines = [json.loads(line) for line in progress.read_text().splitlines()]
    assert [(line["name"], line["status"]) for line in lines] == [
        ("first", "started"),
        ("first", "passed"),
        ("second", "started"),
        ("second", "stopped"),
    ]
    assert (lines[1]["exit_code"], lines[3]["exit_code"]) == (0, -15)


@pytest.mark.parametrize("blocked", [False, True, "", "relative"])
def test_progress_uses_only_the_selected_state_directory(
    repository: Repository,
    isolated_registry: None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    blocked: bool | str,
) -> None:
    register_child("first", "pass")
    folder = tmp_path / "check-state"
    folder.mkdir()
    folder.chmod(0o500 if blocked is True else 0o700)
    monkeypatch.setenv(
        "MB_CHECK_STATE_DIR", blocked if isinstance(blocked, str) else str(folder)
    )
    try:
        result = CliRunner().invoke(app, ["check", "--json"])
    finally:
        folder.chmod(0o700)
    document = json.loads(result.stdout)
    refused = blocked is not False
    assert result.exit_code == (1 if refused else 0), result.output
    assert not (repository.root / ".metrics_book/state/check").exists()
    assert not list(repository.root.glob("progress-*.jsonl"))
    assert not (repository.root / "relative").exists()
    if refused:
        assert document["refusals"][0]["code"] == "filesystem.error"
        assert not list(folder.iterdir())
    else:
        (progress,) = folder.glob("progress-*.jsonl")
        assert json.loads(progress.read_text().splitlines()[-1])["passed"] is True


def test_check_help_names_the_progress_file() -> None:
    result = CliRunner().invoke(app, ["check", "--help"])
    assert ".metrics_book/state/check/" in result.stdout
    assert "MB_CHECK_STATE_DIR" in result.stdout
    assert "newest file is the latest run" in result.stdout


def test_concurrent_runs_keep_their_own_lines_and_only_ten_files(
    repository: Repository,
) -> None:
    folder = repository.root / ".metrics_book/state/check"
    folder.mkdir(parents=True)
    for day in range(1, 13):
        (folder / f"progress-202001{day:02}T000000Z-1.jsonl").write_text(
            '\n{"status": "finished"}\n'
        )

        (folder / f"202001{day:02}T000000Z-1-0.xml").touch()
        (folder / f".202001{day:02}T000000Z-1-0.xml.{'a' * 32}.tmp").touch()

    processes = [
        subprocess.Popen(
            [sys.executable, "-c", BLOCKED_RUN, label],
            cwd=repository.root,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for label in ("one", "two")
    ]
    try:
        deadline = time.monotonic() + 120
        while (
            not all(
                (repository.root / f"{label}.ready").exists()
                for label in ("one", "two")
            )
            and time.monotonic() < deadline
        ):
            assert all(process.poll() is None for process in processes)
            time.sleep(0.01)
        assert all(
            (repository.root / f"{label}.ready").exists() for label in ("one", "two")
        )
        assert len(list(folder.glob("progress-*.jsonl"))) == 10
        assert {p.stem.rsplit("-", 1)[0] for p in folder.glob("*.xml")} == {
            p.stem.removeprefix("progress-")
            for p in folder.glob("progress-2020*.jsonl")
        }
        assert {p.name.split("-0.xml.")[0][1:] for p in folder.glob(".*.tmp")} == {
            p.stem.removeprefix("progress-")
            for p in folder.glob("progress-2020*.jsonl")
        }
    finally:
        (repository.root / "release").touch()
        for process in processes:
            if process.poll() is None:
                try:
                    process.wait(timeout=120)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
    for label, process in zip(("one", "two"), processes, strict=True):
        stdout, stderr = process.communicate(timeout=10)
        assert process.returncode == 0, stderr
        assert len(json.loads(stdout)["checks"]) == 2
        (progress,) = folder.glob(f"progress-*-{process.pid:010d}.jsonl")
        lines = [json.loads(line) for line in progress.read_text().splitlines()]
        assert {line["run_id"] for line in lines} == {
            progress.stem.removeprefix("progress-")
        }
        assert [(line["name"], line["status"]) for line in lines[:-1]] == [
            ("first-" + label, "started"),
            ("first-" + label, "passed"),
            ("second-" + label, "started"),
            ("second-" + label, "passed"),
        ]
        assert lines[-1]["status"] == "finished"


def test_pruning_preserves_a_blocked_runs_lines(
    repository: Repository,
    isolated_registry: None,
) -> None:
    register_child("light", "pass")
    folder = repository.root / ".metrics_book/state/check"
    process = subprocess.Popen(
        [sys.executable, "-c", BLOCKED_RUN, "long"],
        cwd=repository.root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.monotonic() + 120
        while (
            not (repository.root / "long.ready").exists()
            and time.monotonic() < deadline
        ):
            assert process.poll() is None
            time.sleep(0.01)
        assert (repository.root / "long.ready").exists()
        (progress,) = folder.glob(f"progress-*-*{process.pid}.jsonl")
        first = progress.read_bytes()
        assert [json.loads(line)["status"] for line in first.splitlines()] == [
            "started",
            "passed",
            "started",
        ]
        for day in range(1, 11):
            (folder / f"progress-299901{day:02}T000000Z-0000000001.jsonl").write_text(
                '{"status": "finished"}\n'
            )
        result = CliRunner().invoke(app, ["check", "--jobs", "1", "--json"])
        assert result.exit_code == 0, result.output
        assert progress.read_bytes() == first
    finally:
        (repository.root / "release").touch()
        try:
            stdout, stderr = process.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise
    assert process.returncode == 0, stderr
    assert len(json.loads(stdout)["checks"]) == 2
    assert progress.read_bytes().startswith(first)
    assert len(progress.read_bytes().splitlines()) == 5


def test_pruning_tolerates_a_report_another_run_already_removed(
    repository: Repository,
    isolated_registry: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    register_child("light", "pass")
    folder = repository.root / ".metrics_book/state/check"
    folder.mkdir(parents=True)
    for day in range(1, 13):
        (folder / f"progress-202001{day:02}T000000Z-1.jsonl").write_text(
            '\n{"status": "finished"}\n'
        )
        (folder / f"202001{day:02}T000000Z-1-0.xml").touch()
    # A concurrent run deletes this report between our glob and our unlink.
    removed = folder / "20200101T000000Z-1-1.xml"
    glob = Path.glob

    def glob_with_removed(path: Path, pattern: str) -> list[Path]:
        found = list(glob(path, pattern))
        return [*found, removed] if pattern == "20200101T000000Z-1-*.xml" else found

    monkeypatch.setattr(Path, "glob", glob_with_removed)
    result = CliRunner().invoke(app, ["check", "--jobs", "1", "--json"])
    assert result.exit_code == 0, result.output
    assert sorted(p.name for p in folder.glob("2020*.xml")) == [
        f"202001{day:02}T000000Z-1-0.xml" for day in range(4, 13)
    ]


def test_pid_padding_sorts_run_ids_within_one_second() -> None:
    started = datetime(2026, 11, 20, tzinfo=UTC)
    earlier = check_report.progress_run_id(started, 999)
    later = check_report.progress_run_id(started, 2000)
    assert sorted([later, earlier]) == [earlier, later]
    assert earlier.endswith("-0000000999")
    assert later.endswith("-0000002000")


def test_append_progress_uses_the_explicit_run_id(tmp_path: Path) -> None:
    path = tmp_path / "unrelated.jsonl"
    check_report.append_progress(path, "the-run-id", {"status": "finished"})
    assert json.loads(path.read_text()) == {
        "run_id": "the-run-id",
        "status": "finished",
    }


@pytest.mark.parametrize("last_line", ["", '{"status": "passed"}', '{"status":'])
def test_unfinished_progress_of_a_live_process_is_in_use(
    tmp_path: Path,
    last_line: str,
) -> None:
    path = tmp_path / "progress-20200101T000000Z-0000000001.jsonl"
    path.write_text(last_line)
    assert check_report.progress_in_use(path)


def test_finished_or_abandoned_progress_is_not_in_use(tmp_path: Path) -> None:
    path = tmp_path / f"progress-20200101T000000Z-{os.getpid():010d}.jsonl"
    path.write_text('{"status": "passed"}\n{"status": "finished"}\n')
    assert not check_report.progress_in_use(path)
    process = subprocess.Popen([sys.executable, "-c", "pass"])
    process.wait(timeout=120)
    abandoned = path.with_name(f"progress-20200101T000000Z-{process.pid:010d}.jsonl")
    abandoned.write_text('{"status": "passed"}\n')
    assert not check_report.progress_in_use(abandoned)
