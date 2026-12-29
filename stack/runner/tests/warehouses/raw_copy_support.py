"""A project on BigQuery with raw data and dbt snapshots, for `copy_raw`.

The project and its cloud are cloud_build_support's. The raw tables are what the
runner's own load job wrote with real dlt, moved into the cloud's folder with the types
BigQuery would have for them.
"""

import json
import os
import shutil
import time
from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import duckdb
import pyarrow as pa
import pytest
import yaml
from cloud_build_support import INSTALLATION, SETTINGS, Shop
from marts_copy_support import child_script, key_digest
from saved_folder import SavedFolder

from metrics_book.project import load_project
from metrics_book_runner.context import JobContext
from metrics_book_runner.dbt_parse import KEPT_PARSE
from metrics_book_runner.jobs import copy_raw, load
from metrics_book_runner.warehouses import load_warehouse, raw_copy
from metrics_book_runner.warehouses.bigquery import INSTALLATION_LABEL, OWNER_VARIABLE

ORDERS = [(1, "ann"), (2, "bo"), (3, "ann")]
# The first resource goes on from a cursor and would load a row twice if it were lost.
# The second is loaded whole.
PIPELINE = """
import json
import os
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal

import dlt

FILE = {file!r}


@dlt.source(name="shop")
def source():
    @dlt.resource(
        primary_key="order_id",
        write_disposition="append",
        columns={{
            "price": {{"data_type": "decimal", "precision": 38, "scale": 2}},
            "units": {{"data_type": "wei"}},
            "shelf": {{"data_type": "bigint", "precision": 16}},
            "exact": {{"data_type": "decimal", "precision": 38, "scale": 18}},
            "at": {{"data_type": "timestamp"}},
            "local": {{"data_type": "timestamp", "timezone": False}},
        }},
    )
    def orders(cursor=dlt.sources.incremental("order_id")):
        for id, customer in json.load(open(FILE)):
            if cursor.last_value is None or id > cursor.last_value:
                yield {{
                    "order_id": id,
                    "customer": customer,
                    "price": Decimal("12345678901234567890.25"),
                    "units": Decimal(10**30 + id),
                    "shelf": id,
                    "exact": Decimal("1.000000000000000001"),
                    "at": datetime(2026, 1, 1, 12, 30, 0, 123456, tzinfo=UTC),
                    "local": datetime(2026, 1, 1, 12, 30, 0, 123456),
                    "day": date(2026, 1, 1),
                    "hour": time(12, 30, 0, 5),
                    "photo": b"\\x00\\xff",
                    "weight": 0.1,
                    "paid": True,
                    "nothing": None if id % 2 else "odd",
                    "note": "",
                    "lines": [{{"sku": "a", "count": id}}, {{"sku": "b", "count": 1}}],
                }}

    @dlt.resource(
        write_disposition="replace", columns={{"tags": {{"data_type": "json"}}}}
    )
    def customers():
        for name in sorted({{customer for _, customer in json.load(open(FILE))}}):
            yield {{"name": name, "tags": {{"vip": [1, 2.5, None], "name": name}}}}

    return orders, customers
"""
SNAPSHOT = """
{{% snapshot {name} %}}
{{{{ config(unique_key='order_id', strategy='check', check_cols=['customer']{own}) }}}}
select order_id, customer from {{{{ source('shop', 'orders') }}}}
{{% endsnapshot %}}
"""
TIMES = pa.timestamp("us", "UTC")
SNAPSHOT_SCHEMA = pa.schema(
    [
        ("order_id", pa.int64()),
        ("customer", pa.string()),
        ("dbt_scd_id", pa.string()),
        ("dbt_updated_at", TIMES),
        ("dbt_valid_from", TIMES),
        ("dbt_valid_to", TIMES),
    ]
)
# DuckDB's types, as the core's dlt destination for BigQuery makes them there.
CLOUD_TYPES = {
    "DECIMAL(38,2)": pa.decimal128(31, 2),
    "DECIMAL(38,0)": pa.decimal256(76, 38),
    "DECIMAL(38,18)": pa.decimal256(38, 18),
    "SMALLINT": pa.int64(),
    "BIGINT": pa.int64(),
    "TIMESTAMP": TIMES,
    "TIMESTAMP WITH TIME ZONE": TIMES,
    "JSON": pa.json_(),
}


def write_arrow(path: Path, table: Any) -> None:
    """The table as BigQuery has it. One that did not change keeps its time."""
    if path.exists():
        with pa.ipc.open_stream(path.read_bytes()) as reader:
            if reader.read_all().equals(table):
                return
        # The times are in milliseconds.
        time.sleep(0.002)
    with pa.ipc.new_stream(path, table.schema) as writer:
        writer.write_table(table)


def in_cloud_types(connection: duckdb.DuckDBPyConnection, name: str) -> Any:
    kinds = connection.execute(
        "select column_name, data_type from duckdb_columns() "
        "where schema_name = 'raw_shop' and table_name = ? order by column_index",
        [name],
    ).fetchall()
    found = connection.execute(f'select * from raw_shop."{name}" order by all')
    table = found.to_arrow_table()
    for position, (column, kind) in enumerate(kinds):
        if kind in CLOUD_TYPES:
            values = table.column(column)
            wanted = CLOUD_TYPES[kind]
            if kind == "TIMESTAMP":
                values = values.cast(pa.timestamp("us")).cast(TIMES)
            elif kind == "JSON":
                values = pa.chunked_array([pa.array(values.to_pylist(), wanted)])
            else:
                values = values.cast(wanted)
            table = table.set_column(position, column, values)
    return table.combine_chunks()


class RawShop(Shop):
    """A shop with one pipeline, whose cloud has what the pipeline loaded."""

    def __init__(self, folder: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        super().__init__(folder, monkeypatch)
        self.source_file = folder / "orders.json"
        self.cloud_file = folder / "cloud.duckdb"
        self.build_file = folder / "build" / "build.duckdb"
        package = self.project.root / "pipelines/shop"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text(
            PIPELINE.format(file=str(self.source_file))
        )
        snapshots = self.project.root / "transform/snapshots"
        snapshots.mkdir()
        (snapshots / "order_history.sql").write_text(
            SNAPSHOT.format(name="order_history", own="").strip()
        )
        monkeypatch.setattr(
            raw_copy, "CHILD_SCRIPT", child_script(self.cloud.folder, "raw_copy_child")
        )
        self.dataset("raw_shop")

    def dataset(self, name: str, **labels: str) -> None:
        self.cloud.create_dataset(
            name, "EU", {INSTALLATION_LABEL: INSTALLATION, **labels}
        )

    def use(self, kind: str, **settings: object) -> None:
        path = self.project.root / "stack.yml"
        stack = yaml.safe_load(path.read_text())
        stack["warehouse"] = {"type": kind, "settings": settings}
        path.write_text(yaml.safe_dump(stack, sort_keys=False))
        self.project = load_project(self.project.root)

    def fresh(self) -> Any:
        """The warehouse of the type the project has now."""
        if self.project.stack.warehouse.type == "bigquery":
            return super().fresh()
        return load_warehouse(self.project.stack.warehouse)

    def load(self, path: Path, rows: Sequence[tuple[int, str]]) -> JobContext:
        """The runner's load job, into the DuckDB file at path."""
        self.source_file.write_text(json.dumps(rows))
        self.use("duckdb", path=str(path))
        context = self.context()
        load.run(context)
        return context

    def load_in_cloud(self, rows: Sequence[tuple[int, str]]) -> None:
        self.load(self.cloud_file, rows)
        with duckdb.connect(str(self.cloud_file), read_only=True) as connection:
            connection.execute("set TimeZone = 'UTC'")
            names = connection.execute(
                "select table_name from duckdb_tables() where schema_name = 'raw_shop'"
            ).fetchall()
            for (name,) in names:
                write_arrow(
                    self.cloud.folder / "raw_shop" / f"{name}.arrow",
                    in_cloud_types(connection, name),
                )
        self.cloud.source(rows)
        self.use("bigquery", **SETTINGS)

    def snapshot_in_cloud(
        self, rows: Sequence[Mapping[str, Any]], *, dataset: str = "public"
    ) -> None:
        table = pa.Table.from_pylist(list(rows), schema=SNAPSHOT_SCHEMA)
        write_arrow(self.cloud.folder / dataset / "order_history.arrow", table)

    def copy(self, **arguments: object) -> dict[str, Any]:
        """Runs the job, and returns what its last step says."""
        for path in self.cloud.folder.glob("saw*.json"):
            path.unlink()
        self.last = self.context(**arguments)
        copy_raw.run(self.last)
        return self.said()

    def said(self) -> dict[str, Any]:
        return dict(self.step(self.last, "copy_raw")["detail"])

    def results(self) -> dict[str, str]:
        return {each["table"]: each["result"] for each in self.said()["tables"]}

    def refused(self, error: type[Exception], **arguments: object) -> Any:
        with pytest.raises(error) as raised:
            self.copy(**arguments)
        return raised.value

    def built(self, sql: str) -> list[tuple[Any, ...]]:
        """What the build file answers."""
        with duckdb.connect(str(self.build_file), read_only=True) as connection:
            connection.execute("set TimeZone = 'UTC'")
            return connection.execute(sql).fetchall()

    def queried(self) -> list[str]:
        """The tables the last copy asked BigQuery for."""
        paths = sorted(self.cloud.folder.glob("saw_*.json"))
        return [
            query["mart"]
            for path in paths
            for query in json.loads(path.read_text())["queries"]
        ]


@pytest.fixture(scope="session")
def loaded(tmp_path_factory: pytest.TempPathFactory) -> RawShop:
    """A shop whose cloud has the first load, which each test takes a copy of."""
    with pytest.MonkeyPatch.context() as patch:
        shop = RawShop(tmp_path_factory.mktemp("loaded"), patch)
        shop.load_in_cloud(ORDERS)
    return shop


def first_load(
    loaded: RawShop, folder: Path, monkeypatch: pytest.MonkeyPatch
) -> RawShop:
    """A shop in folder whose cloud has a copy of the first load."""
    shop = RawShop(folder, monkeypatch)
    shutil.copy(loaded.cloud_file, shop.cloud_file)
    for table in (loaded.cloud.folder / "raw_shop").glob("*.arrow"):
        shutil.copy(table, shop.cloud.folder / "raw_shop")
    shop.cloud.source(ORDERS)
    return shop


@pytest.fixture
def unserved(
    loaded: RawShop, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> RawShop:
    return first_load(loaded, tmp_path, monkeypatch)


@dataclass(frozen=True)
class ServedShop:
    """What the first run of a shop in the cloud left: its folder, and what the worker
    and the stand-ins of BigQuery and Postgres hold in memory. The owner's credential
    is the run's own, so a test that looks for it in the run's records can find it."""

    folder: SavedFolder
    owner: str
    ledger: Any
    cloud: dict[str, Any]
    parse: Any

    @classmethod
    def of(cls, folder: Path, shop: RawShop) -> "ServedShop":
        return cls(
            SavedFolder.of(folder),
            os.environ[OWNER_VARIABLE],
            deepcopy(shop.ledger),
            deepcopy(vars(shop.cloud)),
            KEPT_PARSE._kept,
        )

    def shop(self, monkeypatch: pytest.MonkeyPatch) -> RawShop:
        """The shop as the run left it. No test meets what another one did to it."""
        shutil.rmtree(self.folder.folder)
        self.folder.folder.mkdir()
        shop = RawShop(self.folder.folder, monkeypatch)
        monkeypatch.setenv(OWNER_VARIABLE, self.owner)
        self.folder.restore()
        saw = json.loads((shop.cloud.folder / "saw.json").read_text())
        assert saw["key_digest"] == key_digest(json.loads(self.owner)["private_key"])
        shop.ledger = deepcopy(self.ledger)
        vars(shop.cloud).update(deepcopy(self.cloud))
        # The worker's own, since the last run of its commit was this one.
        monkeypatch.setattr(KEPT_PARSE, "_kept", self.parse)
        shop.project = load_project(shop.project.root)
        shop.warehouse = shop.fresh()
        return shop


@pytest.fixture(scope="session")
def served_shops() -> list[ServedShop]:
    return []


@pytest.fixture
def shop(
    loaded: RawShop,
    served_shops: list[ServedShop],
    tmp_path_factory: pytest.TempPathFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> RawShop:
    """A shop that BigQuery built and DuckDB serves, with a snapshot. The run is a real
    one, made once for each worker; each test gets a copy of all it left."""
    if not served_shops:
        folder = tmp_path_factory.mktemp("served").resolve()
        monkeypatch.setenv("BUILD_ARTIFACTS_URI", (folder / "artifacts").as_uri())
        first = first_load(loaded, folder, monkeypatch)
        first.run()
        first.snapshot_in_cloud([version(1, "al", ended=True), version(1, "ann")])
        served_shops.append(ServedShop.of(folder, first))
    (served,) = served_shops
    monkeypatch.setenv(
        "BUILD_ARTIFACTS_URI", (served.folder.folder / "artifacts").as_uri()
    )
    return served.shop(monkeypatch)


def version(id: int, customer: str, *, ended: bool = False) -> dict[str, Any]:
    """One row of the snapshot's history."""
    at = datetime(2025, 6, id, tzinfo=UTC)
    return {
        "order_id": id,
        "customer": customer,
        "dbt_scd_id": f"{customer}-{id}",
        "dbt_updated_at": at,
        "dbt_valid_from": at,
        "dbt_valid_to": datetime(2025, 7, 1, tzinfo=UTC) if ended else None,
    }
