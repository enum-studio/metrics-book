"""The pseudonymize key reaches only a pipeline child that pseudonymizes, and
leaves that child's environment before the project's code is imported."""

from pathlib import Path
from typing import cast

import pytest
from runner_support import GIT_SHA, write_project

from metrics_book.project import load_project
from metrics_book.project.pipelines import PSEUDONYMIZE_KEY
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import load


def context(root: Path) -> JobContext:
    for package in ("shop", "ads"):
        (root / "pipelines" / package).mkdir(parents=True)
        (root / "pipelines" / package / "__init__.py").write_text("")
    return JobContext(
        # The environment builder decides before any record is written.
        connection=cast(records.Connection, None),
        run_id="run",
        project=load_project(root),
        git_sha=GIT_SHA,
        args={},
        secret_values=(),
    )


def test_only_a_pipeline_that_pseudonymizes_receives_the_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    job = context(write_project(tmp_path / "project"))
    monkeypatch.setenv(PSEUDONYMIZE_KEY, "synthetic-value")

    named = job._step_environment("shop", "dlt_pipeline", None, (PSEUDONYMIZE_KEY,))
    assert named[PSEUDONYMIZE_KEY] == "synthetic-value"
    assert PSEUDONYMIZE_KEY not in job._step_environment("ads", "dlt_pipeline", None)
    assert PSEUDONYMIZE_KEY not in job._step_environment("shop", "dbt_build", None)


@pytest.mark.parametrize(
    ("kind", "secrets"),
    [
        ("dbt_build", (PSEUDONYMIZE_KEY,)),
        ("lineage", (PSEUDONYMIZE_KEY,)),
        ("dlt_pipeline", ("SYNC_MASKING_KEY",)),
        ("dlt_pipeline", ("AUTH_SECRET",)),
    ],
)
def test_no_step_names_a_secret_outside_its_kind(
    tmp_path: Path, kind: str, secrets: tuple[str, ...]
) -> None:
    job = context(write_project(tmp_path / "project"))
    with pytest.raises(ValueError, match="cannot receive its named secrets"):
        job._step_environment("shop", kind, None, secrets)


def test_the_child_takes_the_key_out_of_its_environment_before_the_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_project(tmp_path / "project")
    (root / "pipelines/shop").mkdir(parents=True)
    # The project's own code records what it can see of the environment.
    (root / "pipelines/shop/__init__.py").write_text(
        "import os\n"
        "SEEN = os.environ.get('PIPELINES_PSEUDONYMIZE_KEY')\n"
        "def source():\n"
        "    raise RuntimeError(f'seen={SEEN!r}')\n"
    )
    monkeypatch.setattr(load.os, "environ", {PSEUDONYMIZE_KEY: "s" * 32})
    monkeypatch.syspath_prepend(str(root / "pipelines"))

    with pytest.raises(RuntimeError, match=r"^seen=None$"):
        load.load_in_child("shop", root, tmp_path / "shop.json")
