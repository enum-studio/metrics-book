"""The artifact root maps its own failures, and only those."""

from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from metrics_book_runner.artifacts import ArtifactError, root_directory
from metrics_book_runner.context import JobContext


def artifacts(path: Path) -> JobContext:
    return cast(JobContext, SimpleNamespace(build_artifacts_uri=path.as_uri()))


@pytest.mark.parametrize("create", [False, True])
def test_a_callers_own_error_passes_through_the_artifact_root(
    tmp_path: Path, create: bool
) -> None:
    # What the caller raises inside its with, such as its own write running out
    # of disk, is the caller's, never "artifact directory is missing or unsafe".
    root = tmp_path / "artifacts"
    root.mkdir(mode=0o700)
    raised = TimeoutError("the caller's own wait")
    with (
        pytest.raises(TimeoutError) as caught,
        root_directory(artifacts(root), create=create),
    ):
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None


@pytest.mark.parametrize("mode", [None, 0o755])
def test_the_artifact_roots_own_failure_still_refuses(
    tmp_path: Path, mode: int | None
) -> None:
    root = tmp_path / "artifacts"
    if mode is not None:
        root.mkdir()
        root.chmod(mode)
    with pytest.raises(ArtifactError), root_directory(artifacts(root)):
        pass
