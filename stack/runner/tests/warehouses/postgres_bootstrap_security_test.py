import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from signal import SIGTERM
from uuid import uuid4

import psycopg
import pytest
import yaml
from runner_support import GIT_SHA, wait_until
from testkit import runner
from testkit.postgres import Database
from warehouses_support import (
    PUBLISH_MANIFEST,
    orders_manifest,
    warehouse_url,
    write_postgres_run,
)

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.warehouses import ServingRefusalError
from metrics_book_runner.warehouses.postgres import PostgresWarehouse


def test_catalog_reads_cannot_write_even_on_the_published_path(
    postgres_warehouse: PostgresWarehouse,
) -> None:
    warehouse = postgres_warehouse
    run = str(uuid4())
    write_postgres_run(warehouse.url, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    # A volatile expression in the run id makes the real catalog read attempt
    # a write. The server must reject it inside that method's transaction.
    with psycopg.connect(warehouse.url) as connection:
        connection.execute("alter table serving.served_run rename to published_run")
        connection.execute("""create function public.write_probe(value uuid)
            returns uuid
            language plpgsql volatile as $$begin
                grant select on marts.fct_orders to warehouse_reader;
                return value;
            end$$""")
        connection.execute("""create view serving.served_run as
            select public.write_probe(run_id) as run_id, published_at
            from serving.published_run""")
    with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
        warehouse.dbt_catalog_environment()


HOSTILE = [
    None,
    7,
    [],
    {},
    "",
    "x; select 1",
    "x'",
    "x --",
    "x\x00",
    "text) as order_id where false; create table public.pwned (a integer); --",
    "nosuchtype",
    "X) AS x WHERE false; CREATE TABLE public.pwned(a int); --",
    "text/*x*/",
    "text --x\n",
    "text);select 1;--",
    "text'quote",
    'text"quote',
    "text\nselect 1",
    "text[]; select 1",
    "text(1))",
    "pg_catalog.text",
    "text/*",
    "x$",
]


@pytest.mark.parametrize("field", ["data_type", "alias", "name"])
@pytest.mark.parametrize("hostile", HOSTILE)
def test_startup_contract_refusals_are_coded_and_cannot_inject(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    field: str,
    hostile: object,
) -> None:
    manifest = orders_manifest(tmp_path / "manifest.json")
    data = json.loads(manifest.read_text())
    node = data["nodes"]["model.acme.fct_orders"]
    if field == "alias":
        # An ordinary identifier is valid; this case tests its malformed shape.
        node[field] = "x y" if hostile == "nosuchtype" else hostile
    else:
        node["columns"]["order_id"][field] = (
            "x y" if field == "name" and hostile == "nosuchtype" else hostile
        )
    manifest.write_text(json.dumps(data))
    with pytest.raises(ServingRefusalError) as refused:
        postgres_warehouse.create_unpublished_views(manifest)
    refusal = json.loads(str(refused.value))
    assert refusal["code"] == "serving_contract_invalid"
    assert refusal["field"] and refusal["rule"] and refusal["suggestion"]
    assert "DuckDB" not in str(refused.value)
    with psycopg.connect(postgres_warehouse.url) as connection:
        assert connection.execute(
            "select to_regclass('marts.fct_orders')"
        ).fetchone() == (None,)
        assert connection.execute("select to_regclass('public.pwned')").fetchone() == (
            None,
        )


@pytest.mark.parametrize("field", ["data_type", "alias", "name"])
def test_missing_contract_keys_are_coded(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    field: str,
) -> None:
    manifest = orders_manifest(tmp_path / "manifest.json")
    data = json.loads(manifest.read_text())
    node = data["nodes"]["model.acme.fct_orders"]
    del (node if field == "alias" else node["columns"]["order_id"])[field]
    manifest.write_text(json.dumps(data))
    with pytest.raises(ServingRefusalError, match="serving_contract_invalid"):
        postgres_warehouse.create_unpublished_views(manifest)


def test_postgres_contract_types_accept_uppercase_and_arrays(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
) -> None:
    manifest = orders_manifest(tmp_path / "manifest.json")
    data = json.loads(manifest.read_text())
    data["nodes"]["model.acme.fct_orders"]["columns"] = {
        "name": {"name": "name", "data_type": "VARCHAR"},
        "tags": {"name": "tags", "data_type": "text[]"},
    }
    manifest.write_text(json.dumps(data))
    postgres_warehouse.create_unpublished_views(manifest)
    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        result = connection.execute("select name, tags from marts.fct_orders")
        assert result.fetchall() == []
        assert [column.type_code for column in result.description] == [1043, 1009]


@pytest.mark.parametrize("first", ["bootstrap", "publish"])
def test_first_bootstrap_and_publish_serialize_in_both_orders(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    first: str,
) -> None:
    warehouse = postgres_warehouse
    manifest = orders_manifest(tmp_path / "manifest.json")
    data = json.loads(manifest.read_text())
    data["nodes"]["model.acme.unpublished_only"] = {
        **data["nodes"]["model.acme.fct_orders"],
        "alias": "unpublished_only",
    }
    manifest.write_text(json.dumps(data))
    run = str(uuid4())
    write_postgres_run(warehouse.url, run, 7)
    operations = {
        "bootstrap": lambda: warehouse.create_unpublished_views(manifest),
        "publish": lambda: warehouse.publish(
            run, export_models=(), manifest=PUBLISH_MANIFEST
        ),
    }
    with (
        psycopg.connect(warehouse.url) as blocker,
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        blocker.execute(
            "select pg_advisory_xact_lock(hashtext('metrics_book.serving'))"
        )

        def waiting(count: int) -> bool:
            with psycopg.connect(warehouse.url) as observer:
                return observer.execute(
                    "select count(*) from pg_locks where locktype = 'advisory' "
                    "and not granted and database = "
                    "(select oid from pg_database where datname = current_database())"
                ).fetchone() == (count,)

        try:
            starter = pool.submit(operations[first])
            wait_until(lambda: waiting(1), timeout_seconds=3)
            following = pool.submit(
                operations["publish" if first == "bootstrap" else "bootstrap"]
            )
            wait_until(lambda: waiting(2), timeout_seconds=3)
        finally:
            blocker.commit()
        starter.result(timeout=10)
        following.result(timeout=10)
    with psycopg.connect(warehouse.reader_url) as connection:
        assert connection.execute(
            "select net_sales from marts.fct_orders"
        ).fetchall() == [(7,)]
        assert connection.execute(
            "select to_regclass('marts.unpublished_only')"
        ).fetchone() == (None,)
    assert warehouse.current_run() == run


def test_bootstrap_takes_the_served_run_table_lock(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = postgres_warehouse
    manifest = orders_manifest(tmp_path / "manifest.json")
    with psycopg.connect(warehouse.url) as connection:
        connection.execute("create schema serving")
        connection.execute(
            "create table serving.served_run (run_id uuid primary key, "
            "published_at timestamptz not null default now())"
        )
    with (
        psycopg.connect(warehouse.url) as blocker,
        ThreadPoolExecutor(max_workers=1) as pool,
    ):
        blocker.execute("lock table serving.served_run in row exclusive mode")

        def waiting() -> bool:
            with psycopg.connect(warehouse.url) as observer:
                return observer.execute(
                    "select count(*) from pg_locks where relation = "
                    "'serving.served_run'::regclass and mode = 'ExclusiveLock' "
                    "and not granted"
                ).fetchone() == (1,)

        try:
            bootstrap = pool.submit(warehouse.create_unpublished_views, manifest)
            wait_until(waiting, timeout_seconds=3)
        finally:
            blocker.commit()
        bootstrap.result(timeout=10)


def test_bootstrap_failure_warns_once_and_worker_keeps_taking_requests(
    postgres_warehouse: PostgresWarehouse,
    database: Database,
    project: Project,
    jobs_runner: runner.Runner,
) -> None:
    stack_file = project.root / "stack.yml"
    stack = yaml.safe_load(stack_file.read_text())
    stack["warehouse"] = {"type": "postgres", "settings": {}}
    stack_file.write_text(yaml.safe_dump(stack))
    manifest = project.root / "transform/target/manifest.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text("not json")
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        connection.execute(
            "insert into catalog_sync(git_sha,status,input_hash) "
            "values(%s,'passed','ready')",
            (GIT_SHA,),
        )
        jobs_runner.load(project.root)
        worker = jobs_runner.console(
            "worker",
            environment={
                "WAREHOUSE_DATABASE_URL": database.container_url(
                    "warehouse", "warehouse"
                ),
                "WAREHOUSE_PUBLISHER_DATABASE_URL": database.container_url(
                    "warehouse_publisher", "warehouse"
                ),
            },
        )
        try:
            for _ in range(2):
                request_id = records.request_job(
                    connection, "noop", {}, by="test", trigger="manual"
                )
                wait_until(
                    lambda request_id=request_id: (
                        connection.execute(
                            "select run.status from job_request "
                            "join run on run.id = job_request.run_id "
                            "where job_request.id = %s",
                            (request_id,),
                        ).fetchone()
                        == ("passed",)
                    )
                )
        finally:
            worker.send_signal(SIGTERM)
            output = worker.communicate(timeout=15)[0]
    assert worker.returncode == 128 + SIGTERM, output
    assert output.count("serving_bootstrap_failed") == 1
    assert "serving_manifest_invalid" in output
    assert postgres_warehouse.current_run() is None


def test_bootstrap_grants_only_the_reader_not_public(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
) -> None:
    warehouse = postgres_warehouse
    warehouse.create_unpublished_views(orders_manifest(tmp_path / "manifest.json"))
    with psycopg.connect(warehouse.url) as connection:
        assert connection.execute(
            "select has_schema_privilege('api_rw', 'marts', 'USAGE'), "
            "has_table_privilege('api_rw', 'marts.fct_orders', 'SELECT')"
        ).fetchone() == (False, False)
        assert connection.execute(
            "select has_schema_privilege('warehouse_reader', 'marts', 'USAGE'), "
            "has_table_privilege('warehouse_reader', 'marts.fct_orders', 'SELECT')"
        ).fetchone() == (True, True)


def test_bootstrap_applies_both_server_timeouts(
    postgres_warehouse: PostgresWarehouse,
    server: Database,
    tmp_path: Path,
) -> None:
    warehouse = postgres_warehouse
    with psycopg.connect(warehouse.url) as connection:
        connection.execute(
            "create table public.bootstrap_limits "
            "(lock_limit text, statement_limit text)"
        )
        connection.execute("""create function public.capture_limits()
            returns event_trigger
            language plpgsql as $$begin
                insert into public.bootstrap_limits values (
                    current_setting('lock_timeout'),
                    current_setting('statement_timeout'));
            end$$""")
    with psycopg.connect(warehouse_url(server, "postgres")) as connection:
        connection.execute(
            "create event trigger bootstrap_limits on ddl_command_start "
            "execute function public.capture_limits()"
        )
    try:
        warehouse.create_unpublished_views(orders_manifest(tmp_path / "manifest.json"))
        with psycopg.connect(warehouse.url) as connection:
            assert connection.execute(
                "select distinct lock_limit, statement_limit "
                "from public.bootstrap_limits"
            ).fetchall() == [("5s", "10s")]
    finally:
        with psycopg.connect(warehouse_url(server, "postgres")) as connection:
            connection.execute("drop event trigger bootstrap_limits")
        with psycopg.connect(warehouse.url) as connection:
            connection.execute("drop function public.capture_limits()")
            connection.execute("drop table public.bootstrap_limits")


@pytest.mark.parametrize("kind", ["lock", "database", "missing", "json", "deep_json"])
def test_bootstrap_refusals_name_the_actual_cause(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    kind: str,
) -> None:
    import socket

    from psycopg.conninfo import make_conninfo

    warehouse = postgres_warehouse
    manifest = orders_manifest(tmp_path / "manifest.json")
    expected = {
        "lock": "serving_bootstrap_timeout",
        "database": "serving_database_unavailable",
        "missing": "serving_manifest_unreadable",
        "json": "serving_manifest_invalid",
        "deep_json": "serving_manifest_invalid",
    }[kind]
    if kind == "missing":
        manifest.unlink()
    elif kind == "json":
        manifest.write_text("not json")
    elif kind == "deep_json":
        manifest.write_text("[" * 100000 + "0" + "]" * 100000)
    with socket.socket() as unavailable, psycopg.connect(warehouse.url) as blocker:
        if kind == "database":
            unavailable.bind(("127.0.0.1", 0))
            warehouse = PostgresWarehouse(
                url=make_conninfo(warehouse.url, port=unavailable.getsockname()[1])
            )
        if kind == "lock":
            blocker.execute(
                "select pg_advisory_xact_lock(hashtext('metrics_book.serving'))"
            )
        with pytest.raises(ServingRefusalError) as refused:
            warehouse.create_unpublished_views(manifest)
    document = json.loads(str(refused.value))
    assert document["code"] == expected
    assert document["field"] and document["rule"] and document["suggestion"]
    if kind in {"lock", "database"}:
        assert "Correct the manifest contracts" not in document["suggestion"]


@pytest.mark.parametrize(
    "kind",
    [
        "TIMESTAMP(3) WITH TIME ZONE",
        "character varying(32)",
        "TIME(3) WITHOUT TIME ZONE",
    ],
)
def test_common_postgres_contracts_keep_their_names_and_types(
    postgres_warehouse: PostgresWarehouse,
    tmp_path: Path,
    kind: str,
) -> None:
    manifest = orders_manifest(tmp_path / "manifest.json")
    document = json.loads(manifest.read_text())
    node = document["nodes"]["model.acme.fct_orders"]
    node["alias"] = "FCT_Orders"
    node["columns"] = {"Event_Time": {"name": "Event_Time", "data_type": kind}}
    manifest.write_text(json.dumps(document))
    postgres_warehouse.create_unpublished_views(manifest)
    with psycopg.connect(postgres_warehouse.reader_url) as connection:
        result = connection.execute('select "Event_Time" from marts."FCT_Orders"')
        assert result.fetchall() == []
        assert result.description[0].name == "Event_Time"
        assert (
            result.description[0].type_code
            == {
                "TIMESTAMP(3) WITH TIME ZONE": 1184,
                "character varying(32)": 1043,
                "TIME(3) WITHOUT TIME ZONE": 1083,
            }[kind]
        )
