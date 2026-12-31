"""dbt loads no `.env` file in a job. It looks for one in its folder and every folder
above it, so a mounted project or a runner started on a host could otherwise give a
step the names its allowlist (`STEP_ENVIRONMENT_NAMES`) leaves out."""

import json
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from metrics_book.dbt_profile import NO_DOTENV
from metrics_book_runner.catalog.dbt import generate_artifacts
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import transform

NAME = "MB_PROBE_FROM_DOTENV"
# dbt loads the file when it is imported, and again at each command.
PROBE = f"""
import json, os
from dbt.cli.main import dbtRunner
imported = os.environ.get({NAME!r})
dbtRunner().invoke(["--version"])
print(json.dumps([imported, os.environ.get({NAME!r})]))
"""


def docs_environment(tmp_path: Path) -> dict[str, str]:
    """What the docs step of the catalog job is given, without running it."""
    given: list[Mapping[str, str]] = []

    def run_step(
        name: str, kind: str, argv: Sequence[str], env: Mapping[str, str]
    ) -> None:
        given.append(env)

    context = SimpleNamespace(
        project=SimpleNamespace(root=tmp_path),
        run_id="00000000-0000-0000-0000-000000000001",
        git_sha="0" * 40,
        benchmark_environment=None,
        secret_values=(),
        connection=SimpleNamespace(
            execute=lambda *_: SimpleNamespace(fetchone=lambda: None)
        ),
        warehouse=SimpleNamespace(
            dbt_catalog_environment=lambda run_id=None: {},
            dbt_target=lambda: {"type": "fake"},
            dbt_catalog_target=lambda scratch: {"type": "fake"},
            refuse_unsafe_build_file=lambda: None,
        ),
        run_step=run_step,
    )
    generate_artifacts(cast(JobContext, context), tmp_path / "out")
    [environment] = given
    return dict(environment)


@pytest.mark.parametrize("kind", ["dbt_build", "lineage"])
def test_a_dbt_step_gets_nothing_from_a_dotenv_file(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    folder = tmp_path / "project" / "transform"
    folder.mkdir(parents=True)
    (tmp_path / "project" / ".env").write_text(f"{NAME}=invented\n")
    monkeypatch.chdir(folder)
    environment = (
        transform.dbt_environment(context, tmp_path)
        if kind == "dbt_build"
        else docs_environment(tmp_path)
    )
    environment.pop("MB_STUB_RUN_ID", None)

    def seen(env: Mapping[str, str]) -> list[str | None]:
        result = context.run_step("probe", kind, [sys.executable, "-c", PROBE], env)
        return cast(list[str | None], json.loads(result.output_tail.splitlines()[-1]))

    assert seen(environment) == [None, None]
    # Without the setting the same step does load it, so the probe can tell.
    loose = {key: environment[key] for key in environment if key not in NO_DOTENV}
    assert seen(loose) == ["invented", "invented"]
