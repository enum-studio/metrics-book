"""Postgres ends a query of anfra's that has run too long."""

import re
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from pathlib import Path

import httpx
import pytest
import yaml
from runner_support import REPOSITORY
from testkit import anfra
from testkit.postgres import PASSWORDS, Database, container_name, container_network
from testkit.postgres import docker as run_docker

from metrics_book_runner.warehouses import postgres, write_data_sources
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

# Longer than any wait below, so only the limit can end it in time.
SLOW = "select pg_sleep(120)"
RUNNING = f"""select count(*) from pg_stat_activity
where usename = 'warehouse_reader' and state = 'active' and query like '%{SLOW}%'"""


def wait_until(server: Database, *, sessions: int) -> None:
    """Until SLOW runs in this many sessions, which only the superuser may list."""
    psql = ("psql", "-U", "postgres", "-d", "warehouse", "-Atc", RUNNING)
    deadline = time.monotonic() + 60
    while int(run_docker("exec", server.container, *psql)) != sessions:
        assert time.monotonic() < deadline, f"never {sessions} sessions"
        time.sleep(0.2)


def test_the_limit_is_the_apis_own_deadline() -> None:
    # A shorter one would end queries the api still waits for.
    api = (REPOSITORY / "apps/api/src/services/ops-runtime.ts").read_text()
    (deadline,) = re.findall(r"^export const ANFRA_TIMEOUT_MS = (.+);$", api, re.M)
    assert int(deadline) == postgres.READ_TIMEOUT_MS
    assert api.count("timeoutMs: ANFRA_TIMEOUT_MS,") == 1


def test_postgres_ends_a_query_past_the_limit_and_anfra_goes_on(
    server: Database,
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(postgres, "READ_TIMEOUT_MS", 15_000)
    project = tmp_path / "project"
    shutil.copytree(REPOSITORY / "stack/probe/project", project)
    config = project / ".anfra"
    config.chmod(0o755)
    source = postgres_warehouse.anfra_data_source()
    connection = source["connection"]
    assert isinstance(connection, dict)
    connection |= {
        "host": server.network_alias,
        "port": 5432,
        "password": PASSWORDS["warehouse_reader"],
    }
    write_data_sources(config, source)
    image = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())[
        "x-base-images"
    ]["anfra"]
    name = container_name() + "_read_timeout"
    with (
        container_network(server) as network,
        anfra.server(image, project, [], name) as url,
        httpx.Client(base_url=url, timeout=60) as client,
    ):
        run_docker("network", "connect", network, name)

        def ask(sql: str) -> httpx.Response:
            body = {"lang": "sql", "data_source": "serve", "query": sql}
            return client.post("/api/core.query", json=body)

        refused = ask(SLOW)
        assert refused.status_code == 422, refused.text
        assert "statement timeout" in refused.text
        answer = ask("select 1 as one")
        assert answer.status_code == 200, answer.text

        # anfra cancels a query whose caller leaves. Cut off from Postgres it
        # cannot, and Postgres has to end the query itself.
        with ThreadPoolExecutor(1) as pool:
            cut_off = pool.submit(ask, SLOW)
            wait_until(server, sessions=1)
            run_docker("network", "disconnect", "--force", network, name)
            wait_until(server, sessions=0)
            with suppress(httpx.HTTPError):
                cut_off.result()
