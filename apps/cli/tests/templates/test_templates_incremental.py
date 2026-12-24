"""The template's incremental mart on duckdb equals a full rebuild after new,
late-arriving and withdrawn rows, writing only what differs.

fct_ecommerce_high_level__variant_days builds with the template's
`changed_rows` strategy (macros/changed_rows_incremental.sql)."""

import json
import shutil
from decimal import Decimal
from pathlib import Path

import duckdb
import testkit
from templates_support import install

from metrics_book import lake, marts
from metrics_book.dbt_rules.harness import Harness, dev_harness

MART = "fct_ecommerce_high_level__variant_days"
RAW = "raw_sample_ecommerce"
GONE = "receipt_withdrawn_later"
# Rows the first build does not see, by the raw table they arrive in. The sample
# ends on 24 October 2026.
LATE = {
    # The newest days.
    "orders": "created_at >= timestamptz '2026-10-21 00:00:00+00' or "
    # An order that reaches the warehouse more than a year late.
    "cast(created_at at time zone 'UTC' as date) = date '2025-03-03'",
    # Refunds and returns that move the amounts of older order days.
    "refunds": "created_at >= timestamptz '2026-09-20 00:00:00+00'",
    "returns": "requested_at >= timestamptz '2026-09-20 00:00:00+00'",
    "stock_receipts": "received_at >= timestamptz '2026-08-03 00:00:00+00' "
    "and received_at < timestamptz '2026-08-10 00:00:00+00'",
}


def project_with_template(root: Path, hub_packages: Path) -> Path:
    made = testkit.project(root)
    installed = install(made)
    assert installed.exit_code == 0, installed.output
    shutil.copytree(hub_packages / "dbt_packages", made / "transform/dbt_packages")
    shutil.copy2(hub_packages / "package-lock.yml", made / "transform/package-lock.yml")
    return made


def load(harness: Harness) -> None:
    harness.load_sample_rows()
    # The budget records no one has published yet, typed and empty.
    harness.dbt("parse")
    manifest = json.loads((harness.target / "manifest.json").read_text())
    harness.create_empty_sources(manifest)


def raw(harness: Harness, *statements: str) -> None:
    with duckdb.connect(str(harness.database)) as connection:
        for statement in statements:
            connection.execute(statement)


def hold_back(harness: Harness) -> None:
    statements = ["create schema held_back"]
    for table, condition in LATE.items():
        statements += [
            f"create table held_back.{table} as "
            f"select * from {RAW}.{table} where {condition}",
            f"delete from {RAW}.{table} where {condition}",
        ]
    # Lines arrive with their order.
    statements += [
        "create table held_back.order_lines as "
        f"select * from {RAW}.order_lines where order_id in "
        "(select order_id from held_back.orders)",
        f"delete from {RAW}.order_lines where order_id in "
        "(select order_id from held_back.orders)",
        # A receipt the source withdraws: it gives the gift card, which nothing
        # else puts on the grid, rows that must go again.
        f"insert into {RAW}.stock_receipts "
        "(receipt_id, variant_id, warehouse_id, units, unit_cost, received_at, "
        "_dlt_load_id, _dlt_id) "
        f"select '{GONE}', variant_id, 'wh_stores', 5, 1.0000, "
        "timestamptz '2026-06-01 08:00:00+00', 'test', 'test' "
        f"from {RAW}.variants where variant_id not in "
        f"(select variant_id from {RAW}.stock_receipts) "
        f"and variant_id not in (select variant_id from {RAW}.inventory_snapshots) "
        "order by variant_id limit 1",
    ]
    raw(harness, *statements)


def let_in(harness: Harness) -> None:
    raw(
        harness,
        *(
            f"insert into {RAW}.{table} by name select * from held_back.{table}"
            for table in [*LATE, "order_lines"]
        ),
        f"delete from {RAW}.stock_receipts where receipt_id = '{GONE}'",
    )


def lake_rows(harness: Harness, query: str) -> list[tuple[object, ...]]:
    with lake.connect(harness.lake, read_only=True) as connection:
        return connection.execute(query).fetchall()


def snapshot(harness: Harness) -> int:
    [(latest,)] = lake_rows(
        harness, f"select max(snapshot_id) from ducklake_snapshots('{lake.ALIAS}')"
    )
    assert isinstance(latest, int)
    return latest


def written_since(harness: Harness, before: int) -> tuple[int, int]:
    """The rows inserted into and deleted from the mart after snapshot `before`."""
    after = snapshot(harness)
    if after == before:
        return 0, 0
    counts = []
    for change in ("insertions", "deletions"):
        [(count,)] = lake_rows(
            harness,
            f"select count(*) from ducklake_table_{change}('{lake.ALIAS}', "
            f"'{lake.SCHEMA}', '{MART}', {before + 1}, {after})",
        )
        assert isinstance(count, int)
        counts.append(count)
    return counts[0], counts[1]


def date_order(harness: Harness) -> str | None:
    """The date the mart's published files are in order of, as `mb check` reads
    it: a filter on that date skips row groups."""
    files = lake.mart_files(harness.lake)[MART]
    [layout] = marts.layouts_of({MART: files})
    return layout.sorted_by


def contents(harness: Harness) -> tuple[list[tuple[object, ...]], str]:
    """The mart's columns and types, and every row copied beside the build file."""
    columns = lake_rows(harness, f"describe {lake.ALIAS}.{lake.SCHEMA}.{MART}")
    copy = f"mart_{snapshot(harness)}"
    with duckdb.connect(str(harness.database), config=lake.config()) as connection:
        lake.attach(connection, harness.lake, read_only=True)
        connection.execute(
            f"create or replace table main.{copy} as "
            f"select * from {lake.ALIAS}.{lake.SCHEMA}.{MART}"
        )
    return columns, copy


def difference(harness: Harness, first: str, second: str) -> tuple[int, int]:
    counts = []
    with duckdb.connect(str(harness.database), read_only=True) as connection:
        for a, b in ((first, second), (second, first)):
            row = connection.execute(
                f"select count(*) from (select * from main.{a} "
                f"except all select * from main.{b})"
            ).fetchone()
            assert row is not None
            counts.append(row[0])
    return counts[0], counts[1]


def test_the_incremental_mart_equals_a_full_rebuild(
    tmp_path: Path, hub_packages: Path
) -> None:
    root = project_with_template(tmp_path / "project", hub_packages)
    state = tmp_path / "state"
    state.mkdir()
    with dev_harness(root / "transform", state=state) as harness:
        load(harness)
        hold_back(harness)
        harness.dbt("run", "--select", f"+{MART}")
        lake.maintain(harness.lake)
        assert date_order(harness) == "calendar_date"
        _, first = contents(harness)

        let_in(harness)
        before = snapshot(harness)
        harness.dbt("run", "--select", f"+{MART}")
        inserted, deleted = written_since(harness, before)
        lake.maintain(harness.lake)

        # The late rows are older dates than the mart's last, and its files are
        # still in date order after the run.
        assert date_order(harness) == "calendar_date"
        columns, incremental = contents(harness)

        # A run over the same data writes nothing.
        before = snapshot(harness)
        harness.dbt("run", "--select", MART)
        assert written_since(harness, before) == (0, 0)

        harness.dbt("run", "--full-refresh", "--select", MART)
        rebuilt_columns, rebuilt = contents(harness)

        assert columns == rebuilt_columns
        assert difference(harness, incremental, rebuilt) == (0, 0)
        # The late rows moved the mart, and only a part of it was written.
        new_rows, gone_rows = difference(harness, rebuilt, first)
        assert new_rows and gone_rows
        with duckdb.connect(str(harness.database), read_only=True) as connection:
            counted = connection.execute(
                f"select count(*) from main.{rebuilt}"
            ).fetchone()
        assert counted is not None
        assert (inserted, deleted) == (new_rows, gone_rows)
        assert inserted < counted[0] / 5


SMALL = "fct_acme_changes"
CONFIG = (
    "{{ config(materialized='incremental', incremental_strategy='changed_rows', "
    "unique_key='change_id', on_schema_change='append_new_columns') }}\n"
)


def test_changed_rows_refuses_what_it_would_get_wrong(
    tmp_path: Path, hub_packages: Path
) -> None:
    root = project_with_template(tmp_path / "project", hub_packages)
    mart = root / f"transform/models/marts/{SMALL}.sql"
    mart.parent.mkdir(parents=True)
    state = tmp_path / "state"
    state.mkdir()

    def build(query: str, *, check: bool = True) -> str:
        mart.write_text(CONFIG + query)
        return harness.dbt("run", "--select", SMALL, check=check).stdout

    def rows() -> list[tuple[object, ...]]:
        return lake_rows(
            harness,
            f"select * from {lake.ALIAS}.{lake.SCHEMA}.{SMALL} order by all",
        )

    with dev_harness(root / "transform", state=state) as harness:
        build("select 'a' as change_id, 1 as amount")
        # An added column is filled on every row, the unchanged ones too.
        build("select 'a' as change_id, 1 as amount, 2 as added")
        assert rows() == [("a", 1, 2)]
        # A duplicated key reaches the table, where its unique test finds it.
        build(
            "select 'a' as change_id, 1 as amount, 2 as added "
            "union all select 'a', 3, 4"
        )
        assert rows() == [("a", 1, 2), ("a", 3, 4)]

        refused = build("select 'a' as change_id, 1 as amount", check=False)
        assert "column added of" in refused
        assert (
            f'mbr run chain --args \'{{"full_refresh": true, "select": "{SMALL} '
            f"+{SMALL},config.materialized:table "
            f"+{SMALL},config.materialized:view\"}}'"
        ) in refused
        retyped = build(
            "select 'a' as change_id, 1.5 as amount, 2 as added", check=False
        )
        assert "column amount of" in retyped
        assert rows() == [("a", 1, 2), ("a", 3, 4)]

        # A mart BigQuery built holds money as NUMERIC. After a move to duckdb its
        # column stays, because it holds every narrower amount exactly.
        def money(kind: str, *, check: bool = True) -> str:
            query = (
                f"select 'a' as change_id, cast(1.5 as {kind}) as amount, 2 as added"
            )
            return build(query, check=check)

        mart.write_text(
            CONFIG + "select 'a' as change_id, "
            "cast(1.5 as decimal(38,9)) as amount, 2 as added"
        )
        harness.dbt("run", "--select", SMALL, "--full-refresh")
        money("decimal(18,4)")
        assert rows() == [("a", Decimal("1.500000000"), 2)]
        for lossy in ("decimal(38,10)", "decimal(38,8)", "double"):
            assert "column amount of" in money(lossy, check=False), lossy
