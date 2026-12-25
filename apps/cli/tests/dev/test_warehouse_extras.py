import shlex
import subprocess
import sys
import tomllib
import zipfile
from dataclasses import replace
from pathlib import Path

import pytest
import testkit

from metrics_book import __version__
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import core_build_commands, core_images
from metrics_book.dev.workspace import Workspace, locate


def test_jobs_image_rebuilds_both_local_packages_after_source_changes(
    repo_root: Path,
) -> None:
    dockerfile = (repo_root / "stack/runner/Dockerfile").read_text()
    (sync,) = (
        shlex.split(line)
        for line in dockerfile.replace("\\\n", " ").splitlines()
        if "uv sync" in line and "--no-editable" in line
    )
    assert {
        sync[index + 1]
        for index, word in enumerate(sync)
        if word == "--reinstall-package"
    } == {"metrics-book", "metrics-book-runner"}


@pytest.mark.parametrize(
    "warehouse", ["bigquery", "snowflake", "duckdb", "future_warehouse"]
)
@pytest.mark.parametrize("checkout", [False, True])
def test_jobs_image_selects_the_warehouse_extra(
    acme: Path, repo_root: Path, warehouse: str, checkout: bool
) -> None:
    project = locate(acme).project
    project = replace(
        project,
        stack=replace(
            project.stack, warehouse=replace(project.stack.warehouse, type=warehouse)
        ),
    )
    workspace = Workspace(project, repo_root if checkout else None)
    images = core_images(workspace)
    extra = warehouse if warehouse in {"bigquery", "snowflake"} else ""
    suffix = f"-{extra}" if extra else ""
    if checkout:
        tag = derive_dev_identity(repo_root).project_name
        assert images.jobs == f"metrics-book-jobs:{tag}{suffix}"
        assert images.api == f"metrics-book-api:{tag}"
    else:
        registry = "ghcr.io/enum-studio"
        assert images.jobs == (
            f"{registry}/metrics-book-jobs{suffix}:{project.stack.core}"
        )
        assert images.api == f"{registry}/metrics-book-api:{project.stack.core}"
    assert images.jobs_extra == extra
    api, jobs = core_build_commands(repo_root, "test_commit", images)
    assert not any("WAREHOUSE_EXTRA" in argument for argument in api)
    if extra:
        index = jobs.index(f"WAREHOUSE_EXTRA={extra}")
        assert jobs[index - 1] == "--build-arg"
    else:
        assert not any("WAREHOUSE_EXTRA" in argument for argument in jobs)


def test_an_explicit_core_reads_its_own_extras(acme: Path, tmp_path: Path) -> None:
    runner = tmp_path / "stack/runner"
    runner.mkdir(parents=True)
    (runner / "pyproject.toml").write_text(
        "[project.optional-dependencies]\nduckdb = []\n"
    )
    assert core_images(Workspace(locate(acme).project, tmp_path)).jobs_extra == "duckdb"


@pytest.mark.parametrize("from_sdist", [False, True])
def test_release_manifest_survives_a_wheel_built_from_the_sdist(
    tmp_path: Path, repo_root: Path, acme: Path, from_sdist: bool
) -> None:
    if from_sdist:
        for arguments in (
            ["--package", "metrics-book", "--sdist"],
            [str(tmp_path / f"metrics_book-{__version__}.tar.gz"), "--wheel"],
        ):
            result = subprocess.run(
                ["uv", "build", *arguments, "--out-dir", str(tmp_path)],
                cwd=repo_root,
                check=False,
                capture_output=True,
            )
            assert result.returncode == 0, result.stderr.decode()
        wheel_path = tmp_path / f"metrics_book-{__version__}-py3-none-any.whl"
    else:
        wheel_path = testkit.wheel().wheel
    with zipfile.ZipFile(wheel_path) as wheel:
        assert (
            wheel.read("metrics_book/dev/runner_pyproject.toml")
            == (repo_root / "stack/runner/pyproject.toml").read_bytes()
        )
        wheel.extractall(tmp_path / "installed")
    script = f"""
import sys
sys.path.insert(0, {str(tmp_path / "installed")!r})
from dataclasses import replace
from metrics_book.dev.images import core_images
from metrics_book.dev.workspace import Workspace, locate
project = locate(__import__('pathlib').Path({str(acme)!r})).project
project = replace(project, stack=replace(project.stack,
    warehouse=replace(project.stack.warehouse, type='bigquery')))
print(core_images(Workspace(project, None)).jobs)
"""
    result = subprocess.run(
        [sys.executable, "-I", "-c", script], check=True, capture_output=True, text=True
    )
    image = f"ghcr.io/enum-studio/metrics-book-jobs-bigquery:{__version__}"
    assert result.stdout.strip() == image


def test_cloud_dependencies_are_optional_and_pinned(repo_root: Path) -> None:
    def extras(relative: str) -> dict[str, list[str]]:
        metadata = tomllib.loads((repo_root / relative).read_text())
        return metadata["project"]["optional-dependencies"]

    assert extras("apps/cli/pyproject.toml") == {
        "bigquery": ["dbt-bigquery==1.12.3"],
        "snowflake": ["dbt-snowflake==1.12.4"],
        "preview": ["playwright==1.66.1"],
    }
    assert extras("stack/runner/pyproject.toml") == {
        "bigquery": [
            "metrics-book[bigquery]",
            "dlt[bigquery]==1.31.0",
            "google-cloud-bigquery==3.47.2",
            "google-cloud-bigquery-storage==2.44.0",
            "pyarrow==26.0.1",
        ],
        "snowflake": [
            "metrics-book[snowflake]",
            "dlt[snowflake]==1.31.0",
            "snowflake-connector-python==4.8.1",
        ],
    }
