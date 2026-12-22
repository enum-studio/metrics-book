"""The stack's outer wall: networks, ports, container hardening, pinned images.

Most tests read the stack the way Docker Compose resolves it
(`docker compose config --format json`), interpolation and defaults included,
so it sees what `docker compose up` would run rather than the YAML as typed.
A failure here means a boundary opened: fix the compose file, never the test
(rule 13 in the spec).

The stack needs Docker Engine 28 or newer.
"""

import json
import os
import re
import subprocess
from collections.abc import Mapping, Sequence
from contextlib import ExitStack
from pathlib import Path, PurePosixPath
from types import ModuleType
from typing import Any
from uuid import uuid4

import pytest
import testkit
import yaml
from image_pins_security_test import (
    FROM_FIELD,
    STAGE_CHOICES,
    STAGE_VARIABLES,
    instructions,
    read_dockerfile,
    unquote,
    words,
)
from testkit.postgres import create_private_network, docker

from metrics_book.dev.test_resources import resource_labels
from metrics_book.project import WarehouseConfig, load_project
from metrics_book.secrets import load_manifest
from metrics_book_runner.warehouses import load_warehouse

COMPOSE_FILE = Path(__file__).resolve().parents[1] / "compose.yml"
CERBOS_CONFIG = COMPOSE_FILE.parent / "cerbos" / "config.yaml"
DEV_OVERLAY = COMPOSE_FILE.parent / "dev" / "compose.dev.yml"

# `mb build` sets these; dummy names stand in so the test needs no images.
MB_BUILT_IMAGES = {
    "MB_API_IMAGE": "test-project-api:dummy",
    "MB_JOBS_IMAGE": "test-project-jobs:dummy",
    "MB_ANFRA_IMAGE": "test-project-anfra:dummy",
    "MB_CERBOS_IMAGE": "test-project-cerbos:dummy",
}
MONITORING_CREDENTIALS = {
    "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
    "VICTORIAMETRICS_ADMIN_KEY": "synthetic-admin-key",
}
IMAGE_VARIABLE_BY_SERVICE = {
    "api": "MB_API_IMAGE",
    "jobs": "MB_JOBS_IMAGE",
    "serve_init": "MB_JOBS_IMAGE",
    "restore": "MB_JOBS_IMAGE",
    "anfra": "MB_ANFRA_IMAGE",
    "cerbos": "MB_CERBOS_IMAGE",
}

NETWORKS_BY_SERVICE = {
    "api": {"edge", "app", "query", "monitoring", "report_preview"},
    "postgres": {"app", "data", "warehouse"},
    "anfra": {"query", "warehouse"},
    "cerbos": {"app"},
    "serve_init": {"data"},
    "restore": {"data", "restore_sandbox"},
    "restore_sandbox": {"restore_sandbox"},
    "jobs": {"data", "egress", "monitoring_ingest", "report_preview"},
    "victoriametrics": {"monitoring", "monitoring_ingest"},
    "vmalert": {"monitoring"},
    "alertmanager": {"monitoring", "monitoring_egress"},
    "node_exporter": {"monitoring"},
    "postgres_exporter": {"monitoring", "app"},
    "gatus": {"monitoring", "monitoring_ingest"},
}
INTERNAL_NETWORKS = {
    "app",
    "query",
    "data",
    "warehouse",
    "monitoring",
    "monitoring_ingest",
    "report_preview",
    "restore_sandbox",
}
NETWORKS_WITH_A_ROUTE_OUT = {"edge", "egress", "monitoring_egress"}
MEMBERS_BY_NETWORK_WITH_A_ROUTE_OUT = {
    "edge": {"api"},
    "egress": {"jobs"},
    "monitoring_egress": {"alertmanager"},
}
SERVICES_WITH_NO_ROUTE_OUT = {
    "anfra",
    "cerbos",
    "postgres",
    "restore",
    "restore_sandbox",
}

# The official postgres entrypoint starts as root, chowns its data directory
# and drops uid; root init needs KILL to forward shutdown signals afterwards.
POSTGRES_CAPABILITIES = {"CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "KILL"}
WRITABLE_ROOT_SERVICES = {"postgres"}
STARTS_AS_ROOT_SERVICES = {"postgres", "jobs", "serve_init"}
ONE_SHOT_SERVICES = {"serve_init"}

# Names that hold a credential: compose.yml may pass one through, never set it.
SECRET_NAME = re.compile(r"(PASSWORD|SECRET|TOKEN|_KEY|DATABASE_URL)$")
DIGEST_PINNED = re.compile(r"@sha256:[0-9a-f]{64}$")
# The dbt packages stage of jobs.Dockerfile, as BuildKit reads it: the one
# line declaring its image, the one stage running it, and its one way out.
DBT_PACKAGES_ARG = "ARG DBT_PACKAGES_IMAGE"
DBT_PACKAGES_STAGE = (
    "FROM --platform=$BUILDPLATFORM ${DBT_PACKAGES_IMAGE} AS dbt_packages"
)
DBT_PACKAGES_EXIT = (
    "COPY --from=dbt_packages --chown=1000:1000 "
    "/project/transform/dbt_packages /project/transform/dbt_packages"
)
# The image arguments a jobs.Dockerfile stage may run on; mb build sets each.
JOBS_IMAGE_ARGUMENTS = {"${BASE_IMAGE}", "${DBT_PACKAGES_IMAGE}"}
# A numeric uid and gid, neither of them root's 0.
NON_ROOT_USER = re.compile(r"^[1-9][0-9]*:[1-9][0-9]*$")
# The upstream images `mb build` layers a project's files onto, named in
# compose.yml's x-base-images.
BASE_IMAGES = {
    name: re.compile(rf"^{re.escape(repository)}:\d+\.\d+\.\d+@sha256:[0-9a-f]{{64}}$")
    for name, repository in {
        "anfra": "ghcr.io/holistics/anfra",
        "cerbos": "ghcr.io/cerbos/cerbos",
    }.items()
}


def compose_config(
    image_variables: Mapping[str, str], overlays: Sequence[Path] = ()
) -> subprocess.CompletedProcess[str]:
    # A bare environment: nothing from the developer's shell (an MB_API_BIND, a
    # real password) can change what the test sees.
    env = {
        name: value for name, value in os.environ.items() if name in {"PATH", "HOME"}
    }
    env |= {
        name: value for name, value in os.environ.items() if name.startswith("DOCKER_")
    }
    env |= image_variables
    env |= MONITORING_CREDENTIALS
    return subprocess.run(
        [
            "docker",
            "compose",
            "--env-file",
            "/dev/null",
            "-f",
            str(COMPOSE_FILE),
            *(option for overlay in overlays for option in ("-f", str(overlay))),
            "--profile",
            "restarts_only",
            "config",
            "--format",
            "json",
        ],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture(scope="module")
def stack() -> dict[str, Any]:
    result = compose_config(MB_BUILT_IMAGES)
    assert result.returncode == 0, result.stderr
    config: dict[str, Any] = json.loads(result.stdout)
    return config


@pytest.fixture(scope="module")
def services(stack: dict[str, Any]) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = stack["services"]
    assert set(found) == set(NETWORKS_BY_SERVICE)
    return found


def test_database_hosts_have_no_project_default() -> None:
    for path in (
        COMPOSE_FILE,
        COMPOSE_FILE.parents[1] / "apps/cli/src/metrics_book/assets/compose.yml",
        COMPOSE_FILE.parents[1] / "examples/ecommerce/compose.yml",
    ):
        environment = yaml.safe_load(path.read_text())["services"]["api"]["environment"]
        assert "DATABASE_ALLOWED_HOSTS" in environment
        assert environment["DATABASE_ALLOWED_HOSTS"] is None


@pytest.mark.parametrize("allowed", [None, "postgres,db.example"])
def test_database_hosts_are_an_operator_passthrough(allowed: str | None) -> None:
    variables = dict(MB_BUILT_IMAGES)
    if allowed is not None:
        variables["DATABASE_ALLOWED_HOSTS"] = allowed
    result = compose_config(variables)
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    assert services["api"]["environment"].get("DATABASE_ALLOWED_HOSTS") == allowed
    assert all(
        "DATABASE_ALLOWED_HOSTS" not in service.get("environment", {})
        for name, service in services.items()
        if name != "api"
    )


@pytest.mark.parametrize("engine", [None, "ts", ""])
def test_anfras_engine_is_the_images_until_the_operator_sets_one(
    engine: str | None,
) -> None:
    # Unset, the name must be absent: an empty value hides the image's, so the
    # api is told that too and refuses to start.
    setting = "ANFRA_NODE_ENV_ANFRA_AML_ENGINE"
    variables = {**MB_BUILT_IMAGES, **({} if engine is None else {setting: engine})}
    result = compose_config(variables)
    assert result.returncode == 0, result.stderr
    services = json.loads(result.stdout)["services"]
    assert services["anfra"]["environment"].get(setting) == engine
    # The api is told, so it serves nothing the other engine compiled.
    told = services["api"]["environment"]["ANFRA_AML_ENGINE"]
    assert told == ("rust" if engine is None else engine)


def test_only_api_publishes_a_port(services: dict[str, dict[str, Any]]) -> None:
    publishing = {name for name, service in services.items() if service.get("ports")}
    assert publishing == {"api"}

    (port,) = services["api"]["ports"]
    assert port["target"] == 3000
    assert port["published"] == "3000"
    # Loopback by default: the reverse proxy on the VM is the public door.
    assert port["host_ip"] == "127.0.0.1"


def test_postgres_omits_sql_from_error_details_on_every_start(
    services: dict[str, dict[str, Any]],
) -> None:
    command = services["postgres"]["command"]
    assert not any(
        argument.split("=", 1)[0] in {"log_statement", "log_min_duration_statement"}
        for argument in command
    )
    assert command == [
        "postgres",
        "-c",
        "jit=off",
        "-c",
        "shared_buffers=${MB_HOST_POSTGRES_SHARED_BUFFERS:-128MB}",
        "-c",
        "effective_cache_size=${MB_HOST_POSTGRES_EFFECTIVE_CACHE_SIZE:-4GB}",
        "-c",
        "maintenance_work_mem=${MB_HOST_POSTGRES_MAINTENANCE_WORK_MEM:-64MB}",
        "-c",
        "work_mem=${MB_HOST_POSTGRES_WORK_MEM:-4MB}",
        "-c",
        "log_error_verbosity=terse",
        "-c",
        "log_min_error_statement=panic",
        "-c",
        "shared_preload_libraries=pg_stat_statements",
        "-c",
        "pg_stat_statements.track_utility=off",
        "-c",
        "autovacuum_naptime=15s",
        "-c",
        "hba_file=/docker-entrypoint-initdb.d/pg_hba.conf",
    ]


def test_no_service_exposes_a_port_to_the_host_by_another_route(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        assert service.get("network_mode") is None, name
        assert service.get("pid") is None, name
        assert service.get("ipc") is None, name


def test_only_declared_services_join_networks_with_a_route_out() -> None:
    declared = yaml.safe_load(COMPOSE_FILE.read_text())
    services = declared["services"]
    for name, service in services.items():
        assert "network_mode" not in service, name
        assert "extends" not in service, name
        assert service.get("networks"), name
    outbound = {
        name
        for name, network in declared["networks"].items()
        if not (network or {}).get("internal")
    }
    assert outbound == NETWORKS_WITH_A_ROUTE_OUT
    assert {
        network: {
            name
            for name, service in services.items()
            if network in service.get("networks", [])
        }
        for network in outbound
    } == MEMBERS_BY_NETWORK_WITH_A_ROUTE_OUT


def test_internal_networks_are_internal(stack: dict[str, Any]) -> None:
    # Compose leaves out a network no service joins, and monitoring has none
    # until the monitoring stack lands, so its declaration is read as written.
    declared: dict[str, Any] = yaml.safe_load(COMPOSE_FILE.read_text())["networks"]
    assert set(declared) == INTERNAL_NETWORKS | NETWORKS_WITH_A_ROUTE_OUT
    for name in INTERNAL_NETWORKS:
        assert declared[name]["internal"] is True, name
    for name in NETWORKS_WITH_A_ROUTE_OUT:
        assert not (declared[name] or {}).get("internal"), name

    for name, network in stack["networks"].items():
        assert bool(network.get("internal")) == (name in INTERNAL_NETWORKS), name


def test_each_service_is_on_exactly_its_networks(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        assert set(service.get("networks", {})) == NETWORKS_BY_SERVICE[name], name


def test_anfra_cerbos_and_postgres_have_no_route_out(
    services: dict[str, dict[str, Any]],
) -> None:
    for name in SERVICES_WITH_NO_ROUTE_OUT:
        assert (
            not set(services[name].get("networks", {})) & NETWORKS_WITH_A_ROUTE_OUT
        ), name


def test_anfra_shares_query_with_the_api_alone_and_warehouse_with_postgres_alone(
    stack: dict[str, Any], services: dict[str, dict[str, Any]]
) -> None:
    # The api is the one caller of anfra. warehouse is anfra's route to a
    # postgres warehouse, which it logs in to as warehouse_reader.
    def members(network: str) -> set[str]:
        return {
            name
            for name, service in services.items()
            if network in service.get("networks", {})
        }

    assert set(services["anfra"]["networks"]) == {"query", "warehouse"}
    assert members("query") == {"api", "anfra"}
    assert members("warehouse") == {"anfra", "postgres"}
    assert stack["networks"]["warehouse"]["internal"] is True


def test_no_service_mounts_the_docker_socket(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        for mount in service.get("volumes", []):
            assert "docker.sock" not in str(mount.get("source", "")), name
            assert "docker.sock" not in str(mount.get("target", "")), name


def test_node_exporter_uses_only_fixed_provisioned_bind_sources(tmp_path: Path) -> None:
    declared = yaml.safe_load(COMPOSE_FILE.read_text())["services"]["node_exporter"]
    binds = [mount for mount in declared["volumes"] if mount["type"] == "bind"]
    assert binds
    assert {mount["source"] for mount in binds} == {
        "./monitoring/filesystem",
        "${MB_TEXTFILES_PATH:-./monitoring/textfiles}",
    }
    project = load_project(
        testkit.project(tmp_path / "fixed_monitoring", "fixed_monitoring")
    )
    generated = yaml.safe_load((project.root / "compose.yml").read_text())
    for root, service in (
        (COMPOSE_FILE.parent, declared),
        (project.root, generated["services"]["node_exporter"]),
    ):
        for mount in service["volumes"]:
            source = mount["source"]
            if mount["target"] == "/textfiles":
                assert source.startswith("${MB_TEXTFILES_PATH:-./")
                source = source.removeprefix("${MB_TEXTFILES_PATH:-").removesuffix("}")
            assert (root / source).is_dir()
            assert mount["read_only"] is True
            assert mount["bind"]["create_host_path"] is False
    timer = (COMPOSE_FILE.parent / "monitoring/host_metrics.service").read_text()
    assert "WorkingDirectory=/opt/metrics-book/stack/monitoring" in timer
    assert "Environment=NODE_TEXTFILE_DIRECTORY=./textfiles" in timer
    assert "ReadWritePaths=/opt/metrics-book/stack/monitoring/textfiles" in timer


def test_no_service_shares_another_containers_or_the_hosts_namespaces(
    services: dict[str, dict[str, Any]],
) -> None:
    # volumes_from hands one container another's mounts, and with them its
    # identity; network_mode, pid, ipc, uts and userns_mode join another
    # container's or the host's namespace, past the network and user rules
    # above; a device is the host's hardware.
    shared = {
        "volumes_from",
        "network_mode",
        "pid",
        "ipc",
        "uts",
        "userns_mode",
        "devices",
    }
    for name, service in services.items():
        assert not shared & set(service), f"{name}: {sorted(shared & set(service))}"


def test_every_service_has_no_new_privileges(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        assert "no-new-privileges:true" in service.get("security_opt", []), name
        assert not service.get("privileged"), name


@pytest.mark.parametrize(
    "path",
    [
        COMPOSE_FILE,
        DEV_OVERLAY,
        COMPOSE_FILE.with_name("compose.warehouse_gateway.yml"),
    ],
)
def test_every_service_declares_a_core_limit(path: Path) -> None:
    # The rendered base fixture omits the dev and warehouse gateway overlays.
    for name, service in yaml.safe_load(path.read_text())["services"].items():
        assert "ulimits" in service, (path, name)
        assert service["ulimits"]["core"] == 1, (path, name)


def test_every_rendered_service_has_both_core_limits_at_one(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        assert service["ulimits"]["core"] in (1, {"soft": 1, "hard": 1}), name


def test_every_service_drops_all_capabilities(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        assert service.get("cap_drop") == ["ALL"], name
        expected = POSTGRES_CAPABILITIES if name == "postgres" else set()
        if name == "jobs":
            expected = {"CHOWN", "SETUID", "SETGID", "KILL", "SETPCAP"}
            assert service["user"] == "0:0"
        if name == "serve_init":
            expected = {"CHOWN", "SETUID", "SETGID", "SETPCAP"}
        assert set(service.get("cap_add", [])) == expected, name


def test_every_service_but_postgres_has_a_read_only_root(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        if name in WRITABLE_ROOT_SERVICES:
            assert not service.get("read_only"), name
        else:
            assert service.get("read_only") is True, name
        assert any(path.split(":")[0] == "/tmp" for path in service.get("tmpfs", [])), (
            name
        )


def test_every_service_but_postgres_runs_as_a_non_root_user(
    services: dict[str, dict[str, Any]],
) -> None:
    # Numeric, so the image's /etc/passwd, which a project layer can rewrite,
    # has no say in who the process is.
    for name, service in services.items():
        if name not in STARTS_AS_ROOT_SERVICES:
            user = service.get("user", "")
            assert NON_ROOT_USER.match(user), f"{name}: {user!r}"


def test_every_service_has_memory_and_cpu_limits(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        limits = service.get("deploy", {}).get("resources", {}).get("limits", {})
        assert int(limits.get("memory", 0)) > 0, name
        assert float(limits.get("cpus", 0)) > 0, name


def test_long_running_services_restart_and_one_shots_do_not(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        expected = "no" if name in ONE_SHOT_SERVICES else "unless-stopped"
        assert service.get("restart") == expected, name


def test_no_named_volume_is_mounted_by_both_api_and_jobs(
    services: dict[str, dict[str, Any]],
) -> None:
    def named_volumes(service: dict[str, Any]) -> set[str]:
        return {
            m["source"] for m in service.get("volumes", []) if m["type"] == "volume"
        }

    assert not named_volumes(services["api"]) & named_volumes(services["jobs"])


def test_only_jobs_mounts_the_lakes_storage(
    services: dict[str, dict[str, Any]],
) -> None:
    """The lake's marts hold what steps write. LAKE_URI defaults to a folder
    under the build volume, and only jobs mounts that volume, so no file a step
    wrote in the lake is reachable from anfra's, the api's or serve_init's mounts
    (docs/specs/2026-12-09-ducklake-marts.md, D14)."""
    environment = services["jobs"]["environment"]
    # The defaults of D14: the lake under the build volume, a 1 GiB catalog bound
    # and a 2 GiB disk floor, each an operator setting.
    assert environment["LAKE_URI"] == "file:///data/build/lake"
    assert environment["LAKE_CATALOG_MAX_BYTES"] == "1073741824"
    assert environment["BUILD_DISK_FLOOR_BYTES"] == "2147483648"
    assert environment["DUCKDB_HEADROOM_BYTES"] == "1073741824"
    lake = PurePosixPath(environment["LAKE_URI"].removeprefix("file://"))
    assert lake.is_absolute()

    holding = {
        PurePosixPath(m["target"]): m
        for m in services["jobs"]["volumes"]
        if lake.is_relative_to(PurePosixPath(m["target"]))
    }
    # The mount that actually holds the lake is the deepest one containing it.
    deepest = holding[max(holding, key=lambda target: len(target.parts))]
    assert (deepest["type"], deepest["source"]) == ("volume", "build")
    assert lake != PurePosixPath(deepest["target"])

    # A volume is the unit another container could reach. The lake lives in
    # `build`, and no other service mounts it, whatever its own paths are.
    for name, service in services.items():
        if name != "jobs":
            assert not [
                m for m in service.get("volumes", []) if m.get("source") == "build"
            ], f"{name} mounts the build volume, which holds the lake"


def test_every_mount_names_its_source(services: dict[str, dict[str, Any]]) -> None:
    # Compose carries an anonymous volume over to the container it recreates,
    # so a new image would go on seeing what the old one left there.
    for name, service in services.items():
        for mount in service.get("volumes", []):
            assert mount.get("source"), f"{name}: {mount['target']}"


def test_the_api_restarts_when_cerbos_is_recreated(
    services: dict[str, dict[str, Any]],
) -> None:
    """The api checks at start that Cerbos closes a restricted dataset. A Cerbos
    rolled back to an older image must restart the api so the check runs again."""
    assert services["api"]["depends_on"]["cerbos"] == {
        "condition": "service_healthy",
        "restart": True,
        "required": True,
    }


def test_cerbos_reads_its_policies_from_its_own_image(
    services: dict[str, dict[str, Any]],
) -> None:
    """A recreated Cerbos serves its new image's policies, never the old ones,
    and starts again after the Docker daemon restarts. So the policies are in
    the image's read-only root, where the image puts them, and nothing a
    container could carry over or lose is mounted over them
    (stack/tests/cerbos_restart_test.py starts it both ways)."""
    cerbos = services["cerbos"]
    assert cerbos["image"] == MB_BUILT_IMAGES["MB_CERBOS_IMAGE"]
    assert cerbos["read_only"] is True
    directory = PurePosixPath(
        yaml.safe_load(CERBOS_CONFIG.read_text())["storage"]["disk"]["directory"]
    )
    dockerfile = (COMPOSE_FILE.parent / "project/cerbos.Dockerfile").read_text()
    assert re.search(rf"^COPY access/policies/ {directory}/$", dockerfile, re.M)

    tmpfs = [entry.partition(":") for entry in cerbos.get("tmpfs", [])]
    mounted = [PurePosixPath(m["target"]) for m in cerbos.get("volumes", [])] + [
        PurePosixPath(target) for target, _, _ in tmpfs
    ]
    for target in mounted:
        assert not (target == directory or directory.is_relative_to(target)), target
        assert not target.is_relative_to(directory), target

    # The upstream image declares /policies a volume. An anonymous volume there
    # would be carried over to the next container; an empty read-only tmpfs is not.
    assert ("/policies", ":", "ro,size=4k") in tmpfs


def test_cerbos_runs_this_config_with_its_admin_api_off(
    services: dict[str, dict[str, Any]],
) -> None:
    cerbos = services["cerbos"]
    (config_mount,) = [m for m in cerbos["volumes"] if m["type"] == "bind"]
    assert Path(config_mount["source"]) == CERBOS_CONFIG
    assert cerbos.get("entrypoint") is None
    assert f"--config={config_mount['target']}" in cerbos["command"]
    # `--set` overrides any key of the config file, the admin API's included.
    assert not any(argument.startswith("--set") for argument in cerbos["command"])

    config = yaml.safe_load(CERBOS_CONFIG.read_text())
    assert config["server"]["adminAPI"]["enabled"] is False
    # Lenient, an erroring condition inside a `none` allows (docs/decisions/access.md).
    assert config["engine"]["strictEvaluation"] is True


def test_anfra_serves_neither_its_data_apps_nor_its_mcp(
    services: dict[str, dict[str, Any]],
) -> None:
    # anfra has no authentication on either; the api's allowlist is the one door.
    anfra = services["anfra"]
    assert anfra.get("entrypoint") is None
    assert anfra["command"][0] == "serve"
    assert {"--no-apps", "--no-mcp"} <= set(anfra["command"])


def test_anfra_error_causes_reach_callers_only_through_the_api_redaction(
    services: dict[str, dict[str, Any]],
) -> None:
    # Decided 2026-12-06: an agent needs anfra's real error to fix its query.
    # anfra returns its causes to the api, the api's one redaction function
    # removes infrastructure and withheld values before any caller reads them,
    # and that function's proof is a security test of its own.
    assert services["anfra"]["environment"]["ANFRA_HIDE_ERROR_CAUSES"] == "0"
    assert services["anfra"]["environment"]["ANFRA_QUERY_CACHE_ENABLED"] == "0"
    api = Path(__file__).resolve().parents[2] / "apps/api/src"
    # Comments removed first, so only code satisfies what follows.
    proof = _ts_code(api / "semantic/engine-errors_security_test.ts")
    titles = re.findall(r"\bit(?:\.each\([\s\S]*?\))?\(\s*\"([^\"]+)\"", proof)
    # Each kind of redaction is a declared test whose title names it.
    for kind in (
        r"^redacts a data file's path",
        r"^redacts the database user, database name, address, port and host$",
        r"^redacts connection strings",
        r"^redacts each secret value",
        r"^never shows a row-rule value the caller did not send$",
        r"^never quotes a stored value back from the data source$",
        r"^keeps no stored value of ",
        r"^echoes no guess from a list",
        r"^classifies a refusal only by anfra's own shape",
        r"^serializes no engine text, diagnostic or row-rule value$",
    ):
        assert any(re.search(kind, title) for title in titles), kind
    engine = _ts_code(api / "semantic/engine.ts")
    error_class = re.search(
        r"export class AnfraError extends Error \{([\s\S]*?)\n\}\n", engine
    )
    assert error_class is not None
    body = error_class.group(1)
    # anfra's fields, sent body and withheld values are private, the detail
    # is the redaction's output, and JSON reads none of anfra's text.
    for private in ("readonly #fields:", "readonly #sent:", "readonly #withheld:"):
        assert private in body, private
    assert re.search(r"detail\(\)[^{]*\{\s*return engineDetail\(this\.#fields,", body)
    assert re.search(r"toJSON\(\)[^{]*\{\s*return \{[^}]*\};", body)
    assert not re.search(r"readonly (?:diagnostics|withheld|fields)\b", body)


def _ts_code(path: Path) -> str:
    """A TypeScript file without its comments, strings kept."""
    text = path.read_text()
    text = re.sub(r"/\*[\s\S]*?\*/", "", text)
    return re.sub(r"(?m)^\s*//.*$", "", text)


def test_anfra_docker_log_is_rotated(services: dict[str, dict[str, Any]]) -> None:
    # It keeps every error chain anfra logs, so it may hold at most 50 MB of them.
    logging = services["anfra"]["logging"]
    assert logging["driver"] == "json-file"
    assert logging["options"] == {"max-size": "10m", "max-file": "5"}


def test_anfra_reads_the_marts_and_its_config_read_only(
    services: dict[str, dict[str, Any]],
) -> None:
    named = {
        m["source"]: m
        for m in services["anfra"].get("volumes", [])
        if m["type"] == "volume"
    }
    assert set(named) == {"marts", "anfra_config", "anfra_scratch"}
    writable = {name for name, mount in named.items() if not mount.get("read_only")}
    assert writable == {"anfra_scratch"}


def test_only_anfra_mounts_its_scratch_volume(
    stack: dict[str, Any], services: dict[str, dict[str, Any]]
) -> None:
    # Its large queries spill rows there, so no other container may read it, and
    # nothing written there may reach one that trusts its files.
    volume = stack["volumes"]["anfra_scratch"]
    assert volume.get("driver", "local") == "local"
    assert not volume.get("driver_opts")
    assert {
        name
        for name, service in services.items()
        for mount in service.get("volumes", [])
        if mount["source"] == "anfra_scratch"
    } == {"anfra"}


def test_serve_init_alone_is_told_anfras_own_size(
    services: dict[str, dict[str, Any]],
) -> None:
    # Two writers with two sizes would give one run two sets of limits, and DuckDB
    # refuses a file already open with others. jobs copies the manifest's.
    names = ("ANFRA_MEMORY", "ANFRA_PROCESSES", "ANFRA_SCRATCH_MAX_BYTES")
    told = services["serve_init"]["environment"]
    assert not set(names) & set(services["jobs"]["environment"])
    anfra = services["anfra"]
    limit = int(anfra["deploy"]["resources"]["limits"]["memory"])
    assert told["ANFRA_MEMORY"] == f"{limit // 2**20}m"
    # What serve_init is told and anfra's own memory does not show is a label, so
    # a change makes Compose replace anfra with the file it still has open.
    assert anfra["labels"]["io.metricsbook.processes"] == told["ANFRA_PROCESSES"]
    assert (
        anfra["labels"]["io.metricsbook.scratch_max_bytes"]
        == told["ANFRA_SCRATCH_MAX_BYTES"]
    )


def test_anfra_config_holds_no_password_and_only_serving_workers_write_it(
    stack: dict[str, Any],
    services: dict[str, dict[str, Any]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # An ordinary volume, so the file is still there when anfra reads it again
    # on every request. That is safe only while the file holds no password: on
    # postgres anfra takes it as PGPASSWORD from its own secrets file.
    volume = stack["volumes"]["anfra_config"]
    assert volume.get("driver", "local") == "local"
    assert not volume.get("driver_opts")
    mounts = [
        (name, mount)
        for name, service in services.items()
        for mount in service.get("volumes", [])
        if mount["source"] == "anfra_config"
    ]
    assert {name for name, mount in mounts if mount.get("read_only")} == {"anfra"}
    assert {name for name, mount in mounts if not mount.get("read_only")} == {
        "serve_init",
        "jobs",
    }
    assert (
        services["jobs"]["environment"]["ANFRA_CONFIG_URI"]
        == "file:///data/anfra_config"
    )

    assert services["serve_init"]["user"] == "0:0"
    assert services["serve_init"]["entrypoint"] == [
        "/app/.venv/bin/python3",
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "--unprivileged",
        "/usr/local/bin/with_secrets.sh",
        "serve_init",
        "--",
    ]
    assert (
        services["jobs"]["depends_on"]["serve_init"]["condition"]
        == "service_completed_successfully"
    )

    owner, reader = "test-only-owner-password", "test-only-reader-password"
    server = "@postgres:5432/warehouse"
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL", f"postgresql://warehouse:{owner}{server}"
    )
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        f"postgresql://warehouse_reader:{reader}{server}",
    )
    (tmp_path / "marts").mkdir()
    monkeypatch.setenv("MARTS_URI", f"file://{tmp_path / 'marts'}")
    manifest = tmp_path / "manifest.json"
    manifest.write_text('{"nodes": {}}')
    for kind in ("duckdb", "postgres"):
        out = tmp_path / kind
        load_warehouse(WarehouseConfig(kind, {})).prepare_serving(manifest, out)
        written = (out / "data_sources.yml").read_text()
        (source,) = yaml.safe_load(written)["data_sources"].values()
        assert "password" not in source["connection"], kind
        assert owner not in written, kind
        assert reader not in written, kind


def test_anfra_is_given_nothing_of_the_warehouse_owners(
    services: dict[str, dict[str, Any]], tmp_path: Path
) -> None:
    # anfra logs in as warehouse_reader, which reads the served views only; the
    # owner's password would let it write the warehouse. Its secrets file holds
    # the names core.yml gives it, and PGPASSWORD's description is what a person
    # sets the value from.
    (tmp_path / "secrets.yml").write_text("")
    secrets = load_manifest(tmp_path).for_container("anfra")
    given = set(services["anfra"].get("environment", {}))
    given |= {secret.name for secret in secrets}
    assert not {"WAREHOUSE_PASSWORD", "WAREHOUSE_DATABASE_URL"} & given
    (pgpassword,) = (secret for secret in secrets if secret.name == "PGPASSWORD")
    assert pgpassword.description.startswith("warehouse_reader's password")


def test_serve_init_holds_nothing_of_the_warehouse_owner(
    services: dict[str, dict[str, Any]], tmp_path: Path
) -> None:
    # serve_init writes anfra's data-source file, which names the reader alone;
    # the owner's URL would let a broken serve_init write the warehouse.
    overlay = yaml.safe_load(DEV_OVERLAY.read_text())["services"]["serve_init"]
    (tmp_path / "secrets.yml").write_text("")
    declared = load_manifest(tmp_path).for_container("serve_init")
    for given in (
        set(services["serve_init"].get("environment", {})),
        set(overlay.get("environment", {})),
        {secret.name for secret in declared},
    ):
        assert "WAREHOUSE_DATABASE_URL" not in given


def test_mb_built_services_take_their_image_from_mb_build(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, variable in IMAGE_VARIABLE_BY_SERVICE.items():
        assert services[name]["image"] == MB_BUILT_IMAGES[variable], name


@pytest.mark.parametrize("variable", sorted(MB_BUILT_IMAGES))
def test_an_unset_image_variable_stops_compose_naming_mb_build(variable: str) -> None:
    result = compose_config({k: v for k, v in MB_BUILT_IMAGES.items() if k != variable})
    assert result.returncode != 0
    assert variable in result.stderr
    assert "mb build" in result.stderr


def test_every_image_not_built_by_mb_build_is_pinned_by_digest(
    services: dict[str, dict[str, Any]],
) -> None:
    mb_built = set(MB_BUILT_IMAGES.values())
    others = {
        name: s["image"] for name, s in services.items() if s["image"] not in mb_built
    }
    assert others, "the stack runs at least one image it does not build"
    for name, image in others.items():
        assert DIGEST_PINNED.search(image), f"{name}: {image}"


def test_the_images_mb_build_layers_onto_are_pinned_by_digest(
    stack: dict[str, Any],
) -> None:
    bases: dict[str, str] = stack["x-base-images"]
    assert set(bases) == set(BASE_IMAGES)
    for name, pinned in BASE_IMAGES.items():
        assert pinned.match(bases[name]), f"{name}: {bases[name]}"


def test_no_service_builds_from_source(services: dict[str, dict[str, Any]]) -> None:
    for name, service in services.items():
        assert "build" not in service, name


def test_health_checks_keep_only_the_approved_native_image_exemptions(
    services: dict[str, dict[str, Any]],
) -> None:
    for name, service in services.items():
        # jobs has no healthcheck in the baseline; serve_init runs once.
        if name in {"jobs", "serve_init"}:
            continue
        health = service["healthcheck"]
        if name == "gatus":
            assert health == {"disable": True}
        else:
            assert not health.get("disable"), name
            assert health["test"][0] in {"CMD", "CMD-SHELL"}, name


def test_no_secret_value_is_written_in_the_file(
    services: dict[str, dict[str, Any]],
) -> None:
    # The test's environment sets no secret, so any value compose shows for a
    # secret's name was typed into compose.yml.
    for name, service in services.items():
        for variable, value in service.get("environment", {}).items():
            if SECRET_NAME.search(variable):
                injected = name == "restore" and variable in {
                    "BACKUP_AGE_IDENTITY",
                    "RESTORE_DATABASE_URL",
                    "RESTORE_ADMIN_DATABASE_URL",
                    "RESTORE_REQUEST_DATABASE_URL",
                }
                sandbox_password = (
                    name == "restore_sandbox" and variable == "POSTGRES_PASSWORD"
                )
                expected = (
                    ""
                    if injected or sandbox_password
                    else MONITORING_CREDENTIALS.get(variable)
                )
                assert value == expected, f"{name}: {variable}"
                assert yaml.safe_load(COMPOSE_FILE.read_text())["services"][name][
                    "environment"
                ][variable] == (
                    "${RESTORE_ADMIN_PASSWORD:-}"
                    if sandbox_password
                    else "${" + variable + ":-}"
                    if injected
                    else None
                )
                # Restore adds no exception to the original services' declarations.
                if not injected and not sandbox_password:
                    assert value == MONITORING_CREDENTIALS.get(variable), (
                        f"{name}: {variable}"
                    )
                    assert (
                        yaml.safe_load(COMPOSE_FILE.read_text())["services"][name][
                            "environment"
                        ][variable]
                        is None
                    )
        assert "env_file" not in service, name


def test_jobs_bounds_fork_chains(services: dict[str, dict[str, Any]]) -> None:
    assert services["jobs"]["pids_limit"] == 2048


def test_postgres_init_is_shipped_in_every_compose_copy() -> None:
    root = COMPOSE_FILE.parents[1]
    for path in (
        COMPOSE_FILE,
        root / "apps/cli/src/metrics_book/assets/compose.yml",
        root / "examples/ecommerce/compose.yml",
    ):
        postgres = yaml.safe_load(path.read_text())["services"]["postgres"]
        assert postgres.get("init") is True


def test_postgres_reaps_failed_orphan_without_recovery(
    subprocess: ModuleType, services: dict[str, dict[str, Any]], tmp_path: Path
) -> None:
    postgres = dict(services["postgres"])
    postgres["environment"] = dict.fromkeys(postgres["environment"], "synthetic-test")
    probe = tmp_path / "compose.yml"
    folder = re.sub(r"[^a-z0-9_-]", "_", COMPOSE_FILE.parents[1].name.lower())
    project = f"mb_{folder}_postgres_init_{uuid4().hex[:8]}"
    command = ["docker", "compose", "--env-file", "/dev/null", "-p", project]
    command += ["-f", str(probe)]

    def run(*args: str, script: str | None = None) -> str:
        return subprocess.check_output(
            [*command, *args], input=script, text=True, timeout=90
        ).strip()

    with ExitStack() as cleanup:
        # Keep the rendered service's network keys and internal topology. Only
        # this fixture allocates the networks, so it can remove their exact IDs.
        networks = {}
        expected_labels = resource_labels()
        assert expected_labels
        for name in postgres["networks"]:
            identifier = create_private_network(f"{project}_{name}", internal=True)
            cleanup.callback(docker, "network", "rm", identifier)
            inspection = docker(
                "network",
                "inspect",
                "--format",
                "{{.Internal}} {{json .Labels}}",
                identifier,
            )
            internal, labels = inspection.split(" ", 1)
            assert internal == "true"
            assert expected_labels.items() <= json.loads(labels).items()
            networks[name] = {"external": True, "name": identifier}
        probe.write_text(
            yaml.safe_dump(
                {
                    "services": {"postgres": postgres},
                    "volumes": {"pgdata": {}},
                    "networks": networks,
                }
            )
        )
        cleanup.callback(run, "down", "--volumes")
        run("up", "-d", "--wait", "--wait-timeout", "60")
        container = run("ps", "--quiet", "postgres")
        observed = json.loads(
            docker(
                "container",
                "inspect",
                "--format",
                "{{json .NetworkSettings.Networks}}",
                container,
            )
        )
        assert {item["NetworkID"] for item in observed.values()} == {
            network["name"] for network in networks.values()
        }

        def process_status(pid: str = "") -> dict[str, str]:
            result = run(
                *["exec", "-T", "postgres", "sh", "-ec"],
                'read -r postmaster < "$PGDATA/postmaster.pid"; '
                'cat /proc/"${1:-$postmaster}"/status',
                "--",
                pid,
            )
            return dict(line.split(":", 1) for line in result.splitlines())

        fields = ("CapInh", "CapPrm", "CapEff", "CapAmb")
        postmaster = process_status()
        assert postmaster["Uid"].split() == ["999"] * 4
        assert all(int(postmaster[field], 16) == 0 for field in fields)
        init = process_status("1")
        with pytest.raises(AssertionError):
            assert all(int(init[field], 16) == 0 for field in fields)
        # A temporary table proves the same session survives the orphan's exit.
        script = (
            "CREATE TEMP TABLE orphan_probe AS SELECT 42 AS value;\n"
            r"\! (while [ ! -f /tmp/release ]; do sleep 0.05; done; exit 23) "
            ">/dev/null 2>&1 & echo $! >/tmp/orphan.pid\n"
            r"\! set -e; read child </tmp/orphan.pid; "
            r'grep "^PPid:[[:space:]]*1$" /proc/"$child"/status; '
            r'touch /tmp/release; while test -e /proc/"$child"; do sleep 0.05; done'
            "\nSELECT value FROM orphan_probe;\n"
        )
        psql = "exec -T postgres psql -XAtq -Upostgres -dmetrics_book -vON_ERROR_STOP=1"
        result = run(*psql.split(), script=script)
        assert result.splitlines() == ["PPid:\t1", "42"]
        logs = run("logs", "--no-color", "postgres")
        assert "untracked child process" not in logs
        assert "reinitializing" not in logs
        run("exec", "-d", *psql.split()[1:], "-c", "select pg_sleep(300)")
        connected = (
            "SET statement_timeout = '5s'; DO $$ BEGIN WHILE NOT EXISTS ("
            "SELECT FROM pg_stat_activity WHERE query = 'select pg_sleep(300)' "
            "AND state = 'active') LOOP PERFORM pg_sleep(0.05); "
            "PERFORM pg_stat_clear_snapshot(); END LOOP; END $$;"
        )
        run(*psql.split(), script=connected)
        run("stop", "postgres")
        stopped = run("logs", "--no-color", "postgres")
        assert (
            stopped.count("database system is shut down")
            == logs.count("database system is shut down") + 1
        )
        # Docker enforces the grace period; a forced stop would exit with 137.
        assert json.loads(run("ps", "--all", "--format", "json"))["ExitCode"] == 0
        run("start", "--wait", "--wait-timeout", "60", "postgres")
        restarted = run("logs", "--no-color", "postgres").removeprefix(stopped)
        assert "database system was shut down at" in restarted
        assert "recovery" not in restarted


def test_every_service_rotates_logs(services: dict[str, dict[str, Any]]) -> None:
    for name, service in services.items():
        assert service["logging"] == {
            "driver": "json-file",
            "options": (
                {"max-size": "10m", "max-file": "5"}
                if name == "anfra"
                else {"max-size": "10m", "max-file": "3"}
            ),
        }, name


def test_anfra_credential_tmpfs_and_reader_scope(
    services: dict[str, dict[str, Any]], tmp_path: Path
) -> None:
    assert (
        "/run/anfra_credentials:size=1m,uid=1000,gid=1000,mode=0700"
        in services["anfra"]["tmpfs"]
    )
    (tmp_path / "secrets.yml").write_text(
        "- name: SOURCES__EXAMPLE_READER_PRIVATE_KEY\n"
        "  used_by: [jobs]\n  description: A source key unrelated to serving\n"
        "  required: false\n  rotate_days: 180\n"
    )
    manifest = load_manifest(tmp_path)
    readers = {
        "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
    }
    assert readers <= {s.name for s in manifest.for_container("jobs")}
    assert readers == {
        s.name for s in manifest.for_container("anfra") if s.name != "PGPASSWORD"
    }
    assert not readers & set(services["anfra"].get("environment", {}))
    assert not readers & {s.name for s in manifest.for_container("serve_init")}
    assert all(
        "/run/anfra_credentials" not in str(s)
        for n, s in services.items()
        if n != "anfra"
    )
    dockerfile = (COMPOSE_FILE.parent / "project/anfra.Dockerfile").read_text()
    assert '"anfra_render.sh", "/usr/bin/tini"' in dockerfile
    assert "/usr/local/bin/anfra_render.sh" in dockerfile
    assert "FROM ${BASE_IMAGE} AS sidecars" in dockerfile
    assert "RUN --network=none export ANFRA_HOME=/tmp/anfra-unpack" in dockerfile
    assert (
        "COPY --from=sidecars --chown=0:0 --chmod=0555 "
        "\\\n  /tmp/anfra-unpack/sidecars/anfra-node-* \\\n"
        "  /tmp/anfra-unpack/sidecars/anfra-canal-* \\\n"
        "  /home/anfra/.anfra/sidecars/"
    ) in dockerfile
    assert (
        "COPY --chmod=755 stack/secrets/anfra_render.sh"
        in (COMPOSE_FILE.parent / "runner/Dockerfile").read_text()
    )


def test_base_compose_keeps_credentials_out_of_service_environments(
    services: dict[str, dict[str, Any]],
) -> None:
    assert services["anfra"]["tmpfs"] == [
        "/tmp:size=64m",
        "/run/anfra_credentials:size=1m,uid=1000,gid=1000,mode=0700",
        "/home/anfra/.anfra/repos:size=256m,uid=1000,gid=1000,mode=0700,noexec",
    ]
    reader_pattern = re.compile(
        r"WAREHOUSE_[A-Z0-9]+_READER_(CREDENTIALS_JSON|PRIVATE_KEY)"
    )
    for service in services.values():
        assert not any(
            reader_pattern.fullmatch(name) for name in service.get("environment", {})
        )


def test_production_node_textfiles_use_only_the_named_setting() -> None:
    expected = "/var/lib/metrics-book/textfiles/acme"
    result = compose_config({**MB_BUILT_IMAGES, "MB_TEXTFILES_PATH": expected})
    assert result.returncode == 0, result.stderr
    service = json.loads(result.stdout)["services"]["node_exporter"]
    mount = next(item for item in service["volumes"] if item["target"] == "/textfiles")
    assert mount["source"] == expected
    assert mount["read_only"] is True
    assert mount["bind"]["create_host_path"] is False


def test_dokploy_textfiles_path_is_the_node_exporter_bind() -> None:
    expected = "/var/lib/metrics-book/textfiles/metrics-book-demo-a1b2c3"
    result = compose_config({**MB_BUILT_IMAGES, "MB_TEXTFILES_PATH": expected})
    assert result.returncode == 0, result.stderr
    volumes = json.loads(result.stdout)["services"]["node_exporter"]["volumes"]
    mount = next(item for item in volumes if item["target"] == "/textfiles")
    assert mount["source"] == expected
    assert mount["read_only"] is True
    assert mount["bind"]["create_host_path"] is False


def test_preview_network_is_internal_and_has_only_api_and_jobs(
    stack: dict[str, Any], services: dict[str, dict[str, Any]]
) -> None:
    assert stack["networks"]["report_preview"]["internal"] is True
    assert {
        name
        for name, service in services.items()
        if "report_preview" in service.get("networks", {})
    } == {"api", "jobs"}


def stage_values(reference: str) -> set[str]:
    """Every value a stage reference takes over the variables BuildKit or a
    reviewed stage choice sets; any other variable stays in it."""
    values = {reference}
    choices = {name: choice[0] for name, choice in STAGE_CHOICES.items()}
    for name, options in {**STAGE_VARIABLES, **choices}.items():
        values = {
            value.replace(f"${{{name}}}", option)
            for value in values
            for option in options
        }
    return values


def dbt_packages_problems(source: str) -> list[str]:
    """Each way jobs.Dockerfile, as BuildKit reads it, lets the dbt packages
    image out of its one stage."""
    lines, problems = instructions(source)
    mentions = [
        line
        for line in lines
        if "DBT_PACKAGES_IMAGE" in unquote(line).upper()
        or "DBT_PACKAGES_IMAGE" in line.upper()
    ]
    if mentions != [DBT_PACKAGES_ARG, DBT_PACKAGES_STAGE]:
        problems.append(f"DBT_PACKAGES_IMAGE outside its stage: {mentions}")
    stages = []
    exits = []
    for line in lines:
        split = [unquote(word) for word in words(line) or []]
        references = FROM_FIELD.findall(unquote(line))
        if split and split[0].upper() == "FROM":
            fields = split[1:]
            while fields and fields[0].startswith("--"):
                fields.pop(0)
            if len(fields) == 3 and fields[1].upper() == "AS":
                stages.append(fields[2].lower())
            elif len(fields) != 1:
                problems.append(f"stage line: {line}")
            if fields and fields[0] not in JOBS_IMAGE_ARGUMENTS:
                references.append(fields[0])
        for reference in references:
            for value in stage_values(reference):
                if "$" in value or re.fullmatch(r"[+-]?[0-9]+", value):
                    problems.append(f"stage reference by {value}: {line}")
                elif value.lower() == "dbt_packages":
                    exits.append(line)
    if stages.count("dbt_packages") != 1:
        problems.append(f"{stages.count('dbt_packages')} stages named dbt_packages")
    if exits != [DBT_PACKAGES_EXIT]:
        problems.append(f"ways out of dbt_packages: {exits}")
    return problems


@pytest.mark.parametrize("flags", ["", "--platform=linux/amd64 "])
def test_every_dockerfile_base_and_frontend_is_pinned(flags: str) -> None:
    root = COMPOSE_FILE.parents[1]
    files = subprocess.check_output(["git", "ls-files"], cwd=root, text=True)
    for name in files.splitlines():
        if Path(name).name != "Dockerfile" and not name.endswith(".Dockerfile"):
            continue
        stages = {"scratch"}
        source = (root / name).read_text()
        assert re.fullmatch(
            r"# syntax=docker/dockerfile:1\.\d+(?:\.\d+)?@sha256:[0-9a-f]{64}",
            source.splitlines()[0],
        ), name
        if "/project/" in name:
            for variable in ("BASE_IMAGE", "JOBS_IMAGE", "DBT_PACKAGES_IMAGE"):
                if "${" + variable + "}" in source:
                    assert f"ARG {variable}\n" in source, name
                    assert not re.search(rf"^ARG {variable}=", source, re.M), name
                    stages.add("${" + variable + "}")
            if "DBT_PACKAGES_IMAGE" in source:
                # The dbt packages image runs one stage, which no stage builds
                # on, and only the packages it fetched leave it: in the text,
                # and as BuildKit reads it.
                assert name.endswith("/project/jobs.Dockerfile"), name
                assert re.findall(r"^FROM .*DBT_PACKAGES_IMAGE.*$", source, re.M) == [
                    DBT_PACKAGES_STAGE
                ], name
                assert (
                    len(re.findall(r"(?im)^\s*FROM\s.*\sAS\s+dbt_packages\s*$", source))
                    == 1
                ), name
                assert not re.search(
                    r"(?im)^\s*FROM\s+(?:--\S+\s+)*dbt_packages\b", source
                ), name
                assert re.findall(r"(?i)from=dbt_packages\b.*$", source, re.M) == [
                    DBT_PACKAGES_EXIT[len("COPY --") :]
                ], name
                # BuildKit ends a line on LF alone, so the parser reads the bytes.
                assert dbt_packages_problems(read_dockerfile(root / name)) == [], name
        for line in source.splitlines():
            if line.startswith("# syntax="):
                assert DIGEST_PINNED.search(line), (name, line)
            if not line.upper().startswith("FROM "):
                continue
            instruction = line.replace("FROM ", "FROM " + flags, 1)
            words = instruction.split()[1:]
            while words[0].startswith("--"):
                words.pop(0)
            base = words[0]
            # Each build argument that picks a stage names one of two stages
            # the file declares; image_pins_security_test lists them.
            expanded = {
                base.replace("${TARGETARCH}", arch)
                .replace("${INFISICAL}", infisical)
                .replace("${REPORT_BROWSER}", browser)
                for arch in ("amd64", "arm64")
                for infisical in ("with", "without")
                for browser in ("with", "without")
            }
            assert expanded <= stages or DIGEST_PINNED.search(base), (name, line)
            if len(words) == 3:
                assert words[1].upper() == "AS", (name, line)
                stages.add(words[2])
    manager = json.loads((root / "package.json").read_text())["packageManager"]
    assert re.fullmatch(r"pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}", manager)


JOBS_DOCKERFILE = COMPOSE_FILE.parent / "project" / "jobs.Dockerfile"
STAGE_AFTER_DBT_PACKAGES = "FROM scratch AS private_state\n"


@pytest.mark.parametrize(
    "stage, step",
    [
        pytest.param("", 'COPY --from="dbt_packages" / /x\n', id="double-quoted"),
        pytest.param(
            "",
            "RUN --mount=type=bind,from='dbt_packages',target=/x true\n",
            id="single-quoted-mount",
        ),
        pytest.param("", "COPY --from=dbt\\_packages / /x\n", id="escaped"),
        pytest.param("", "COPY --from=\\\n  dbt_packages / /x\n", id="continued"),
        pytest.param("", "COPY --FROM=DBT_PACKAGES / /x\n", id="upper-case"),
        pytest.param(
            "", "RUN --mount=from=Dbt_Packages,target=/x true\n", id="mount-case"
        ),
        pytest.param("", "COPY --from=1 / /x\n", id="index"),
        pytest.param("", "COPY --from=+1 / /x\n", id="signed-index"),
        # BuildKit reads a lone CR as part of the comment, so the heredoc that
        # newline translation would see never starts.
        pytest.param(
            "",
            "# note\rRUN cat <<EOF\nCOPY --from=1 /project/transform /x\n"
            "RUN <<X\nEOF\nX\n",
            id="lone-carriage-return",
        ),
        pytest.param(
            "",
            "# note\rRUN cat <<EOF\nRUN --mount=from=1,target=/m true\n"
            "RUN <<X\nEOF\nX\n",
            id="lone-carriage-return-mount",
        ),
        # BuildKit starts a heredoc at << followed by space, tab or CR; one only
        # this parser saw would hide the copy behind it.
        *(
            pytest.param(
                "",
                f"RUN cat <<{gap}A\nRUN <<B\nA\nCOPY --from=1 / /x\n"
                "RUN cat <<C\nB\nC\n",
                id=f"heredoc-after-{name}",
            )
            for gap, name in ((" ", "space"), ("\t", "tab"), ("\r", "carriage-return"))
        ),
        pytest.param("", "COPY --from=${STAGE} / /x\n", id="braced-variable"),
        pytest.param("", "COPY --from=$STAGE / /x\n", id="variable"),
        pytest.param("", "RUN echo ${DBT_PACKAGES_IMAGE}\n", id="read-elsewhere"),
        pytest.param("from ${DBT_PACKAGES_IMAGE} AS other\n", "", id="lower-case-from"),
        pytest.param("  FROM ${DBT_PACKAGES_IMAGE} AS other\n", "", id="indented-from"),
        pytest.param(
            "FROM ${DBT_PACKAGES_IMAGE} \\\n  AS other\n", "", id="continued-from"
        ),
        pytest.param(
            "FROM ${BASE_IMAGE} \\\n  AS dbt_packages\n", "", id="continued-as"
        ),
        pytest.param("FROM ${BASE_IMAGE} as DBT_Packages\n", "", id="second-name"),
        pytest.param("from dbt_packages AS more\n", "", id="built-on"),
        pytest.param(
            "  FROM --platform=linux/amd64 dbt_packages AS more\n",
            "",
            id="built-on-with-flag",
        ),
        pytest.param("FROM 1 AS more\n", "", id="built-on-index"),
        pytest.param("FROM ${STAGE} AS more\n", "", id="built-on-variable"),
    ],
)
def test_the_dbt_packages_image_stays_in_its_stage(stage: str, step: str) -> None:
    source = read_dockerfile(JOBS_DOCKERFILE)
    assert dbt_packages_problems(source) == []
    assert source.count(STAGE_AFTER_DBT_PACKAGES) == 1
    assert source.count(DBT_PACKAGES_EXIT + "\n") == 1
    changed = source.replace(
        STAGE_AFTER_DBT_PACKAGES, stage + STAGE_AFTER_DBT_PACKAGES
    ).replace(DBT_PACKAGES_EXIT + "\n", DBT_PACKAGES_EXIT + "\n" + step)
    assert dbt_packages_problems(changed) != []


@pytest.mark.parametrize(
    "relative",
    [
        "stack/compose.yml",
        "apps/cli/src/metrics_book/assets/compose.yml",
        "examples/ecommerce/compose.yml",
    ],
)
def test_every_serving_compose_disables_query_cache(relative: str) -> None:
    config = yaml.safe_load((COMPOSE_FILE.parents[1] / relative).read_text())
    assert (
        config["services"]["anfra"]["environment"]["ANFRA_QUERY_CACHE_ENABLED"] == "0"
    )
