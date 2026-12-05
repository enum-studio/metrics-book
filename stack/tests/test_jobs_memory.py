"""An operator sizes the jobs container with MB_JOBS_MEMORY, in production and
under `mb dev up`, which passes its own environment to Compose."""

import json

import pytest
import yaml
from compose_security_test import DEV_OVERLAY, MB_BUILT_IMAGES, compose_config

from metrics_book.dev.process import SubprocessExecutor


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


def test_mb_dev_up_passes_mb_jobs_memory_to_compose(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    jobs = yaml.safe_load(DEV_OVERLAY.read_text())["services"]["jobs"]
    assert "deploy" not in jobs and "mem_limit" not in jobs
    monkeypatch.setenv("MB_JOBS_MEMORY", "6g")
    assert SubprocessExecutor.environment({})["MB_JOBS_MEMORY"] == "6g"
