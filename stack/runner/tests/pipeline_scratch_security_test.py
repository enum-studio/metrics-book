"""A pipeline's child cannot turn the worker's work in the scratch tree onto
anything outside it. On the stack the tree's parent belongs to the child's uid,
so the child can rename the scratch root and put links in its place."""

import os
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from runner_support import write_project

from metrics_book.project import load_project
from metrics_book_runner import disk_floor
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import load
from metrics_book_runner.warehouses import lake_generation


def swap_scratch(root: Path, outside: Path) -> None:
    """What a child can do while it runs: move the scratch root away and put
    one of its own in place, whose load folder is a link."""
    (name,) = [entry.name for entry in root.iterdir()]
    root.rename(root.with_name("moved"))
    root.mkdir()
    (root / name).symlink_to(outside)


def decoy(tmp_path: Path) -> Path:
    outside = tmp_path / "outside"
    (outside / "shop").mkdir(parents=True)
    (outside / "shop/kept").write_text("not scratch")
    return outside


@pytest.mark.parametrize("step_fails", [False, True])
def test_a_moved_scratch_root_stops_the_load_and_deletes_nothing_outside_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, step_fails: bool
) -> None:
    project = write_project(tmp_path / "project")
    (project / "pipelines/shop").mkdir(parents=True)
    (project / "pipelines/shop/__init__.py").write_text("")
    root = (tmp_path / "scratch").resolve()
    outside = decoy(tmp_path)
    monkeypatch.setenv(load.SCRATCH_URI, root.as_uri())
    monkeypatch.setenv(disk_floor.BUILD_DISK_FLOOR, "0")

    recorded: list[tuple[str, str]] = []

    def run_watched_step(*arguments: Any, **options: Any) -> None:
        # That the load began is on record before its first source runs.
        assert recorded == [("load_started", "ops")]
        swap_scratch(root, outside)
        if step_fails:
            raise RuntimeError("step failed")

    job = SimpleNamespace(
        args={},
        project=load_project(project),
        warehouse=SimpleNamespace(
            clear_stale_build=lambda: None,
            refuse_unsafe_build_file=lambda: None,
            prepare_load=lambda _: None,
        ),
        record_step=lambda name, kind, **_: recorded.append((name, kind)),
        run_watched_step=run_watched_step,
    )

    expected = RuntimeError if step_fails else load.PipelineError
    with pytest.raises(expected, match="step failed" if step_fails else "was moved"):
        load.run(cast(JobContext, job))

    assert (outside / "shop/kept").read_text() == "not scratch"
    # The package's folder was removed where the worker made it.
    assert not list((tmp_path / "moved").glob(f"{load.SCRATCH_PREFIX}*"))


def test_a_load_clears_a_killed_builds_folders_before_it_checks_the_floor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """They can be what holds the disk under the floor, and nothing else in a chain
    runs before the load's check."""
    project = write_project(tmp_path / "project")
    (project / "pipelines/shop").mkdir(parents=True)
    (project / "pipelines/shop/__init__.py").write_text("")
    monkeypatch.setenv(load.SCRATCH_URI, (tmp_path / "scratch").resolve().as_uri())
    free = [1]
    monkeypatch.setattr(disk_floor, "free_bytes", lambda _: free[0])

    class LoadStartedError(Exception):
        pass

    def run_watched_step(*arguments: Any, **options: Any) -> None:
        raise LoadStartedError

    def job(clear: Callable[[], None]) -> JobContext:
        return cast(
            JobContext,
            SimpleNamespace(
                args={},
                project=load_project(project),
                warehouse=SimpleNamespace(
                    clear_stale_build=clear,
                    refuse_unsafe_build_file=lambda: None,
                    prepare_load=lambda _: None,
                ),
                record_step=lambda *_, **__: None,
                run_watched_step=run_watched_step,
            ),
        )

    with pytest.raises(disk_floor.StepRefusal):
        load.run(job(lambda: None))
    with pytest.raises(LoadStartedError):
        load.run(job(lambda: free.__setitem__(0, 2**50)))


@pytest.mark.parametrize(("mode", "entry"), [(0o700, None), (0o755, "run")])
def test_another_folder_in_the_scratch_roots_place_keeps_its_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: int, entry: str | None
) -> None:
    root = tmp_path / "scratch"
    root.mkdir()
    if entry:
        (root / entry).mkdir()
    root.chmod(mode)
    monkeypatch.setenv(load.SCRATCH_URI, root.as_uri())
    monkeypatch.setattr(load, "is_worker", lambda: True)

    with pytest.raises(load.PipelineError, match="not a load's scratch root"):
        load.scratch_root()
    assert root.stat().st_mode & 0o7777 == mode


def test_the_runner_takes_its_own_scratch_root_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "scratch"
    monkeypatch.setenv(load.SCRATCH_URI, root.as_uri())
    monkeypatch.setattr(load, "is_worker", lambda: True)

    load.scratch_root()
    (root / f"{load.SCRATCH_PREFIX}left").mkdir()
    load.scratch_root()

    assert root.stat().st_mode & 0o777 == 0o750


def test_a_scratch_root_the_runner_does_not_own_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "scratch"
    root.mkdir()
    monkeypatch.setenv(load.SCRATCH_URI, root.as_uri())
    owner = os.geteuid()
    monkeypatch.setattr(load.os, "geteuid", lambda: owner + 1)

    with pytest.raises(load.PipelineError, match="does not own"):
        load.scratch_root()


def test_the_folder_mode_constants_keep_their_reviewed_values() -> None:
    # .semgrep-exceptions.yml matches the lines that name these constants, so
    # a widened constant would pass the scan; this pins what was reviewed.
    assert load.SCRATCH_ROOT_MODE == 0o2750
    assert load.PACKAGE_FOLDER_MODE == 0o2770
    assert load.LOAD_FOLDER_MODE == 0o3770
    assert lake_generation.FOLDER_MODE == 0o2750
