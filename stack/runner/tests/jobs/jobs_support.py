"""Helpers the job tests share: runs recorded as the runner records them, their
steps, and the marts a warehouse serves."""

import os
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path

import duckdb
import psycopg
import yaml
from runner_support import GIT_SHA

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

# A staging table and a mart over it, with one test that fails when a run's
# net sales, from the fixture's dbt variables, are negative.
FIXTURE = Path(__file__).parent / "fixtures" / "transform"


def set_net_sales(project: Project, value: str) -> None:
    path = project.root / "transform" / "dbt_project.yml"
    document = yaml.safe_load(path.read_text())
    document.setdefault("vars", {})["fixture_net_sales"] = value
    path.write_text(yaml.safe_dump(document, sort_keys=False))


@dataclass(frozen=True)
class Step:
    name: str
    kind: str
    status: str
    rows: int | None
    detail: dict[str, object]
    log_tail: str | None


@dataclass(frozen=True)
class Runs:
    connection: records.Connection
    project: Project
    warehouse: Warehouse

    def start(self, job: str) -> JobContext:
        """A context for a new run of job, as the runner builds one."""
        run_id = records.start_run(
            self.connection, job=job, trigger="manual", git_sha=GIT_SHA
        )
        return JobContext(
            connection=self.connection,
            run_id=run_id,
            project=self.project,
            warehouse=self.warehouse,
            git_sha=GIT_SHA,
            args={"expected_run_id": confirmed_run(self.connection)}
            if job == "rollback"
            else {},
            secret_values=secret_values(self.project, os.environ),
        )


def steps(run_id: str) -> list[Step]:
    """The run's steps, oldest first, read apart from the run's own session, as
    a chain run through the runner has none a test can reach."""
    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        rows = connection.execute(
            "select name, kind, status, rows, detail, log_tail from run_step"
            " where run_id = %s order by id",
            (run_id,),
        ).fetchall()
    return [Step(*row) for row in rows]


def served_run(warehouse: Warehouse) -> str:
    """The run whose marts the warehouse serves."""
    run = warehouse.current_run()
    assert run is not None
    return run


def lose_locks(context: JobContext) -> None:
    """Lets go of the run's locks, as a session does when Postgres restarts."""
    context.connection.execute("select pg_advisory_unlock_all()")


def served_net_sales(warehouse: Warehouse) -> list[Decimal]:
    """The net sales of each order in the fct_orders mart the warehouse serves."""
    if isinstance(warehouse, DuckdbWarehouse):
        run = warehouse.current_run()
        assert run is not None
        served = warehouse.marts / run / "fct_orders" / "*.parquet"
        with duckdb.connect() as connection:
            relation = connection.read_parquet(str(served)).order("order_id")
            net_sales = relation.select("net_sales_excl_vat_eur").fetchall()
        return [row[0] for row in net_sales]
    assert isinstance(warehouse, PostgresWarehouse)
    assert warehouse.url is not None
    with psycopg.connect(warehouse.url) as connection:
        rows = connection.execute(
            "select net_sales_excl_vat_eur from marts.fct_orders order by order_id"
        ).fetchall()
    return [row[0] for row in rows]


def confirmed_run(connection: records.Connection) -> str:
    row = connection.execute(
        "select case when s.kind='publish' then s.run_id::text "
        "else s.detail->>'run_id' end from run_step s "
        "join run r on r.id=s.run_id where r.trigger <> 'bench' "
        "and s.status='passed' and s.kind in ('publish','rollback') "
        "order by s.started_at desc,s.id desc limit 1"
    ).fetchone()
    assert row is not None
    return str(row[0])


def clear_serving(warehouse: Warehouse) -> None:
    """Remove the serving pointer while retaining the app's recorded history."""
    if isinstance(warehouse, DuckdbWarehouse):
        (warehouse.anfra_config / "switch.json").unlink(missing_ok=True)
        (warehouse.anfra_config / "data_sources.yml").unlink(missing_ok=True)
    else:
        assert isinstance(warehouse, PostgresWarehouse)
        assert warehouse.url is not None
        with psycopg.connect(warehouse.url) as connection:
            connection.execute("delete from serving.served_run")


def declare_sample_source(root: Path) -> None:
    staging = root / "transform/models/staging"
    staging.mkdir(parents=True, exist_ok=True)
    (staging / "sample.yml").write_text(
        "version: 2\nsources:\n  - name: sample_ecommerce\n"
        "    schema: raw_sample_ecommerce\n    tables:\n      - name: orders\n"
    )
