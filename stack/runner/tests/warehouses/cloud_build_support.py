"""A project that builds in BigQuery, with everything real but BigQuery, dbt's build
and, for the tests without a container, the app database.

The cloud is a folder: one folder for each dataset with its labels and access, and an
Arrow file for each table. `LocalCloud` is the driver the warehouse uses, `marts_copy`
reads the same files through the stand-in of marts_copy_support, and `dbt build` is a
script that fills them from `source.json`, as the project's models would. Everything
else is the runner's: the transform and publish jobs, dbt's own parse of the project
for BigQuery, the lake steps, the DuckLake, the sealed generations and what is served.
"""

import json
import os
import re
import shutil
import sys
import textwrap
import time
from collections import Counter
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import duckdb
import pyarrow as pa
import pytest
import yaml
from bigquery_support import (
    CONFIG,
    INSTALLATION,
    throwaway_service_account,
)
from cloud_build_dbt import partition_id, read_table
from google.cloud import bigquery
from marts_copy_support import child_script
from psycopg.pq import TransactionStatus
from runner_support import GIT_SHA, REPOSITORY, write_project
from warehouses_support import served_path

from metrics_book.project import Project, WarehouseConfig, load_project
from metrics_book_runner.artifacts import LATEST_BUILD
from metrics_book_runner.baseline import CUT_OFF_BUILDS, UNKNOWN_BUILD
from metrics_book_runner.catalog import dbt as catalog_dbt
from metrics_book_runner.context import JobContext, secret_values
from metrics_book_runner.jobs import publish, transform
from metrics_book_runner.warehouses import (
    WarehouseChildMonitor,
    cloud_sql,
    load_warehouse,
    marts_copy,
)
from metrics_book_runner.warehouses.bigquery import (
    OWNER_VARIABLE,
    BigQueryDriver,
    BigQueryWarehouse,
    TableInfo,
)
from metrics_book_runner.warehouses.cloud_build import SAME_COMMIT, CloudBuildWarehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.raw_copies import OUTDATED
from metrics_book_runner.warehouses.run_schemas import run_schema

__all__ = ["Shop", "run_schema"]

SETTINGS = {**CONFIG.settings, "max_bytes_billed_per_query": 10**9}
ASSETS = REPOSITORY / "apps/cli/src/metrics_book/assets/project"
MODELS = {
    "staging/stg_orders.sql": """
        {{ config(materialized='table') }}
        select order_id, customer from {{ source('shop', 'orders') }}
    """,
    "marts/fct_orders.sql": """
        {{ config(materialized='incremental', unique_key='order_id',
                  sorted_by='order_id') }}
        select order_id, customer from {{ ref('stg_orders') }}
        {% if is_incremental() %}
        where order_id not in (select order_id from {{ this }})
        {% endif %}
    """,
    "marts/dim_customers.sql": """
        {{ config(materialized='table') }}
        select distinct customer from {{ ref('stg_orders') }}
    """,
    "schema.yml": """
        version: 2
        sources:
          - name: shop
            schema: raw_shop
            tables: [{name: orders}]
        models:
          - name: fct_orders
            columns:
              - {name: order_id, data_type: int64, data_tests: [unique]}
              - {name: customer, data_type: string}
          - name: dim_customers
            columns: [{name: customer, data_type: string}]
    """,
}
# A mart that only the tests of incremental copies add.
VISITS = """
    {{{{ config(materialized='incremental', unique_key='visit_id',
              partition_by={{'field': 'visited_at', 'data_type': '{kind}',
                            'granularity': '{grain}'}}) }}}}
    select order_id as visit_id, visited_at, shop from {{{{ ref('stg_orders') }}}}
"""
# `dbt build` and `dbt docs generate`: what they leave behind, without BigQuery.
DBT = """
import json, sys
from pathlib import Path

sys.path.insert(0, {tests!r})
from cloud_build_dbt import stand_in_dbt

stand_in_dbt(Path({cloud!r}), sys.argv[1:])
"""


def api_type(kind: Any) -> dict[str, str]:
    """A column's type as BigQuery's API writes it, from the Arrow file's."""
    if pa.types.is_list(kind):
        return {**api_type(kind.value_type), "mode": "REPEATED"}
    if pa.types.is_decimal(kind):
        big = pa.types.is_decimal256(kind)
        named = {"type": "BIGNUMERIC" if big else "NUMERIC"}
        if (kind.precision, kind.scale) == ((76, 38) if big else (38, 9)):
            return named
        sizes = {"precision": str(kind.precision), "scale": str(kind.scale)}
        return {**named, **sizes}
    names = {
        pa.int64(): "INTEGER",
        pa.float64(): "FLOAT",
        pa.bool_(): "BOOLEAN",
        pa.string(): "STRING",
        pa.binary(): "BYTES",
        pa.date32(): "DATE",
        pa.time64("us"): "TIME",
        pa.timestamp("us"): "DATETIME",
        pa.timestamp("us", "UTC"): "TIMESTAMP",
        pa.json_(): "JSON",
    }
    return {"type": names[kind]}


class LocalCloud:
    """The BigQueryDriver over the folder."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        folder.mkdir()
        self.script()
        self.source([])
        self.copied: list[tuple[str, str]] = []
        # Each reading of partitions, as the dataset and the marts it asked for.
        self.readings: list[tuple[str, tuple[str, ...]]] = []
        self.visits([])
        # Added to each count of rows BigQuery gives, for a copy that then differs.
        self.miscount = 0
        # The record of the partitions does not show what dbt wrote.
        self.late = False
        self.answered: list[tuple[Any, ...]] = []
        # The most each reading of dlt's stored schemas may bill.
        self.stored_reads: list[int] = []

    def script(self, **script: Any) -> None:
        """What the next build and copy do beyond answering."""
        (self.folder / "script.json").write_text(json.dumps(script))

    def source(self, rows: Sequence[tuple[int, str]]) -> None:
        """What the project's source holds now."""
        (self.folder / "source.json").write_text(
            json.dumps([{"order_id": id, "customer": name} for id, name in rows])
        )

    def visits(
        self, merge: Sequence[tuple[int, str | None, str]], delete: Sequence[int] = ()
    ) -> None:
        """What the next build does to the mart of visits."""
        (self.folder / "visits.json").write_text(
            json.dumps({"merge": merge, "delete": delete})
        )

    def visit_rows(self, run_id: str) -> list[tuple[Any, ...]]:
        """The run's own table of visits, row by row."""
        table = read_table(self.folder / run_schema(run_id) / "fct_visits.arrow")
        return sorted(tuple(row.values()) for row in table.to_pylist())

    def rows(self, dataset: str, table: str) -> list[Any]:
        found = read_table(self.folder / dataset / f"{table}.arrow").to_pylist()
        return [row["order_id"] for row in found]

    def runs(self) -> set[str]:
        return {name for name in self.list_datasets() if name.startswith("marts__")}

    def _meta(self, dataset: str) -> Path:
        return self.folder / dataset / "dataset.json"

    def dataset_exists(self, dataset: str) -> bool:
        return self._meta(dataset).exists()

    def create_dataset(
        self, dataset: str, location: str, labels: Mapping[str, str]
    ) -> None:
        (self.folder / dataset).mkdir()
        self._meta(dataset).write_text(
            json.dumps({"labels": dict(labels), "owned": True})
        )

    def dataset_labels(self, dataset: str) -> dict[str, str]:
        return dict(json.loads(self._meta(dataset).read_text())["labels"])

    def dataset_owned(self, dataset: str) -> bool:
        return bool(json.loads(self._meta(dataset).read_text())["owned"])

    def delete_dataset(self, dataset: str) -> None:
        shutil.rmtree(self.folder / dataset)

    def list_datasets(self, *, include_all: bool = False) -> tuple[str, ...]:
        return tuple(
            sorted(path.parent.name for path in self.folder.glob("*/dataset.json"))
        )

    def table_names(self, dataset: str) -> frozenset[str]:
        return frozenset(path.stem for path in (self.folder / dataset).glob("*.arrow"))

    def view_kinds(self, dataset: str) -> dict[str, str]:
        views = {path.stem for path in (self.folder / dataset).glob("*.sql")}
        return dict.fromkeys(views - self.table_names(dataset), "view")

    def list_tables(self, dataset: str) -> tuple[TableInfo, ...]:
        kinds = {
            **self.view_kinds(dataset),
            **dict.fromkeys(self.table_names(dataset), "table"),
        }
        return tuple(TableInfo(name, kinds[name], 10) for name in sorted(kinds))

    def table(self, dataset: str, name: str) -> bigquery.Table | None:
        if name not in self.table_names(dataset):
            return None
        held = read_table(self.folder / dataset / f"{name}.arrow")
        file = self.folder / dataset / f"{name}.arrow"
        partitioned: dict[str, Any] = {
            "lastModifiedTime": str(file.stat().st_mtime_ns // 10**6)
        }
        if marks := self.partitioned(dataset, name):
            partitioned = {
                "timePartitioning": {
                    "type": marks["grain"].upper(),
                    "field": marks["field"],
                },
                "requirePartitionFilter": marks["filter"],
                "lastModifiedTime": str(marks["written"] // 1000),
            }
        found: bigquery.Table = bigquery.Table.from_api_repr(
            {
                "tableReference": {
                    "projectId": "test",
                    "datasetId": dataset,
                    "tableId": name,
                },
                "type": "TABLE",
                "numRows": str(held.num_rows + self.miscount),
                "numBytes": str(held.nbytes),
                **partitioned,
                "schema": {
                    "fields": [
                        {"name": field.name, **api_type(field.type)}
                        for field in held.schema
                    ]
                },
            }
        )
        return found

    def copy_table(
        self, name: str, source: str, destination: str, location: str, stopped: Any
    ) -> None:
        self.copied.append((source, name))
        if marks := self.partitioned(source, name):
            now = time.time_ns() // 1000
            marks["times"] = dict.fromkeys(marks["times"], now)
            # A copy job's own time need not be its partitions'.
            marks["written"] = now + 5000
            path = self.folder / destination / f"{name}.partitions.json"
            path.write_text(json.dumps(marks))
        shutil.copyfile(
            self.folder / source / f"{name}.arrow",
            self.folder / destination / f"{name}.arrow",
        )

    def partitioned(self, dataset: str, name: str) -> dict[str, Any] | None:
        path = self.folder / dataset / f"{name}.partitions.json"
        found: dict[str, Any] | None = (
            json.loads(path.read_text()) if path.exists() else None
        )
        return found

    def query(
        self, sql: str, parameters: Sequence[Any] = (), *, most_bytes: int
    ) -> list[tuple[Any, ...]]:
        """INFORMATION_SCHEMA.PARTITIONS of the marts asked for, or what dlt stored."""
        if version := re.search(r"from `(\w+)`\.`_dlt_version`", sql):
            assert sql == cloud_sql.bigquery_stored_schemas(version[1])
            self.stored_reads.append(most_bytes)
            with duckdb.connect() as connection:
                held = read_table(self.folder / version[1] / "_dlt_version.arrow")
                connection.register("held", held)
                return connection.execute(
                    sql.replace(f"`{version[1]}`.`_dlt_version`", "held")
                ).fetchall()
        asked = re.fullmatch(
            r"select table_name, partition_id, total_rows, total_logical_bytes, "
            r"last_modified_time from `(\w+)`\.INFORMATION_SCHEMA\.PARTITIONS "
            r"where table_name in unnest\(@names\) and partition_id is not null",
            sql,
        )
        assert asked is not None, sql
        (names,) = parameters
        self.readings.append((asked[1], tuple(names.values)))
        if self.late and self.readings[-2:-1] and self.readings[-2][0] == asked[1]:
            return self.answered
        found = []
        for name in names.values:
            if marks := self.partitioned(asked[1], name):
                table = read_table(self.folder / asked[1] / f"{name}.arrow")
                days = table.column(marks["field"]).to_pylist()
                counted = Counter(partition_id(day, marks["grain"]) for day in days)
                found += [
                    (
                        name,
                        id,
                        rows,
                        rows * 100,
                        datetime(1970, 1, 1, tzinfo=UTC)
                        + timedelta(microseconds=marks["times"][id]),
                    )
                    for id, rows in counted.items()
                ]
        self.answered = found
        return found


class LocalBuild(BigQueryWarehouse):
    def __init__(self, config: WarehouseConfig, cloud: LocalCloud) -> None:
        super().__init__(config)
        self.cloud = cloud
        self.monitored: list[str] = []

    def monitor_child(self, kind: str) -> WarehouseChildMonitor | None:
        self.monitored.append(kind)
        return super().monitor_child(kind)

    def _driver(self) -> BigQueryDriver:
        return self.cloud  # type: ignore[return-value]


class LocalCloudBuild(CloudBuildWarehouse):
    """The production object with a build half that reaches the folder."""

    def __init__(self, config: WarehouseConfig, cloud: LocalCloud) -> None:
        super().__init__(config)
        self.local = LocalBuild(config, cloud)
        self.__dict__["build"] = self.local


class Ledger:
    """The app database's answers to a transform and a publish, from the steps it was
    given. For tests that start no container; it knows only these statements."""

    autocommit = True
    broken = False

    def __init__(self) -> None:
        self.info = SimpleNamespace(transaction_status=TransactionStatus.IDLE)
        self.steps: list[dict[str, Any]] = []
        # The commit of each run.
        self.shas: dict[str, str] = {}
        self.daily_limit: int | None = None
        self.reserved: list[int] = []
        # With a limit in the policy each dlt and dbt child is monitored: the one that
        # runs now, the jobs it submitted, and the bytes of those that ended.
        self.policy_limit: int | None = None
        self.child: tuple[UUID, datetime, int] | None = None
        self.submissions: list[tuple[str, str, str, str | None]] = []
        self.observed: list[int] = []
        self.installation = INSTALLATION
        self.trigger = "manual"
        self.answer: list[Any] = []

    @contextmanager
    def transaction(self) -> Iterator[None]:
        yield

    @contextmanager
    def cursor(self) -> Iterator[Any]:
        yield SimpleNamespace(
            executemany=lambda *_: None, execute=lambda *_, **__: None
        )

    def of(self, run_id: str, name: str) -> dict[str, Any] | None:
        found = [s for s in self.steps if (s["run_id"], s["name"]) == (run_id, name)]
        return found[-1] if found else None

    def served(self) -> list[Any]:
        return [
            (step["id"], step["kind"], step["detail"])
            for step in self.steps
            if step["kind"] in ("publish", "rollback") and step["status"] == "passed"
        ]

    def execute(self, statement: str, parameters: Any = ()) -> "Ledger":
        self.answer = self._answer(" ".join(statement.split()), parameters)
        return self

    def _answer(self, sql: str, parameters: Any) -> list[Any]:
        if sql.startswith("insert into run_step"):
            run_id, name, kind, _, wall_ms, *_, status, detail, _log = parameters
            held = detail if isinstance(detail, dict) else getattr(detail, "obj", None)
            self.steps.append(
                {
                    "id": len(self.steps) + 1,
                    "run_id": run_id,
                    "name": name,
                    "kind": kind,
                    "status": status,
                    "wall_ms": wall_ms,
                    "detail": json.loads(json.dumps(held or {}, default=str)),
                }
            )
            return []
        if sql.startswith("update run_step set detail = detail || %s::jsonb"):
            detail, status, run_id, name = parameters
            if step := self.of(run_id, name):
                step["detail"].update(json.loads(detail))
                step["status"] = status or step["status"]
            return []
        if sql.startswith("update run_step set detail = detail || %s where id"):
            detail, id = parameters
            self.steps[id - 1]["detail"].update(detail.obj)
            return []
        saved = [
            (step["id"], step["run_id"])
            for step in self.steps
            if step["name"] == "dbt build" and "artifact_sha256" in step["detail"]
        ]
        if sql == " ".join(SAME_COMMIT.split()):
            built = [run for _, run in saved if (self.shas.get(run),) == parameters]
            return [(built[-1],)] if built else []
        if sql == LATEST_BUILD:
            return saved[-1:]
        if sql == UNKNOWN_BUILD:
            # Every build here has a select step.
            return [(False,)]
        if sql == CUT_OFF_BUILDS:
            return [
                (step["detail"]["building"],)
                for step in self.steps
                if step["name"] == "dbt select"
                and step["id"] > parameters["latest"]
                and "building" in step["detail"]
            ]
        if sql.startswith("select exists (select from run_step s join run r"):
            return [(any(step["kind"] == "dbt_build" for step in self.steps),)]
        if sql.startswith("select s.id, s.status, r.git_sha, r.status"):
            step = self.of(parameters[0], "dbt build")
            digest = step and step["detail"].get("artifact_sha256")
            return (
                [
                    (
                        step["id"],
                        step["status"],
                        self.shas[parameters[0]],
                        "running",
                        None,
                        digest,
                        "manual",
                    )
                ]
                if step
                else []
            )
        if sql.startswith("select r.git_sha, s.detail ? 'selection'"):
            step = self.of(parameters[0], "dbt build")
            assert step is not None
            return [(self.shas[parameters[0]], "selection" in step["detail"])]
        if sql == OUTDATED:
            built = self.of(parameters["served"], parameters["prepared"])
            if built is None or built["status"] != "passed":
                return []
            whole = [
                step["id"]
                for step in self.steps
                if (step["name"], step["status"]) == (parameters["copied"], "passed")
                and step["detail"]["plan"] is False
            ]
            begun = [
                step["id"]
                for step in self.steps
                if step["name"] == parameters["started"]
            ]
            last_copy, last_start = max([0, *whole]), max([0, *begun])
            if last_copy > max(built["id"], last_start):
                return []
            return [(last_start > last_copy,)]
        if sql.startswith("select status from run_step where run_id = %s and name"):
            step = self.of(*parameters)
            return [(step["status"],)] if step else []
        if sql.startswith("select s.id,s.kind,s.detail from run_step"):
            return self.served()
        if sql.startswith("select run_id from (select distinct on (chain)"):
            return [(detail["run_id"],) for _, _, detail in self.served()]
        if "public.warehouse_resource_reserve" in sql:
            self.reserved.append(parameters[1])
            limit = self.daily_limit if self.policy_limit is None else self.policy_limit
            spent = sum(self.reserved) + sum(self.observed)
            return [(limit is None or spent <= limit,)]
        if sql == "select trigger from run where id = %s":
            return [(self.trigger,)]
        if sql == "select 1 from run where id = %s":
            return [(1,)] if parameters[0] in self.shas else []
        if "public.installation" in sql:
            return [(self.installation,)]
        if "public.warehouse_resource_p" in sql or "clock_timestamp" in sql:
            return self._monitored(sql, parameters)
        if sql.startswith("select type, version from record_publish_change"):
            return []
        if "pg_locks" in sql:
            return [(True,)]
        if "sync_generation_leased" in sql:
            return [(False,)]
        unanswered = (
            "publish_intent",
            "alert_check_enqueue",
            # Whether the run loaded, for the words of a refusal (baseline.py).
            "select 1 from run_step where run_id = %s and kind = 'ops'",
            # What artifacts.retain keeps beside the published runs' bundles.
            "select detail->>'run_id' from run_step where kind = 'rollback'",
            "select r.id::text from run r join run_step s",
        )
        assert any(known in sql for known in unanswered), sql
        return []

    def _monitored(self, sql: str, parameters: Any) -> list[Any]:
        """The daily limit and the one child that is followed under it, as migration
        0078's functions keep them."""
        spent = sum(self.reserved) + sum(self.observed)
        if "warehouse_resource_policy" in sql:
            return [] if self.policy_limit is None else [(self.policy_limit,)]
        if "clock_timestamp" in sql:
            return [(datetime.now(UTC),)]
        if "pipeline_pending" in sql:
            return [] if self.child is None else [self.child]
        limit = self.policy_limit or 0
        if "pipeline_start" in sql:
            self.child = (parameters[1], datetime.now(UTC), 0)
            self.submissions = []
            return [(spent < limit,)]
        if "pipeline_submissions" in sql:
            return self.submissions
        if "pipeline_submission(" in sql:
            self.submissions.append(tuple(parameters[2:]))
            return [(True,)]
        assert "pipeline_observe" in sql and self.child is not None, sql
        _, invocation, units, complete = parameters
        self.child = None if complete else (invocation, self.child[1], units)
        if complete:
            self.observed.append(units)
            spent += units
        return [(spent + (0 if complete else units) < limit,)]

    def fetchone(self) -> Any:
        return self.answer[0] if self.answer else None

    def fetchall(self) -> list[Any]:
        return self.answer

    def __iter__(self) -> Iterator[Any]:
        return iter(self.answer)


class Server:
    """One stack's runner, app database and volumes, for as many runs as a test makes.
    Its paths come from the environment, as the runner's do."""

    project: Project
    warehouse: Any
    ledger: Any
    git_sha = GIT_SHA
    context_class: type[JobContext] = JobContext

    def fresh(self) -> Any:
        """The warehouse as a new run of the worker loads it."""
        return load_warehouse(self.project.stack.warehouse)

    @property
    def serving(self) -> DuckdbWarehouse:
        """The DuckDB that serves: a cloud build's other half, or the warehouse."""
        half: DuckdbWarehouse = getattr(self.warehouse, "serve", self.warehouse)
        return half

    def context(self, **arguments: object) -> JobContext:
        self.warehouse = self.fresh()
        run_id = str(uuid4())
        if isinstance(self.ledger, Ledger):
            self.ledger.shas[run_id] = self.git_sha
        return self.context_class(
            connection=self.ledger,
            run_id=run_id,
            project=self.project,
            warehouse=self.warehouse,
            git_sha=self.git_sha,
            args=arguments,
            secret_values=secret_values(self.project, os.environ),
        )

    def build(self, **arguments: object) -> JobContext:
        """One run up to publish, which a failure stops."""
        context = self.context(**arguments)
        transform.run(context)
        return context

    def run(self, **arguments: object) -> str:
        context = self.build(**arguments)
        self.publish(context)
        return context.run_id

    def publish(self, context: JobContext) -> None:
        # Publish refuses full_refresh on its own: the chain hands it none.
        context.args = {}
        publish.run(context)

    def failed(self, error: type[Exception], **arguments: object) -> JobContext:
        """One run whose transform fails."""
        context = self.context(**arguments)
        with pytest.raises(error) as raised:
            transform.run(context)
        self.error = raised.value
        return context

    def roll_back(self) -> str:
        context = self.context()
        served = self.warehouse.current_run()
        target = context.warehouse.rollback()
        assert target != served
        context.record_step(
            "rollback",
            "rollback",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={"run_id": target},
        )
        return target

    def step(self, context: JobContext, name: str) -> dict[str, Any]:
        found = self.ledger.of(context.run_id, name)
        assert found is not None, name
        return dict(found)

    def step_names(self, context: JobContext) -> list[str]:
        return [
            step["name"]
            for step in self.ledger.steps
            if step["run_id"] == context.run_id
        ]

    def served_marts(self) -> dict[str, list[tuple[Any, ...]]]:
        """Every served mart, row by row."""
        run = self.warehouse.current_run()
        assert run is not None
        with duckdb.connect(
            str(served_path(self.serving)), read_only=True
        ) as connection:
            return {
                mart: sorted(
                    connection.sql(f"select * from marts.{mart}").fetchall(), key=repr
                )
                for mart in self.serving.served_marts(run)
            }


class Shop(Server):
    """The project, its cloud and its server, for as many runs as a test makes."""

    def __init__(
        self, folder: Path, monkeypatch: pytest.MonkeyPatch, connection: Any = None
    ) -> None:
        self.cloud = LocalCloud(folder / "cloud")
        self.monkeypatch = monkeypatch
        self.git_sha = GIT_SHA
        self.ledger: Any = connection or Ledger()
        for name in ("marts", "anfra_config"):
            (folder / name).mkdir(exist_ok=True)
        (folder / "anfra_config").chmod(0o750)
        for name, value in {
            "MARTS_URI": (folder / "marts").as_uri(),
            "ANFRA_CONFIG_URI": (folder / "anfra_config").as_uri(),
            "BUILD_DISK_FLOOR_BYTES": "0",
            OWNER_VARIABLE: json.dumps(throwaway_service_account()),
        }.items():
            monkeypatch.setenv(name, value)
        monkeypatch.setattr(
            "metrics_book_runner.warehouses.duckdb.DEFAULT_BUILD_PATH",
            folder / "build" / "build.duckdb",
        )
        (folder / "build").mkdir(exist_ok=True)
        monkeypatch.setattr(marts_copy, "CHILD_SCRIPT", child_script(self.cloud.folder))
        stand_in = folder / "dbt"
        stand_in.write_text(
            f"#!{sys.executable}\n"
            + DBT.format(tests=str(Path(__file__).parent), cloud=str(self.cloud.folder))
        )
        stand_in.chmod(0o755)
        monkeypatch.setattr(transform, "DBT", stand_in)
        monkeypatch.setattr(catalog_dbt, "DBT", stand_in)
        self.project = self.write_project(folder / "project")
        self.warehouse = self.fresh()

    def write_project(self, root: Path) -> Project:
        write_project(root)
        stack = yaml.safe_load((root / "stack.yml").read_text())
        stack["warehouse"] = {"type": "bigquery", "settings": SETTINGS}
        (root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))
        transform_dir = root / "transform"
        for name, text in MODELS.items():
            path = transform_dir / "models" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(textwrap.dedent(text).strip() + "\n")
        (transform_dir / "macros").mkdir()
        shutil.copy(ASSETS / "generate_schema_name.sql", transform_dir / "macros")
        (transform_dir / "dbt_project.yml").write_text(
            "name: shop\nversion: 1.0.0\nconfig-version: 2\nprofile: metrics_book\n"
        )
        self.monkeypatch.setenv("PROJECT_ROOT", str(root))
        return load_project(root)

    def add(self, model: str, config: str, sql: str) -> None:
        path = self.project.root / f"transform/models/{model}.sql"
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"{{{{ config(materialized='{config}') }}}}\n{sql}\n")

    def edit(self, model: str, old: str, new: str) -> None:
        path = self.project.root / "transform/models" / model
        text = path.read_text()
        assert text.count(old) == 1
        path.write_text(text.replace(old, new))

    def add_visits(self, kind: str = "date", grain: str = "day") -> None:
        """A second incremental mart, which has a date to be partitioned by."""
        models = self.project.root / "transform/models"
        text = textwrap.dedent(VISITS.format(kind=kind, grain=grain))
        (models / "marts/fct_visits.sql").write_text(text.strip() + "\n")
        with (models / "schema.yml").open("a") as schema:
            schema.write(
                "  - name: fct_visits\n    columns:\n"
                "      - {name: visit_id, data_type: int64}\n"
                f"      - {{name: visited_at, data_type: {kind}}}\n"
                "      - {name: shop, data_type: string}\n"
            )

    def fresh(self) -> LocalCloudBuild:
        """The warehouse as a new run of the worker loads it."""
        return LocalCloudBuild(self.project.stack.warehouse, self.cloud)

    def served_visits(self) -> list[tuple[Any, ...]]:
        """The served mart of visits, row by row, with its times in UTC."""
        with duckdb.connect(
            str(served_path(self.warehouse.serve)), read_only=True
        ) as connection:
            connection.execute("set TimeZone = 'UTC'")
            rows = connection.sql(
                "select visit_id, visited_at, shop from marts.fct_visits order by 1"
            ).fetchall()
        return rows

    def visit_queries(self) -> list[dict[str, Any]]:
        """The queries of the last copy that read the mart of visits."""
        saw = json.loads((self.cloud.folder / "saw.json").read_text())
        return [query for query in saw["queries"] if query["mart"] == "fct_visits"]

    def visits_read(self, context: JobContext) -> dict[str, Any]:
        """What the run's copy step says that it read of the mart of visits."""
        return dict(self.step(context, "marts_copy")["detail"]["marts"]["fct_visits"])

    def cloud_marts(self, run_id: str) -> dict[str, list[tuple[Any, ...]]]:
        """Every mart in the run's own dataset, row by row."""
        dataset = run_schema(run_id)
        return {
            mart: sorted(
                (
                    tuple(row.values())
                    for row in read_table(
                        self.cloud.folder / dataset / f"{mart}.arrow"
                    ).to_pylist()
                ),
                key=repr,
            )
            for mart in self.cloud.table_names(dataset)
        }

    def copied_marts(self, context: JobContext) -> set[str]:
        """The marts the run's copy asked BigQuery for."""
        if "marts_copy" not in self.step_names(context):
            return set()
        saw = json.loads((self.cloud.folder / "saw.json").read_text())
        return {query["mart"] for query in saw["queries"]}

    def served(self, mart: str = "fct_orders") -> list[Any]:
        """The served mart's rows, as anfra reads them."""
        column = "customer" if mart == "dim_customers" else "order_id"
        with duckdb.connect(
            str(served_path(self.warehouse.serve)), read_only=True
        ) as connection:
            rows = connection.sql(f"select {column} from marts.{mart} order by 1")
            return [value for (value,) in rows.fetchall()]


def lose_the_volumes(folder: Path) -> None:
    for name, mode in (("marts", 0o755), ("anfra_config", 0o750)):
        shutil.rmtree(folder / name)
        (folder / name).mkdir(mode=mode)
