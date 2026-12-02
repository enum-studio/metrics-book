import inspect
import json
import shutil
import socket
import threading
from pathlib import Path
from urllib.request import Request, urlopen

import psycopg
import pytest
import yaml
from testkit import host
from testkit.cache import CHECKOUT
from testkit.cerbos import Cerbos
from testkit.postgres import (
    MAINTENANCE_ROLES,
    Database,
    container_name,
    docker,
    postgres_image,
)
from testkit.runner import runner

from metrics_book.dev.images import base_images


@pytest.fixture(scope="session")
def original_services(
    testkit_postgres: Database, testkit_cerbos: Cerbos
) -> tuple[Database, Cerbos]:
    return testkit_postgres, testkit_cerbos


def test_shared_service_plugin_is_registered(pytestconfig: pytest.Config) -> None:
    assert pytestconfig.pluginmanager.hasplugin("testkit.fixtures")


def test_runner_declares_core_limit_one() -> None:
    assert '"--ulimit=core=1"' in inspect.getsource(runner)


def test_postgres_is_reused_with_migrations_and_maintenance_roles(
    testkit_postgres: Database, request: pytest.FixtureRequest
) -> None:
    assert isinstance(testkit_postgres, Database)
    assert request.getfixturevalue("testkit_postgres") is testkit_postgres
    with psycopg.connect(testkit_postgres.url("migrator")) as connection:
        tables = connection.execute(
            "select table_name from information_schema.tables "
            "where table_schema='public' and table_name = any(%s)",
            (["run", "audit_event", "sync_grant"],),
        ).fetchall()
        assert {row[0] for row in tables} == {"run", "audit_event", "sync_grant"}
        roles = connection.execute(
            "select rolname from pg_roles where rolname = any(%s)",
            (list(MAINTENANCE_ROLES),),
        ).fetchall()
        # restore_owner belongs only to the separately initialized restore sandbox.
        assert {row[0] for row in roles} == set(MAINTENANCE_ROLES) - {"restore_owner"}


def test_cerbos_reuses_one_server_and_compiles_private_temp_folders(
    testkit_cerbos: Cerbos, request: pytest.FixtureRequest, tmp_path: Path
) -> None:
    assert isinstance(testkit_cerbos, Cerbos)
    assert request.getfixturevalue("testkit_cerbos") is testkit_cerbos
    assert tmp_path.is_relative_to(testkit_cerbos.base)
    access = tmp_path / "access"
    for folder in ("policies", "tests"):
        shutil.copytree(
            CHECKOUT / "examples/ecommerce/access" / folder, access / folder
        )
    assert testkit_cerbos.url.startswith("http://127.0.0.1:")
    decision = Request(
        testkit_cerbos.url + "/api/check/resources",
        data=json.dumps(
            {
                "requestId": "shared-service",
                "principal": {"id": "operator", "roles": ["admin"]},
                "resources": [
                    {
                        "resource": {"kind": "dataset", "id": "sales"},
                        "actions": ["query"],
                    }
                ],
            }
        ).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urlopen(decision, timeout=10) as response:
        result = json.load(response)
    assert result["results"][0]["actions"]["query"] == "EFFECT_ALLOW"
    passed = testkit_cerbos.compile(access)
    assert passed.returncode == 0, passed.stdout + passed.stderr
    (access / "policies/broken.yaml").write_text("resourcePolicy: [broken\n")
    broken = testkit_cerbos.compile(access)
    assert broken.returncode != 0


def test_both_services_stay_the_same_in_another_request(
    testkit_postgres: Database,
    testkit_cerbos: Cerbos,
    original_services: tuple[Database, Cerbos],
) -> None:
    assert original_services[0] is testkit_postgres
    assert original_services[1] is testkit_cerbos


def test_shared_cerbos_uses_the_project_image_pin() -> None:
    service = yaml.safe_load((CHECKOUT / "apps/api/test/compose.yml").read_text())
    image = service["services"]["cerbos"]["image"]
    assert image == base_images(CHECKOUT / "stack/compose.yml")["cerbos"]
    assert (
        image
        == base_images(CHECKOUT / "apps/cli/src/metrics_book/assets/compose.yml")[
            "cerbos"
        ]
    )


def test_a_container_on_the_worker_network_reaches_postgres(
    testkit_postgres: Database, testkit_postgres_network: str
) -> None:
    answer = docker(
        "run",
        "--rm",
        f"--name={container_name()}_reach",
        "--pids-limit=64",
        "--init",
        "--memory=64m",
        f"--network={testkit_postgres_network}",
        "--entrypoint=psql",
        postgres_image(),
        testkit_postgres.container_url("migrator"),
        "--tuples-only",
        "--no-align",
        "--command=select current_user",
    )
    assert answer == "migrator"


def test_a_container_reaches_a_listener_on_the_host_address(
    testkit_host_address: str, testkit_postgres_network: str
) -> None:
    # The default bridge, and a user network such as the worker's.
    for network in ("bridge", testkit_postgres_network):
        with socket.create_server((testkit_host_address, 0)) as listener:
            port = listener.getsockname()[1]

            def answer(listener: socket.socket = listener) -> None:
                connection, _ = listener.accept()
                with connection:
                    connection.sendall(b"host listener\n")

            server = threading.Thread(target=answer, daemon=True)
            server.start()
            reply = docker(
                "run",
                "--rm",
                f"--name={container_name()}_host_reach",
                "--pids-limit=64",
                "--init",
                "--memory=64m",
                f"--network={network}",
                host.ADD_HOST,
                "--entrypoint=bash",
                postgres_image(),
                "-c",
                f"exec 3<>/dev/tcp/host.docker.internal/{port}; read -r line <&3; "
                'echo "$line"',
            )
            server.join(timeout=10)
        assert reply == "host listener", network
