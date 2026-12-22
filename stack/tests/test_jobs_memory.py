"""jobs and anfra take their limits from the operator's MB_JOBS_* and
MB_ANFRA_*, else from what mb sizing apply wrote, else from the floors that fit an
8 GiB VM: in production and under `mb dev up`, which passes its own
environment to Compose."""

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
from testkit.compose_memory import (
    ANFRA_CPUS,
    ANFRA_MEMORY,
    API_CPUS,
    API_MEMORY,
    CERBOS_CPUS,
    JOBS_CPUS,
    JOBS_MEMORY,
    POSTGRES_CPUS,
    POSTGRES_MEMORY,
    memory_mib,
)

ROOT = COMPOSE_FILE.parents[1]
GIB = 2**30
SIZED = {
    "MB_HOST_JOBS_MEMORY": "19000m",
    "MB_HOST_JOBS_CPUS": "10",
    "MB_HOST_ANFRA_MEMORY": "6000m",
    "MB_HOST_ANFRA_CPUS": "3",
    "MB_HOST_API_CPUS": "2",
    "MB_HOST_API_MEMORY": "1880m",
    "MB_HOST_API_QUERY_SLOTS": "6",
    "MB_HOST_ANFRA_PROCESSES": "3",
    "MB_HOST_POSTGRES_CPUS": "2",
    "MB_HOST_CERBOS_CPUS": "2",
    "MB_HOST_POSTGRES_MEMORY": "4096m",
    "MB_HOST_POSTGRES_SHM_SIZE": "1024m",
    "MB_HOST_POSTGRES_SHARED_BUFFERS": "1024MB",
    "MB_HOST_POSTGRES_EFFECTIVE_CACHE_SIZE": "3072MB",
    "MB_HOST_POSTGRES_MAINTENANCE_WORK_MEM": "256MB",
    "MB_HOST_POSTGRES_WORK_MEM": "113MB",
}
POSTGRES_SIZED = (
    "shared_buffers=1024MB",
    "effective_cache_size=3072MB",
    "maintenance_work_mem=256MB",
    "work_mem=113MB",
)
POSTGRES_DEFAULTS = (
    "shared_buffers=128MB",
    "effective_cache_size=4GB",
    "maintenance_work_mem=64MB",
    "work_mem=4MB",
)


def services_of(path: Path) -> dict:
    return yaml.safe_load(path.read_text())["services"]


def limits(services: dict, name: str) -> tuple[int, float]:
    limit = services[name]["deploy"]["resources"]["limits"]
    return int(limit["memory"]), float(limit["cpus"])


@pytest.mark.parametrize(
    ("variables", "jobs", "anfra", "api_cpus"),
    [
        ({}, (2560 * 2**20, 2.0), (2 * GIB, 2.0), 1.0),
        (SIZED, (19000 * 2**20, 10.0), (6000 * 2**20, 3.0), 2.0),
        (
            {
                **SIZED,
                "MB_JOBS_MEMORY": "6g",
                "MB_ANFRA_CPUS": "1",
                "MB_API_CPUS": "1.5",
            },
            (6 * GIB, 10.0),
            (6000 * 2**20, 1.0),
            1.5,
        ),
    ],
    ids=["unsized", "sized", "overridden"],
)
def test_sizing_sets_only_the_requested_container_limits(
    variables: dict[str, str],
    jobs: tuple[int, float],
    anfra: tuple[int, float],
    api_cpus: float,
) -> None:
    result = compose_config({**MB_BUILT_IMAGES, **variables})
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    assert limits(services, "jobs") == jobs
    assert limits(services, "anfra") == anfra
    baseline = json.loads(compose_config(MB_BUILT_IMAGES).stdout)["services"]
    sized = bool(variables)
    assert limits(services, "api") == (
        (1880 if sized else 512) * 2**20,
        api_cpus,
    )
    slots = services["api"]["environment"]["ANFRA_QUERIES_IN_FLIGHT"]
    assert slots == ("6" if sized else "")
    # anfra's replicas and the api's count of them come from one variable.
    processes = 3 if sized else 1
    assert services["anfra"]["deploy"]["replicas"] == processes
    assert services["api"]["environment"]["ANFRA_PROCESSES"] == str(processes)
    assert services["anfra"]["labels"]["io.metricsbook.processes"] == str(processes)
    # serve_init splits anfra's memory between its processes.
    serve_init = services["serve_init"]["environment"]
    assert serve_init["ANFRA_PROCESSES"] == str(processes)
    assert memory_mib(serve_init["ANFRA_MEMORY"]) * 2**20 == anfra[0]
    assert limits(services, "postgres") == (
        (4096 if sized else 1024) * 2**20,
        (2.0 if sized else 1.0),
    )
    assert limits(services, "cerbos")[1] == (2.0 if sized else 0.5)
    # Postgres's memory settings and /dev/shm follow its sized limit; unsized,
    # each is Postgres's own default and /dev/shm Docker's old 256 MiB.
    postgres = services["postgres"]
    assert set(POSTGRES_SIZED if sized else POSTGRES_DEFAULTS) <= set(
        postgres["command"]
    )
    assert int(postgres["shm_size"]) == (1024 if sized else 256) * 2**20
    # Weights, reservations and every other setting are fixed.
    for name in ("jobs", "anfra", "api", "postgres", "cerbos"):
        for found in (services, baseline):
            del found[name]["deploy"]["resources"]["limits"]
    services["api"]["environment"]["ANFRA_QUERIES_IN_FLIGHT"] = ""
    services["api"]["environment"]["ANFRA_PROCESSES"] = "1"
    services["anfra"]["deploy"]["replicas"] = 1
    services["anfra"]["labels"]["io.metricsbook.processes"] = "1"
    for key in ("command", "shm_size"):
        services["postgres"][key] = baseline["postgres"][key]
    for name in ("ANFRA_MEMORY", "ANFRA_PROCESSES"):
        serve_init[name] = baseline["serve_init"]["environment"][name]
    assert services == baseline


@pytest.mark.parametrize(
    "variables", [None, "MB_JOBS_MEMORY=6g\n"], ids=["unset", "6g"]
)
def test_the_dev_overlay_takes_the_limits_from_env_files(
    tmp_path: Path, variables: str | None
) -> None:
    """`mb dev up` hands Compose its own host env file over a fixed --file list,
    after the developer's, whose MB_JOBS_MEMORY still wins."""
    env_file = tmp_path / "dev.env"
    env_file.write_text(variables or "")
    host_file = tmp_path / "host.env"
    host_file.write_text("".join(f"{name}={value}\n" for name, value in SIZED.items()))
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
            *("--env-file", str(host_file)),
            *("-f", str(COMPOSE_FILE), "-f", str(DEV_OVERLAY)),
            *("--profile", "restarts_only", "config", "--format", "json"),
        ],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    assert limits(services, "jobs") == (
        6 * GIB if variables else 19000 * 2**20,
        10.0,
    )
    assert limits(services, "anfra") == (6000 * 2**20, 3.0)
    assert limits(services, "api") == (1880 * 2**20, 2.0)
    assert services["api"]["environment"]["ANFRA_QUERIES_IN_FLIGHT"] == "6"


def test_every_shipped_compose_file_sizes_the_same_services() -> None:
    """A different floor, or a literal, would split the limit between files."""
    for path in (
        COMPOSE_FILE,
        ROOT / "examples/ecommerce/compose.yml",
        ROOT / "apps/cli/src/metrics_book/assets/compose.yml",
    ):
        services = yaml.safe_load(path.read_text())["services"]
        api = services["api"]["deploy"]["resources"]["limits"]
        assert (api["memory"], api["cpus"]) == (API_MEMORY, API_CPUS), path
        assert (
            services["api"]["environment"]["ANFRA_QUERIES_IN_FLIGHT"]
            == "${MB_HOST_API_QUERY_SLOTS:-}"
        ), path
        assert (
            services["api"]["environment"]["ANFRA_PROCESSES"]
            == services["anfra"]["deploy"]["replicas"]
            == "${MB_HOST_ANFRA_PROCESSES:-1}"
        ), path
        for name, cpus in (("postgres", POSTGRES_CPUS), ("cerbos", CERBOS_CPUS)):
            assert services[name]["deploy"]["resources"]["limits"]["cpus"] == cpus
        postgres = services["postgres"]
        assert postgres["deploy"]["resources"]["limits"]["memory"] == POSTGRES_MEMORY
        assert postgres["shm_size"] == "${MB_HOST_POSTGRES_SHM_SIZE:-256m}", path
        assert postgres["command"] == services_of(COMPOSE_FILE)["postgres"]["command"]
        jobs = services["jobs"]["deploy"]["resources"]["limits"]
        anfra = services["anfra"]["deploy"]["resources"]["limits"]
        assert (jobs["memory"], jobs["cpus"]) == (JOBS_MEMORY, JOBS_CPUS), path
        assert (anfra["memory"], anfra["cpus"]) == (ANFRA_MEMORY, ANFRA_CPUS), path


@pytest.mark.parametrize(
    "value", ["${MB_API_MEMORY:-2g}", "${MB_JOBS_MEMORY}", "${MB_JOBS_MEMORY:-2560m}"]
)
def test_the_memory_helper_resolves_only_the_sized_floors(value: str) -> None:
    with pytest.raises(ValueError):
        memory_mib(value)
    assert memory_mib(JOBS_MEMORY) == 2560
    assert memory_mib(ANFRA_MEMORY) == 2048
