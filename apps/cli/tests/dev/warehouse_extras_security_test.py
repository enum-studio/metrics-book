import json
import subprocess
import sys
import zipfile
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book import __version__
from metrics_book.dev.images import core_build_commands, core_images
from metrics_book.dev.workspace import Workspace, locate
from metrics_book.project import ProjectError, load_project, parse_yaml


@pytest.mark.parametrize(
    "hostile",
    [
        "--tag=evil.example/x:1",
        "bigquery --build-arg X=1",
        "bigquery\nsnowflake",
        [],
        {},
        None,
        1,
        True,
    ],
)
@pytest.mark.parametrize("checkout", [False, True])
def test_hostile_warehouse_cannot_select_an_extra(
    acme: Path, repo_root: Path, hostile: object, checkout: bool
) -> None:
    project = locate(acme).project
    path = acme / "stack.yml"
    document = parse_yaml("stack.yml", path.read_text())
    document["warehouse"]["type"] = hostile
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(ProjectError, match=r"warehouse.type:"):
        load_project(acme)
    # Callers of the image selector must be safe even when schema loading is bypassed.
    project = replace(
        project,
        stack=replace(
            project.stack, warehouse=replace(project.stack.warehouse, type=hostile)
        ),
    )
    images = core_images(Workspace(project, repo_root if checkout else None))
    assert images.jobs_extra == ""
    if not checkout:
        assert (
            images.jobs == f"ghcr.io/enum-studio/metrics-book-jobs:{project.stack.core}"
        )
        assert images.api.startswith("ghcr.io/enum-studio/")
    commands = core_build_commands(repo_root, "test_commit", images)
    assert not any(
        "WAREHOUSE_EXTRA" in argument for argv in commands for argument in argv
    )


def test_bundled_manifest_wins_over_a_planted_venv_checkout(
    acme: Path, repo_root: Path
) -> None:
    installed = acme / ".venv/lib/python3.13/site-packages"
    with zipfile.ZipFile(testkit.wheel(repo_root).wheel) as wheel:
        wheel.extractall(installed)
    planted = acme / ".venv"
    (planted / "apps").mkdir()
    runner = planted / "stack/runner"
    runner.mkdir(parents=True)
    (planted / "stack/compose.yml").write_text("services: {}\n")
    (runner / "pyproject.toml").write_text(
        "[project.optional-dependencies]\npostgres = []\n"
    )
    script = f"""
import json
import sys
from dataclasses import replace
from pathlib import Path
sys.path.insert(0, {str(installed)!r})
from metrics_book.dev.images import SOURCE_ROOTS, core_images
from metrics_book.dev.workspace import Workspace, locate
assert list(SOURCE_ROOTS) == [Path({str(planted)!r})]
project = locate(Path({str(acme)!r})).project
project = replace(project, stack=replace(project.stack,
    warehouse=replace(project.stack.warehouse, type='bigquery')))
images = core_images(Workspace(project, None))
print(json.dumps({{'jobs': images.jobs, 'extra': images.jobs_extra}}))
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {
        "jobs": f"ghcr.io/enum-studio/metrics-book-jobs-bigquery:{__version__}",
        "extra": "bigquery",
    }
