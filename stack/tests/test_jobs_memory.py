"""An operator sizes the jobs container with MB_JOBS_MEMORY, in production and
under `mb dev up`, which passes its own environment to Compose."""

import json
import os
import re
import subprocess
from pathlib import Path

import pytest
import yaml
from compose_security_test import (
    COMPOSE_FILE,
    DEV_OVERLAY,
    MB_BUILT_IMAGES,
    MONITORING_CREDENTIALS,
    compose_config,
)
from testkit.compose_memory import JOBS_MEMORY, memory_mib

ROOT = COMPOSE_FILE.parents[1]


@pytest.mark.parametrize(
    ("variables", "memory"),
    [({}, 2560 * 2**20), ({"MB_JOBS_MEMORY": "6g"}, 6 * 2**30)],
    ids=["default", "6g"],
)
def test_mb_jobs_memory_sets_the_jobs_limit_and_nothing_else(
    variables: dict[str, str], memory: int
) -> None:
    result = compose_config({**MB_BUILT_IMAGES, **variables})
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    limits = services["jobs"]["deploy"]["resources"]["limits"]
    assert int(limits["memory"]) == memory
    baseline = json.loads(compose_config(MB_BUILT_IMAGES).stdout)["services"]
    del services["jobs"]["deploy"], baseline["jobs"]["deploy"]
    assert services == baseline


@pytest.mark.parametrize(
    "variables", [None, "MB_JOBS_MEMORY=6g\n"], ids=["unset", "6g"]
)
def test_the_dev_overlay_takes_the_jobs_limit_from_an_env_file(
    tmp_path: Path, variables: str | None
) -> None:
    """`mb dev up` hands its environment to Compose over a fixed --file list."""
    env_file = tmp_path / "dev.env"
    env_file.write_text(variables or "")
    env = {
        name: value for name, value in os.environ.items() if name in {"PATH", "HOME"}
    }
    env |= {name: v for name, v in os.environ.items() if name.startswith("DOCKER_")}
    env |= MB_BUILT_IMAGES | MONITORING_CREDENTIALS
    # `mb dev up` sets each `:?` name of the overlay; any value will do here.
    env |= dict.fromkeys(
        re.findall(r"\$\{(\w+):\?", DEV_OVERLAY.read_text()), "10.254.254"
    )
    env["MB_API_PORT"] = "31234"
    result = subprocess.run(
        [
            *("docker", "compose", "--env-file", str(env_file)),
            *("-f", str(COMPOSE_FILE), "-f", str(DEV_OVERLAY)),
            *("--profile", "restarts_only", "config", "--format", "json"),
        ],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    limits = json.loads(result.stdout)["services"]["jobs"]["deploy"]["resources"]
    assert int(limits["limits"]["memory"]) == (6 * 2**30 if variables else 2560 * 2**20)


def test_every_shipped_compose_file_sets_the_jobs_limit_to_the_same_expression() -> (
    None
):
    """A different default, or a literal, would split the limit between files."""
    for path in (
        COMPOSE_FILE,
        ROOT / "examples/ecommerce/compose.yml",
        ROOT / "apps/cli/src/metrics_book/assets/compose.yml",
    ):
        jobs = yaml.safe_load(path.read_text())["services"]["jobs"]
        limit = jobs["deploy"]["resources"]["limits"]["memory"]
        assert limit == JOBS_MEMORY, path


@pytest.mark.parametrize(
    "value", ["${MB_API_MEMORY:-2g}", "${MB_JOBS_MEMORY}", "${MB_JOBS_MEMORY:-${X}m}"]
)
def test_the_memory_helper_resolves_only_the_jobs_default(value: str) -> None:
    with pytest.raises(ValueError):
        memory_mib(value)
    assert memory_mib(JOBS_MEMORY) == 2560
