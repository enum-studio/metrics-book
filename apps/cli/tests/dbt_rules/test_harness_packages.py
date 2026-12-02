import fcntl
import json
import multiprocessing
import os
import shutil
import time
from multiprocessing.connection import Connection
from pathlib import Path

import pytest
import testkit
from cli_support import use_local_hub_packages
from dbt_rules_support import write_project

from metrics_book.checks.tools import CONFIG
from metrics_book.dbt_packages import validate_installed
from metrics_book.dbt_rules import __main__, harness, lint
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.output.refusal import RefusalError


def replace_packages(project: Path, channel: Connection) -> None:
    original_move, original_lock = shutil.move, fcntl.flock

    def move(source: str, destination: Path) -> str:
        if destination == project / "dbt_packages":
            channel.send("removed")
            assert channel.recv() == "continue"
        return original_move(source, str(destination))

    def lock(descriptor: int, operation: int) -> None:
        try:
            original_lock(descriptor, operation)
        except BlockingIOError:
            patch.setattr(shutil, "move", original_move)
            channel.send("locked")
            assert channel.recv() == "continue"
            raise

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(shutil, "move", move)
        patch.setattr(fcntl, "flock", lock)
        with dev_harness(project):
            validate_installed(project)
    channel.send("done")


def test_two_processes_keep_the_verified_packages_until_the_reader_finishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hub_packages: Path
) -> None:
    from metrics_book import dbt_packages

    testkit.project(tmp_path / "project", "package_race")
    project = tmp_path / "project/transform"
    shutil.copytree(hub_packages / "dbt_packages", project / "dbt_packages")
    use_local_hub_packages(project.parent, hub_packages, monkeypatch)
    channel, child = multiprocessing.get_context("spawn").Pipe()
    process = multiprocessing.get_context("spawn").Process(
        target=replace_packages, args=(project, child)
    )
    original_read = dbt_packages.read_declarations
    observed: list[str] = []

    def read(folder: Path) -> tuple[dict[str, object], str]:
        if folder.parent == project / "dbt_packages" and not observed:
            assert channel.poll(90), "Second check did not reach the package step"
            observed.append(channel.recv())
            assert observed[0] in {"removed", "locked"}
        return original_read(folder)

    try:
        with dev_harness(project):
            process.start()
            monkeypatch.setattr(dbt_packages, "read_declarations", read)
            validate_installed(project)
    finally:
        monkeypatch.setattr(dbt_packages, "read_declarations", original_read)
        if process.pid is not None:
            channel.send("continue")
            process.join(90)
            if process.is_alive():
                process.terminate()
                process.join()
    assert process.exitcode == 0
    assert channel.recv() == "done"


def test_missing_project_is_refused_before_locking(tmp_path: Path) -> None:
    with pytest.raises(RefusalError) as caught, dev_harness(tmp_path / "missing"):
        pytest.fail("A missing project cannot reach dbt")
    assert caught.value.refusals[0].code == "project.unusable"


def test_project_swapped_for_a_link_is_refused_before_locking(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The swap lands after the input check, so only O_NOFOLLOW stands in its way.
    monkeypatch.setattr(harness, "safe_input", lambda *arguments, **options: None)
    (tmp_path / "real").mkdir()
    (tmp_path / "project").symlink_to(tmp_path / "real")
    with pytest.raises(RefusalError) as caught, dev_harness(tmp_path / "project"):
        pytest.fail("A linked project cannot reach dbt")
    assert caught.value.refusals[0].code == "project.unusable"


def test_package_lock_wait_uses_the_check_deadline(tmp_path: Path) -> None:
    descriptor = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        with (
            pytest.raises(RefusalError) as caught,
            dev_harness(tmp_path, end_seconds=0),
        ):
            pytest.fail("A contended lock cannot reach dbt")
        assert caught.value.refusals[0].code == "dbt_packages_locked"
    finally:
        os.close(descriptor)


@pytest.mark.parametrize("case", ["locked", "linked"])
@pytest.mark.parametrize(
    "surface", ["rules", "catalog", "evaluator", "contracts", "dialect", "lint"]
)
def test_package_refusals_reach_each_check(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    case: str,
    surface: str,
) -> None:
    import json

    from dbt_rules_support import write_project

    from metrics_book.checks.tools import CONFIG
    from metrics_book.dbt_rules import __main__, contracts, dialect, lint

    project = write_project(
        tmp_path / "real", {"models/orders.sql": "select 1 as order_id"}
    )
    supplied = project
    if case == "linked":
        supplied = tmp_path / "linked"
        supplied.symlink_to(project, target_is_directory=True)
    descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY)
    reads = iter((100.0, 105.0))
    monkeypatch.setattr(time, "monotonic", lambda: next(reads, 105.0))
    monkeypatch.setattr(lint, "monotonic", lambda: 100.0)
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "1")
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        if surface == "contracts":
            status = contracts.main([str(supplied)])
        elif surface == "dialect":
            status = dialect.main(["--dialect", "bigquery", "--json", str(supplied)])
        elif surface == "lint":
            status = lint.main(
                [
                    "--config",
                    f"{CONFIG}/sqlfluff.cfg",
                    "--dialect",
                    "duckdb",
                    "--json",
                    str(supplied),
                ]
            )
        else:
            mode = [] if surface == "rules" else [f"--{surface}"]
            status = __main__.main([*mode, str(supplied)])
    finally:
        os.close(descriptor)
    assert status == 1
    output = json.loads(capsys.readouterr().out)
    refusal = output["refusals"][0] if "refusals" in output else output
    if case == "locked":
        assert refusal["code"] == "dbt_packages_locked"
        assert refusal["field"] == str(project)
        assert refusal["value"] == 5.0
        assert (
            refusal["rule"]
            == "One run installs or reads a project's dbt_packages at a time"
        )
        assert (
            refusal["suggestion"]
            == f"Wait for the other check or test using {project}, "
            "or run in your own worktree"
        )
    else:
        assert refusal["code"] == "project.unusable"
        assert refusal["value"] == "symlink or forbidden path"


@pytest.mark.parametrize("surface", ["rules", "catalog", "evaluator", "lint"])
def test_house_style_package_lock_refuses_as_one_json_line(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    surface: str,
) -> None:
    project = write_project(
        tmp_path / "project", {"models/orders.sql": "select 1 as order_id"}
    )
    (project / "conventions.yml").write_text("format: 1\n")
    descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY)
    reads = iter((100.0, 105.0))
    monkeypatch.setattr(time, "monotonic", lambda: next(reads, 105.0))
    monkeypatch.setattr(lint, "monotonic", lambda: 100.0)
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "1")
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        if surface == "lint":
            status = lint.main(
                [
                    "--config",
                    f"{CONFIG}/sqlfluff.cfg",
                    "--dialect",
                    "duckdb",
                    str(project),
                ]
            )
        else:
            mode = [] if surface == "rules" else [f"--{surface}"]
            status = __main__.main([*mode, str(project)])
    finally:
        os.close(descriptor)
    output = capsys.readouterr()
    assert status == 1 and output.err == ""
    (line,) = output.out.splitlines()
    record = json.loads(line)
    assert set(record) == {"could_not_run"}
    assert (
        "One run installs or reads a project's dbt_packages at a time"
        in record["could_not_run"]
    )
