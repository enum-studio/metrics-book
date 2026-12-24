"""The rules for lake marts: file count, `sorted_by`, lake options and partitions
(docs/specs/2026-12-09-ducklake-marts.md, D16 and D17), and the column types the
copy from BigQuery takes (docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md, D6)."""

from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.rules import (
    Failure,
    file_layout_failures,
    manifest_failures,
)
from metrics_book.marts import MartLayout

MIB = 1024 * 1024
UNORDERED = "select *\nfrom final\n"
MART = "fct_orders__orders"


def manifest(
    name: str = MART,
    *,
    code: str = "select 1 as x order by x",
    folder: str = "marts",
    config: dict[str, Any] | None = None,
    macros: dict[str, Any] | None = None,
    operations: dict[str, Any] | None = None,
    adapter: str = "duckdb",
) -> dict[str, Any]:
    node = dict(
        name=name,
        alias=name,
        unique_id=f"model.acme.{name}",
        package_name="acme",
        resource_type="model",
        original_file_path=f"models/orders/{folder}/{name}.sql",
        fqn=["acme", "orders", folder, name],
        tags=[],
        contract={"enforced": True},
        columns={},
        raw_code=code,
        config={"materialized": "table", **(config or {})},
    )
    return {
        "metadata": {"project_name": "acme", "adapter_type": adapter},
        "nodes": {node["unique_id"]: node, **(operations or {})},
        "macros": macros or {},
        "unit_tests": {},
    }


def rule(found: dict[str, Any], rule_id: str) -> list[str]:
    return [
        failure.message
        for failure in manifest_failures(found, Path("."))
        if failure.rule_id == rule_id
    ]


def layout(files: int, median: int) -> MartLayout:
    return MartLayout(
        name=MART,
        rows=1,
        row_groups=1,
        bytes=files * median,
        dates=(),
        files=files,
        median_file_bytes=median,
    )


def files_rule(files: int, median: int = 512 * MIB, **options: Any) -> list[str]:
    return [
        failure.message
        for failure in file_layout_failures(
            manifest(), {MART: layout(files, median)}, Path("."), **options
        )
    ]


def waiver(rule_id: str) -> Exceptions:
    return Exceptions((ExceptionRecord(rule_id, "measured", name=MART),))


def test_a_mart_of_201_files_is_refused_with_the_measure_and_the_fix() -> None:
    (message,) = files_rule(201)
    assert "201 files" in message
    assert "marts.max_files 200" in message
    assert "marts.min_median_file_bytes 67108864" in message
    assert "marts.small_file_count 16" in message
    assert "coarser grain" in message and "conventions.yml" in message
    assert "performance.md" in message


def test_a_mart_of_200_files_passes() -> None:
    assert files_rule(200) == []


def test_a_project_setting_of_400_passes_a_mart_of_300_files() -> None:
    assert files_rule(300) != []
    assert files_rule(300, conventions=replace(DEFAULTS, max_files=400)) == []


def test_many_small_files_are_refused_but_a_few_are_not() -> None:
    (message,) = files_rule(17, MIB)
    assert "17 files with a median of 1048576 bytes" in message
    assert files_rule(16, MIB) == []
    assert files_rule(17, 64 * MIB) == []


def test_the_file_count_rule_can_be_off_and_a_model_can_be_waived() -> None:
    off = replace(DEFAULTS, off=frozenset({"marts.max_files"}))
    assert files_rule(201, conventions=off) == []
    waived = waiver("marts.max_files")
    assert files_rule(201, exceptions=waived) == []
    assert waived.matched


def test_the_small_median_rule_has_its_own_waiver() -> None:
    assert files_rule(20, MIB) != []
    assert files_rule(20, MIB, exceptions=waiver("marts.min_median_file_bytes")) == []


def test_sorted_by_passes_the_date_order_rule_without_a_final_order_by() -> None:
    rule_id = "models.date_ordered_prefixes"
    assert rule(manifest(code=UNORDERED), rule_id) != []
    config = {"sorted_by": "order_created_date"}
    assert rule(manifest(code=UNORDERED, config=config), rule_id) == []


@pytest.mark.parametrize("adapter", ["duckdb", "bigquery", "snowflake"])
def test_sorted_by_passes_the_date_order_rule_on_every_warehouse(adapter: str) -> None:
    rule_id = "models.date_ordered_prefixes"
    config = {"sorted_by": "order_created_date"}
    found = manifest(code=UNORDERED, config=config, adapter=adapter)
    assert rule(found, rule_id) == []


@pytest.mark.parametrize("key", ["partition_by", "cluster_by"])
def test_a_copied_mart_is_ordered_by_its_config_and_not_by_its_select(key: str) -> None:
    rule_id = "models.date_ordered_prefixes"
    ordered = "select *\nfrom final\norder by order_created_date\n"
    (message,) = rule(manifest(code=ordered, adapter="bigquery"), rule_id)
    assert "`cluster_by`" in message and "order by" not in message
    config = {key: "order_created_date"}
    assert rule(manifest(config=config, adapter="bigquery"), rule_id) == []
    # In the lake it is the other way round: DuckLake reads neither key.
    assert rule(manifest(code=UNORDERED, config=config), rule_id) != []


def test_the_project_s_stack_names_the_warehouse_not_the_harness(
    tmp_path: Path,
) -> None:
    # The rules harness parses every project with a duckdb profile, so a
    # bigquery project's manifest says duckdb; its stack.yml decides.
    (tmp_path / "stack.yml").write_text("warehouse:\n  type: bigquery\n")
    found = manifest()
    (node,) = found["nodes"].values()
    node["columns"] = {"shape": {"name": "shape", "data_type": "geography"}}
    ids = [failure.rule_id for failure in manifest_failures(found, tmp_path)]
    assert "copy.type_refused" in ids


def test_each_file_rule_names_the_setting_that_would_pass() -> None:
    (too_many,) = files_rule(201)
    assert "raise marts.max_files" in too_many
    (too_small,) = files_rule(17, MIB)
    assert "lower marts.min_median_file_bytes" in too_small
    assert "raise marts.small_file_count" in too_small
    assert "raise marts.min_median_file_bytes" not in too_small


@pytest.mark.parametrize("adapter", ["duckdb", "bigquery", "snowflake"])
@pytest.mark.parametrize("materialized", ["view", "ephemeral", "external"])
def test_a_mart_that_is_not_a_table_is_refused_on_every_warehouse(
    materialized: str, adapter: str
) -> None:
    found = manifest(config={"materialized": materialized}, adapter=adapter)
    (message,) = rule(found, "dbt_rules.mart_materialization")
    assert f"materialized is '{materialized}'" in message
    assert "set `materialized: table`" in message


@pytest.mark.parametrize("materialized", ["table", "incremental"])
def test_a_table_or_incremental_mart_passes(materialized: str) -> None:
    found = manifest(config={"materialized": materialized})
    assert rule(found, "dbt_rules.mart_materialization") == []


def test_a_view_outside_marts_passes() -> None:
    inside = manifest(
        "int_orders__lines",
        folder="intermediate",
        config={"materialized": "view"},
    )
    assert rule(inside, "dbt_rules.mart_materialization") == []


def test_the_date_order_refusal_offers_sorted_by_first() -> None:
    (message,) = rule(manifest(code=UNORDERED), "models.date_ordered_prefixes")
    assert message.index("sorted_by: <date>") < message.index("order by <date>")


@pytest.mark.parametrize(
    "code",
    [
        "select 1 where 1 = {{ set_option('x', 1) }}",
        "select ducklake_flush_inlined_data('lake')",
        "ATTACH 'x.duckdb' as other",
        "detach other",
        "alter table lake.fct_x\n  set (sort_on_insert = false)",
        "select 1 -- fine\n; Alter Table t SET(x = 1)",
    ],
)
def test_project_sql_that_sets_a_lake_option_is_refused(code: str) -> None:
    (message,) = rule(manifest(code=code), "dbt_rules.lake_option")
    assert "partitioned_by" in message and "sorted_by" in message
    assert "the core sets every lake option" in message


@pytest.mark.parametrize(
    "code",
    [
        "select 1 -- attach it later\n",
        "select 1 /* ducklake_snapshots */",
        "select 1 {# set_option #}",
        "select attached_at, detached_total, reset_options from t",
        "alter table t add column x int",
    ],
)
def test_comments_and_look_alike_words_pass(code: str) -> None:
    assert rule(manifest(code=code), "dbt_rules.lake_option") == []


@pytest.mark.parametrize("key", ["pre-hook", "post-hook"])
@pytest.mark.parametrize(
    "hook",
    [
        "call set_option('x', 1)",
        {"sql": "detach other", "transaction": True},
        ["select 1", "attach 'y.duckdb'"],
    ],
)
def test_a_model_hook_that_sets_a_lake_option_is_refused(
    key: str, hook: object
) -> None:
    found = manifest(config={key: hook})
    assert len(rule(found, "dbt_rules.lake_option")) == 1


def test_project_macros_and_run_hooks_are_held_other_packages_are_not() -> None:
    own = {
        "name": "m",
        "package_name": "acme",
        "macro_sql": "{% macro m() %}attach 'x'{% endmacro %}",
        "original_file_path": "macros/m.sql",
    }
    other = {**own, "package_name": "dbt_utils"}
    hook = {
        "name": "acme-on-run-start-0",
        "package_name": "acme",
        "resource_type": "operation",
        "raw_code": "select ducklake_snapshots('lake')",
        "original_file_path": "dbt_project.yml",
    }
    assert len(rule(manifest(macros={"a": own}), "dbt_rules.lake_option")) == 1
    assert rule(manifest(macros={"b": other}), "dbt_rules.lake_option") == []
    assert len(rule(manifest(operations={"h": hook}), "dbt_rules.lake_option")) == 1


@pytest.mark.parametrize("key", ["partitioned_by", "partition_by"])
def test_a_partition_outside_marts_is_refused(key: str) -> None:
    found = manifest("int_orders__lines", folder="intermediate", config={key: ["d"]})
    (message,) = rule(found, "dbt_rules.partition_outside_marts")
    assert "only marts reach the lake" in message
    assert "does nothing" in message


def test_a_partition_in_marts_passes() -> None:
    found = manifest(config={"partitioned_by": ["month(order_created_date)"]})
    assert rule(found, "dbt_rules.partition_outside_marts") == []


def test_bigquerys_partition_mapping_is_refused_where_duckdb_builds() -> None:
    config = {"partition_by": {"field": "order_date", "data_type": "date"}}
    (message,) = rule(manifest(config=config), "dbt_rules.partition_mapping")
    assert "partitioned_by" in message
    on_bigquery = manifest(config=config, adapter="bigquery")
    assert rule(on_bigquery, "dbt_rules.partition_mapping") == []
    # dbt-duckdb reads partitioned_by first.
    both = manifest(config={**config, "partitioned_by": ["order_date"]})
    assert rule(both, "dbt_rules.partition_mapping") == []
    names = manifest(config={"partition_by": ["order_date"]})
    assert rule(names, "dbt_rules.partition_mapping") == []


def test_partition_by_outside_marts_is_another_warehouses_own_key() -> None:
    found = manifest(
        "int_orders__lines",
        folder="intermediate",
        config={"partition_by": {"field": "d"}},
        adapter="bigquery",
    )
    assert rule(found, "dbt_rules.partition_outside_marts") == []


def typed(
    declared: dict[str, str | None], *, adapter: str = "bigquery", folder: str = "marts"
) -> list[Failure]:
    found = manifest(adapter=adapter, folder=folder)
    (node,) = found["nodes"].values()
    node["columns"] = {
        name: {"name": name, "data_type": kind} for name, kind in declared.items()
    }
    return [
        failure
        for failure in manifest_failures(found, Path("."))
        if failure.rule_id == "copy.type_refused"
    ]


@pytest.mark.parametrize(
    ("declared", "suggested"),
    [
        ("bignumeric", "NUMERIC(p, s)"),
        ("BIGDECIMAL(40, 2)", "NUMERIC(p, s)"),
        ("struct<a int64>", "to_json_string"),
        ("array<struct<a int64>>", "to_json_string"),
        (
            "array<bignumeric>",
            "array(select cast(item as numeric) from unnest(amount) as item)",
        ),
        ("array", "INT64"),
        ("range<date>", "range_start"),
        ("interval", "EXTRACT"),
        ("geography", "st_astext"),
        ("numeric(20, 12)", "at most 9"),
        ("varchar", "STRING"),
    ],
)
def test_a_bigquery_mart_column_the_copy_cannot_take_is_refused(
    declared: str, suggested: str
) -> None:
    (failure,) = typed({"amount": declared})

    assert failure.subject == f"{MART}.amount"
    assert failure.file.endswith(f"{MART}.sql")
    refusal = failure.refusal
    assert refusal is not None
    assert refusal.code == "copy.type_refused"
    assert refusal.field == f"{MART}.amount"
    assert refusal.value == declared
    assert "into DuckDB" in refusal.rule
    assert suggested in str(refusal.suggestion)


@pytest.mark.parametrize(
    "declared",
    [
        "int64",
        "integer",
        "float64",
        "bool",
        "string",
        "bytes",
        "date",
        "time",
        "datetime",
        "timestamp",
        "numeric",
        "numeric(10, 2)",
        "json",
        "array<string>",
        None,
    ],
)
def test_a_bigquery_mart_column_the_copy_takes_passes(declared: str | None) -> None:
    assert typed({"amount": declared}) == []


@pytest.mark.parametrize("parent", [{}, {"buyer": None}])
def test_nested_fields_declare_a_struct_and_are_refused_once(
    parent: dict[str, str | None],
) -> None:
    (failure,) = typed(parent | {"buyer.id": "int64", "buyer.name": "string"})

    assert failure.subject == f"{MART}.buyer"
    assert failure.refusal is not None
    assert failure.refusal.value == "STRUCT"


def test_nested_fields_of_a_refused_parent_are_not_reported_again() -> None:
    (failure,) = typed({"buyer": "struct", "buyer.id": "int64"})

    assert failure.subject == f"{MART}.buyer"


def test_only_marts_of_a_bigquery_project_are_held_to_the_copy_s_types() -> None:
    refused: dict[str, str | None] = {"amount": "bignumeric", "shape": "geography"}

    assert len(typed(refused)) == 2
    assert typed(refused, adapter="duckdb") == []
    assert typed(refused, adapter="snowflake") == []
    assert typed(refused, folder="intermediate") == []
