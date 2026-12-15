"""A restricted project's models are compiled offline in its jobs image, and its api
image's model_domains stage stops the build on a read the resolver cannot follow
(access by domain, security recheck of fix round 3, L3).

Docker keeps the compile between builds, so each change that could open a
restricted model is also built on a warm cache: the answer is always this commit's.

The project is mb init's with the testkit restricted-domain fixture's dbt
project, models and datasets in place. Its jobs image and api stage are built
from the commands `mb build` makes, so the stage runs in the project's real jobs
image with the project's Dockerfiles and their ignore files.
"""

import json
import re
import shutil
import subprocess
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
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
DOMAINS = "access/domains.yml"
# The slow steps of jobs.Dockerfile, by what only their own progress line holds. The
# parse is a heredoc, which Docker shows by its stage.
PACKAGES = "metrics_book.dbt_packages"
PARSE = "[parsed_models "
COMPILE = "image_dbt compile"
PIP = "checks.python_packages"


@dataclass(frozen=True)
class Built:
    commit: str
    jobs: str
    jobs_output: str
    stage: str
    result: subprocess.CompletedProcess[str]
    api_command: list[str]

    @property
    def output(self) -> str:
        return self.result.stdout + self.result.stderr


Build = Callable[[Path], Built]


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
    # mb init's empty reports folder, which the api image copies.
    (root / "semantic/apps").mkdir()
    return root


@pytest.fixture
def build_stage(built_core: CoreImages, repo_root: Path) -> Iterator[Build]:
    """Builds a project's jobs image, then its api image's model_domains stage,
    with mb build's commands, each time as a new commit."""
    tags: list[str] = []

    def build(root: Path) -> Built:
        commit = f"{resource_prefix()}-{uuid4().hex}"
        jobs, api, *_ = project_build_commands(
            locate(root, core=repo_root),
            commit,
            built_core,
            {"anfra": "unused", "cerbos": "unused"},
        )
        assert jobs[jobs.index("--file") + 1].endswith("jobs.Dockerfile")
        assert api[api.index("--file") + 1].endswith("api.Dockerfile")
        built = _docker([*jobs[:2], "--progress=plain", *jobs[2:]], root)
        assert built.returncode == 0, built.stderr[-4000:]
        tags.append(jobs[jobs.index("--tag") + 1])
        stage = api[api.index("--tag") + 1] + "-model-domains"
        command = [*api[:2], "--target", "model_domains", *api[2:]]
        command[command.index("--tag") + 1] = stage
        result = _docker(command, root)
        if result.returncode == 0:
            tags.append(stage)
        return Built(
            commit,
            jobs[jobs.index("--tag") + 1],
            built.stderr,
            stage,
            result,
            api,
        )

    yield build
    if tags:
        subprocess.run(
            ["docker", "image", "rm", "--force", *tags],
            capture_output=True,
            check=False,
        )


def _run(image: str, *command: str) -> str:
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
            command[0],
            image,
            *command[1:],
        ],
        CHECKOUT,
    )
    assert shown.returncode == 0, shown.stderr
    return shown.stdout


def _map(built: Built) -> Any:
    assert built.result.returncode == 0, built.output[-4000:]
    return json.loads(_run(built.stage, "cat", "/tmp/model_domains/model_domains.json"))


def _kept(output: str, step: str) -> bool:
    """Whether Docker took the step from its cache, from a build's plain progress.
    A step that ran has output or took time. Docker can list one step twice, so
    every line of it counts, and it is one or the other."""
    numbers = {
        match[1]
        for match in re.finditer(r"^#(\d+) \[.+?\] .+$", output, re.M)
        if step in match[0]
    }
    shown = [line for line in output.splitlines() if line.split(" ")[0][1:] in numbers]
    kept = any(line.endswith(" CACHED") for line in shown)
    ran = any(re.match(r"#\d+ (\d+\.\d+ |DONE (?!0\.[0-4]s))", line) for line in shown)
    assert kept != ran, (step, shown)
    return kept


def test_a_clean_restricted_project_builds_and_bakes_model_domains(
    restricted_project: Path, build_stage: Build
) -> None:
    built = build_stage(restricted_project)

    assert "people" in json.dumps(_map(built))
    # The same stage records what the project's policies read, for the api's
    # decision store: the shipped policies read only the question.
    reads = _run(built.stage, "cat", "/tmp/model_domains/policy_reads.json")
    assert json.loads(reads) == {"version": 1, "reads": []}


def test_a_query_table_read_stops_the_build_as_an_unresolved_relation(
    restricted_project: Path, build_stage: Build
) -> None:
    (restricted_project / PROBE).write_text(
        "select * from query_table('marts.pay_lines')\n"
    )

    built = build_stage(restricted_project)

    assert built.result.returncode != 0
    assert codes.DOMAINS_UNRESOLVED_RELATION in built.output
    assert "probe_query_table" in built.output


def _replace(root: Path, name: str, old: str, new: str) -> None:
    text = (root / name).read_text()
    assert old in text
    (root / name).write_text(text.replace(old, new, 1))


@pytest.mark.parametrize(
    "name, old, new, kept",
    [
        pytest.param(
            "transform/models/sales/fct_orders.sql",
            "source('shop', 'orders')",
            "ref('fct_pay')",
            False,
            id="model",
        ),
        pytest.param(
            "transform/models/sources.yml",
            "    schema: shop\n",
            "    schema: shop\n    config:\n      meta:\n        domain: people\n",
            False,
            id="source",
        ),
        pytest.param(
            "semantic/orders.model.aml",
            "marts.fct_orders",
            "marts.pay_lines",
            True,
            id="dataset",
        ),
    ],
)
def test_a_change_that_exposes_a_restricted_model_is_refused_on_a_warm_cache(
    restricted_project: Path,
    build_stage: Build,
    name: str,
    old: str,
    new: str,
    kept: bool,
) -> None:
    assert _map(build_stage(restricted_project))["nodes"]["dbt_model:fct_orders"] == []
    _replace(restricted_project, name, old, new)
    if not kept:
        # Docker still holds the compile of the last run's same bytes, so each run
        # writes bytes of its own.
        comment = "--" if name.endswith(".sql") else "#"
        with (restricted_project / name).open("a") as file:
            file.write(f"\n{comment} {uuid4()}\n")

    built = build_stage(restricted_project)

    assert built.result.returncode != 0
    assert codes.DOMAINS_RESTRICTED_EXPOSED in built.output
    assert "dataset sales exposes orders" in built.output
    assert _kept(built.jobs_output, COMPILE) is kept


def test_a_domain_closed_on_a_warm_cache_is_closed_in_the_image(
    restricted_project: Path, build_stage: Build
) -> None:
    """The first restricted domain makes the compile needed; a later one does not
    change the compile, and the map still follows the file."""
    _replace(restricted_project, DOMAINS, "    restricted: true\n", "")
    open_map = _map(build_stage(restricted_project))
    assert open_map["nodes"]["dbt_model:fct_cost"] == []

    _replace(
        restricted_project,
        DOMAINS,
        "hr@example.com\n",
        "hr@example.com\n    restricted: true\n",
    )
    closed = _map(build_stage(restricted_project))
    assert closed["domains"]["people"] == {"restricted": True}
    assert closed["nodes"]["dbt_model:fct_cost"] == ["people"]

    _replace(
        restricted_project,
        DOMAINS,
        "sales@example.com\n",
        "sales@example.com\n    restricted: true\n",
    )
    both = build_stage(restricted_project)
    assert _map(both)["domains"]["sales"] == {"restricted": True}
    assert _kept(both.jobs_output, COMPILE)


def test_a_page_only_commit_keeps_every_slow_step_and_carries_its_own_commit(
    restricted_project: Path, build_stage: Build
) -> None:
    first = build_stage(restricted_project)
    (restricted_project / "pages/overview.yml").write_text(
        "page: Overview\nsections:\n  - blocks:\n      - prose: {text: Hello.}\n"
    )

    second = build_stage(restricted_project)

    for step in (PACKAGES, PARSE, COMPILE, PIP):
        assert _kept(second.jobs_output, step), step
    assert _map(second) == _map(first)
    # The images themselves: this commit's values, and the owners and modes they
    # had when each step ran for every commit.
    api = second.api_command[second.api_command.index("--tag") + 1]
    whole = _docker(second.api_command, restricted_project)
    assert whole.returncode == 0, whole.stderr[-4000:]
    try:
        for image in (second.jobs, api):
            shown = _docker(
                ["docker", "image", "inspect", "--format={{json .Config.Env}}", image],
                restricted_project,
            )
            env = dict(each.split("=", 1) for each in json.loads(shown.stdout))
            assert env["GIT_SHA"] == second.commit
            assert env["PROJECT_ROOT"] == "/project"
            assert (env["MB_SYNC_ENABLED"], env["SYNC_DEFINITION_DIGEST"]) == ("0", "")
            assert env["MB_SECRETS_PROVIDER"]

        def mode(name: str) -> str:
            return f"{(restricted_project / name).stat().st_mode & 0o777:o}"

        files = {
            second.jobs: {
                "/project/pages/overview.yml": "0:0 644",
                "/project/access/domains.yml": "0:0 644",
                "/project/secret_names/jobs": "0:0 644",
                "/project/catalog/quality.json": "0:0 644",
                "/project/catalog/compiled_manifest.json": "0:0 644",
                # A folder COPY names as its target gets 755, whatever the host's has.
                "/project/transform": "1000:1000 755",
                "/project/transform/dbt_project.yml": "1000:1000 "
                + mode("transform/dbt_project.yml"),
                "/project/transform/target/manifest.json": "1000:1000 644",
            },
            api: {
                "/project/catalog/model_domains.json": "0:0 644",
                "/project/catalog/policy_reads.json": "0:0 644",
                "/project/catalog/pages.json": "0:0 644",
            },
        }
        for image, expected in files.items():
            listed = _run(image, "stat", "--format=%n %u:%g %a", *expected)
            assert listed.splitlines() == [f"{k} {v}" for k, v in expected.items()]
        assert "Overview" in _run(api, "cat", "/project/catalog/pages.json")
    finally:
        _docker(["docker", "image", "rm", "--force", api], restricted_project)
