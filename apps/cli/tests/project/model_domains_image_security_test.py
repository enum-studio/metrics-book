"""The api image's model_domains stage compiles a restricted project offline and
stops the build on a read the resolver cannot follow (access by domain, security
recheck of fix round 3, L3).

The project is mb init's with the testkit restricted-domain fixture's dbt
project, models and datasets in place. Its jobs image and api stage are built
from the commands `mb build` makes, so the stage runs in the project's real jobs
image with the project's Dockerfiles and their ignore files.
"""

import json
import shutil
import subprocess
from collections.abc import Callable, Iterator
from pathlib import Path
from uuid import uuid4

import pytest
import testkit
from cli_support import resource_prefix
from testkit.cache import CHECKOUT

from metrics_book.dev.images import CoreImages, project_build_commands
from metrics_book.dev.test_resources import owned_arguments
from metrics_book.dev.workspace import locate
from metrics_book.output import codes

FIXTURE = CHECKOUT / "stack/testkit/fixtures/restricted_domains"
PROBE = "transform/models/sales/probe_query_table.sql"
Build = Callable[[Path], tuple[subprocess.CompletedProcess[str], str]]


def _docker(argv: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", *owned_arguments(tuple(argv[1:]))],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture(scope="module")
def built_core(docker_engine: None) -> CoreImages:
    return CoreImages(testkit.core_image("api"), testkit.core_image("jobs"))


@pytest.fixture
def restricted_project(tmp_path: Path) -> Path:
    """mb init's project with the fixture's transform, semantic and domains."""
    root = testkit.project(tmp_path / "acme", "acme")
    for folder in ("transform", "semantic"):
        shutil.rmtree(root / folder)
        shutil.copytree(FIXTURE / folder, root / folder)
    shutil.copy(FIXTURE / "access/domains.yml", root / "access/domains.yml")
    return root


@pytest.fixture
def build_stage(built_core: CoreImages, repo_root: Path) -> Iterator[Build]:
    """Builds a project's jobs image, then its api image's model_domains stage,
    with mb build's commands. Returns the stage's build result and its tag."""
    tags: list[str] = []

    def build(root: Path) -> tuple[subprocess.CompletedProcess[str], str]:
        commit = f"{resource_prefix()}-{uuid4().hex}"
        jobs, api, *_ = project_build_commands(
            locate(root, core=repo_root),
            commit,
            built_core,
            {"anfra": "unused", "cerbos": "unused"},
        )
        assert jobs[jobs.index("--file") + 1].endswith("jobs.Dockerfile")
        assert api[api.index("--file") + 1].endswith("api.Dockerfile")
        built = _docker(jobs, root)
        assert built.returncode == 0, built.stderr[-4000:]
        tags.append(jobs[jobs.index("--tag") + 1])
        stage = api[api.index("--tag") + 1] + "-model-domains"
        command = [*api[:2], "--target", "model_domains", *api[2:]]
        command[command.index("--tag") + 1] = stage
        result = _docker(command, root)
        if result.returncode == 0:
            tags.append(stage)
        return result, stage

    yield build
    if tags:
        subprocess.run(
            ["docker", "image", "rm", "--force", *tags],
            capture_output=True,
            check=False,
        )


def test_a_clean_restricted_project_builds_and_bakes_model_domains(
    restricted_project: Path, build_stage: Build
) -> None:
    result, stage = build_stage(restricted_project)

    assert result.returncode == 0, result.stderr[-4000:]
    shown = _docker(
        [
            "docker",
            "run",
            "--rm",
            "--init",
            "--pids-limit",
            "64",
            "--network",
            "none",
            "--entrypoint",
            "cat",
            stage,
            "/tmp/model_domains/model_domains.json",
        ],
        restricted_project,
    )
    assert shown.returncode == 0, shown.stderr
    catalog = json.loads(shown.stdout)
    assert "people" in json.dumps(catalog)
    # The same stage records what the project's policies read, for the api's
    # decision store: the shipped policies read only the question.
    reads = _docker(
        [
            "docker",
            "run",
            "--rm",
            "--init",
            "--pids-limit",
            "64",
            "--network",
            "none",
            "--entrypoint",
            "cat",
            stage,
            "/tmp/model_domains/policy_reads.json",
        ],
        restricted_project,
    )
    assert reads.returncode == 0, reads.stderr
    assert json.loads(reads.stdout) == {"version": 1, "reads": []}


def test_a_query_table_read_stops_the_build_as_an_unresolved_relation(
    restricted_project: Path, build_stage: Build
) -> None:
    (restricted_project / PROBE).write_text(
        "select * from query_table('marts.pay_lines')\n"
    )

    result, _ = build_stage(restricted_project)

    assert result.returncode != 0
    assert codes.DOMAINS_UNRESOLVED_RELATION in result.stdout + result.stderr
    assert "probe_query_table" in result.stdout + result.stderr
