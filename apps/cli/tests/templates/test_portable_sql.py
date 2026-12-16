import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
from dataclasses import replace
from pathlib import Path
from typing import Any

import duckdb
import pytest

from metrics_book import lake
from metrics_book.dbt_profile import DEV_TARGET, duckdb_target, write_profile
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.upgrade import format_4

REPO = Path(__file__).resolve().parents[4]
BASELINE = Path(__file__).with_name("compiled_baseline.json")
PROJECT = REPO / "examples/ecommerce/transform"


def stand_in_target(kind: str) -> dict[str, object]:
    # Issue 02's literal targets until its shared helper lands.
    targets: dict[str, dict[str, object]] = {
        "postgres": {
            "type": "postgres",
            "host": "127.0.0.1",
            "port": 9,
            "user": "stand-in",
            "password": "stand-in",
            "dbname": "warehouse",
            "schema": "public",
            "threads": 1,
        },
        "bigquery": {
            "type": "bigquery",
            "method": "oauth-secrets",
            "token": "stand-in",
            "project": "stand-in",
            "dataset": "stand-in",
            "location": "EU",
            "threads": 1,
        },
        "snowflake": {
            "type": "snowflake",
            "account": "stand-in",
            "user": "stand-in",
            "password": "stand-in",
            "database": "stand-in",
            "warehouse": "stand-in",
            "schema": "stand-in",
            "threads": 1,
        },
    }
    return targets[kind]


def compile_models(kind: str, project: Path = PROJECT) -> dict[str, Any]:
    with dev_harness(project) as original:
        if kind != "duckdb":
            write_profile(original.state, stand_in_target(kind), DEV_TARGET)
        harness = replace(
            original,
            env={
                **original.env,
                "HTTPS_PROXY": "http://127.0.0.1:9",
                "MB_RUN_ID": "00000000-0000-0000-0000-000000000042",
            },
        )
        harness.dbt(
            "compile",
            "--select",
            "tag:template:ecommerce,resource_type:model",
            "--no-populate-cache",
            "--no-introspect",
        )
        manifest = json.loads((harness.target / "manifest.json").read_text())
    return {
        node["name"]: node
        for node in manifest["nodes"].values()
        if node["resource_type"] == "model"
        and node["package_name"] == "ecommerce_example"
    }


def compiled_hashes(models: dict[str, Any]) -> dict[str, str]:
    return {
        name: hashlib.sha256(node["compiled_code"].encode()).hexdigest()
        for name, node in sorted(models.items())
    }


Doubles = dict[str, list[tuple[float | None, ...]]]

# The baseline's models read the order's codes and the refund's lines as dlt's
# child tables. The sample loads both as JSON on their parents now, and the
# template unnests them in dbt, so these views give the baseline build the two
# tables from the same load. A refund line's _dlt_id is the surrogate key of the
# refund and the line's position, the key the template builds, so the baseline's
# refund_line_id equals the branch's and stays compared.
CHILD_TABLES = """
create view raw_sample_ecommerce.orders__discount_codes as
select
    orders._dlt_id || '-' || codes.element_position as _dlt_id,
    orders._dlt_id as _dlt_parent_id,
    cast(codes.element ->> '$.amount' as decimal(18, 4)) as amount,
    codes.element ->> '$.code' as code,
    codes.element ->> '$.type' as type
from raw_sample_ecommerce.orders
cross join unnest(json_extract(orders.discount_codes, '$[*]'))
    with ordinality as codes(element, element_position);
create view raw_sample_ecommerce.refunds__refund_lines as
select
    md5(
        coalesce(
            cast(refunds.refund_id as text), '_dbt_utils_surrogate_key_null_'
        )
        || '-'
        || coalesce(
            cast(lines.element_position as text), '_dbt_utils_surrogate_key_null_'
        )
    ) as _dlt_id,
    refunds._dlt_id as _dlt_parent_id,
    lines.element ->> '$.order_line_id' as order_line_id,
    cast(lines.element ->> '$.quantity' as bigint) as quantity,
    cast(lines.element ->> '$.subtotal' as decimal(18, 4)) as subtotal,
    cast(lines.element ->> '$.total_tax' as decimal(18, 4)) as total_tax
from raw_sample_ecommerce.refunds
cross join unnest(json_extract(refunds.refund_lines, '$[*]'))
    with ordinality as lines(element, element_position);
"""


# The baseline's variant days also carried two of today's values, which now sit
# on the variant's dimensions. Joining them back compares every value it held.
# Then goes what the baseline did not have: two marts, and the order's city and
# delivery status.
JOIN_MOVED_COLUMNS = """
create or replace table lake.marts.fct_ecommerce_high_level__variant_days as
select days.*, variants.is_variant_for_sale, grades.abc_grade
from lake.marts.fct_ecommerce_high_level__variant_days as days
left join lake.marts.dim_products_base__variants as variants using (variant_id)
left join
    lake.marts.dim_ecommerce_high_level__variant_grades as grades using (variant_id);
drop table lake.marts.dim_ecommerce_high_level__variant_grades;
drop table lake.marts.dim_orders_base__shipping_cities;
alter table lake.marts.fct_orders_base__orders drop column shipping_city_id;
alter table lake.marts.fct_orders_base__orders drop column delivery_status;
"""


def numeric_order(row: tuple[float | None, ...]) -> list[tuple[bool, float]]:
    """Twins in the order of their doubles, None first. Text order would flip
    where a double crosses a leading digit (10.0 against 2.0) and pair the
    wrong rows."""
    return [(value is not None, value or 0.0) for value in row]


def marts_rows(database: Path) -> dict[str, tuple[str, list[str], Doubles]]:
    """Each mart's rows, to compare two builds row by row. A double summed in
    another row order can change in its last binary digits, so each row is
    paired with its twin by every other column, compared exactly, the decimals
    of every amount included, and only its doubles are compared closely
    (docs/build/test-cuts.md). A mart without doubles is one hash."""
    with lake.connect(lake.folder_of(database), read_only=True) as connection:
        tables = connection.execute(
            "select table_name from information_schema.tables "
            "where table_catalog = ? and table_schema = ? order by table_name",
            [lake.ALIAS, lake.SCHEMA],
        ).fetchall()
        found: dict[str, tuple[str, list[str], Doubles]] = {}
        for (table,) in tables:
            columns = connection.execute(
                "select column_name, data_type from information_schema.columns "
                "where table_catalog = ? and table_schema = ? and table_name = ? "
                # By name: a column that moved off and was joined back sits last.
                "order by column_name",
                [lake.ALIAS, lake.SCHEMA, table],
            ).fetchall()
            doubles = [name for name, kind in columns if kind in ("DOUBLE", "FLOAT")]
            kept = [name for name, _ in columns if name not in doubles]
            listed = ", ".join('"' + name + '"' for name in [*kept, *doubles])
            rows = connection.execute(
                f"select {listed} from query_table(?)",
                [f"{lake.ALIAS}.{lake.SCHEMA}.{table}"],
            ).fetchall()
            paired: Doubles = {}
            for row in rows:
                key = json.dumps(row[: len(kept)], default=str)
                paired.setdefault(key, []).append(tuple(row[len(kept) :]))
            counts = sorted(f"{len(twins)} {key}" for key, twins in paired.items())
            found[table] = (
                hashlib.sha256("\n".join(counts).encode()).hexdigest(),
                doubles,
                {key: sorted(twins, key=numeric_order) for key, twins in paired.items()}
                if doubles
                else {},
            )
    assert found
    return found


@pytest.fixture(scope="module", params=["duckdb", "postgres", "bigquery", "snowflake"])
def compiled(request: pytest.FixtureRequest) -> tuple[str, dict[str, Any]]:
    return request.param, compile_models(request.param)


def test_models_compile_portably_with_existing_targets_unchanged(
    compiled: tuple[str, dict[str, Any]],
) -> None:
    kind, models = compiled
    baseline = json.loads(BASELINE.read_text())
    assert set(models) == set(baseline["compiled"]["duckdb"])
    if kind in baseline["compiled"]:
        assert compiled_hashes(models) == baseline["compiled"][kind]
        assert {
            name: {
                column: spec["data_type"] for column, spec in node["columns"].items()
            }
            for name, node in models.items()
            if "/marts/" in node["original_file_path"]
        } == baseline["contracts"]

    sql = "\n".join(node["compiled_code"] for node in models.values())
    facts = {
        name: node
        for name, node in models.items()
        if "/marts/" in node["original_file_path"] and name.startswith("fct_")
    }
    assert len(facts) == 20
    for name, node in facts.items():
        # The stored order serves the date filter where rows are read in order.
        # On duckdb the mart's sorted_by keeps it, so the SQL ends without one;
        # BigQuery and Snowflake prune by partition or cluster instead.
        ending = re.search(
            r"\border\s+by\s+(\w+)\s*$", node["compiled_code"], re.IGNORECASE
        )
        indexes = node["config"].get("indexes") or []
        if kind in ("duckdb", "bigquery", "snowflake"):
            assert ending is None, name
        else:
            assert ending, name
        if kind == "duckdb":
            assert node["config"].get("sorted_by") in node["columns"], name
        if kind == "postgres":
            assert ending and {"columns": [ending[1]]} in [
                {"columns": index["columns"]} for index in indexes
            ], name
        else:
            assert indexes == [], name
    if kind == "bigquery":
        for forbidden in (
            "at time zone",
            "bool_and(",
            "bool_or(",
            "double precision",
            "as decimal(18, 4)",
            "with recursive",
            "range between interval",
        ):
            assert forbidden not in sql.lower(), forbidden
        for expected in (
            "datetime(created_at, 'UTC')",
            "logical_and(",
            "logical_or(",
            "as float64",
            "as numeric",
            "unix_date(calendar_date)",
            "28 preceding and 1 preceding",
            "27 preceding and current row",
            "generate_date_array(",
        ):
            assert expected in sql, expected
        type_names = {
            "varchar": "string",
            "string": "string",
            "decimal(18, 4)": "numeric",
            "decimal(18, 6)": "numeric",
            "boolean": "bool",
            "bigint": "int64",
            "date": "date",
            "timestamp": "datetime",
            "double precision": "float64",
        }
        assert {
            name: {
                column: spec["data_type"]
                for column, spec in models[name]["columns"].items()
            }
            for name in baseline["contracts"]
        } == {
            name: {column: type_names[datatype] for column, datatype in columns.items()}
            for name, columns in baseline["contracts"].items()
        }
    elif kind == "snowflake":
        assert "at time zone" not in sql.lower()
        assert "bool_and(" not in sql.lower()
        assert "bool_or(" not in sql.lower()
        for expected in (
            "convert_timezone('UTC', created_at)",
            "as timestamp_ntz)",
            "booland_agg(",
            "boolor_agg(",
            "with recursive",
        ):
            assert expected in sql, expected
    # A daily share truncates toward zero on every warehouse (issue 117):
    # Snowflake's / on two integers returns a decimal, so trunc() takes it to a
    # whole number before the cast, which would round 3.5 up to 4.
    daily = models["fct_planning_base__daily_targets"]["compiled_code"]
    division = {
        "duckdb": "divide(cast(cast(",
        "postgres": "as bigint) / cast(",
        "bigquery": "div(\n",
        "snowflake": "trunc(cast(cast(",
    }[kind]
    assert division in daily, kind
    assert ("trunc(" in daily) == (kind == "snowflake"), kind


def test_duckdb_marts_keep_their_rows_and_values(tmp_path: Path) -> None:
    baseline = json.loads(BASELINE.read_text())
    parts = ("models/templates/ecommerce", "macros/templates/ecommerce")
    # The project's fills name the staging models each build defines, so each
    # build takes the fills of its own commit.
    adapters = "macros/staging_adapters.sql"
    # The baseline is a commit of this repository's history: a shallow clone, or
    # a history that starts after it, cannot build it. Say so, not a git error.
    known = subprocess.run(
        ["git", "cat-file", "-e", baseline["commit"] + "^{commit}"],
        cwd=REPO,
        capture_output=True,
        check=False,
    )
    assert known.returncode == 0, (
        f"compiled_baseline.json names commit {baseline['commit']}, which this "
        "clone does not hold. Fetch the whole history (git fetch --unshallow). "
        "When the history was cut, point commit at the first commit of the new "
        "history: its marts are the ones this test keeps."
    )
    archive = subprocess.check_output(
        [
            "git",
            "archive",
            baseline["commit"],
            *(f"examples/ecommerce/transform/{part}" for part in (*parts, adapters)),
        ],
        cwd=REPO,
    )
    with tarfile.open(fileobj=io.BytesIO(archive)) as files:
        files.extractall(tmp_path / "base", filter="data")
    # The baseline predates format 4: its marts become lake tables, as the
    # upgrade makes them, so both builds read from the lake.
    for path in (tmp_path / "base").rglob("*"):
        if path.suffix in (".yml", ".sql"):
            path.write_text(
                format_4._rewrite(path.name, path.read_text(), duckdb=True).text
            )
    project = tmp_path / "transform"
    shutil.copytree(PROJECT, project, ignore=shutil.ignore_patterns("logs", "target"))
    with dev_harness(project) as harness:
        target = dict(duckdb_target(harness.database))
        # One DuckDB thread too, set as the connection opens: the lock refuses
        # `settings`.
        options = target["config_options"]
        assert isinstance(options, dict)
        target["config_options"] = {**options, "threads": 1}
        write_profile(harness.state, {**target, "threads": 1}, DEV_TARGET)
        harness.run(
            [
                sys.executable,
                "-m",
                "metrics_book.templates.sample_loader",
                "--source-root",
                str(PROJECT.parent / "pipelines"),
                "--duckdb-path",
                str(harness.database),
                "--scale",
                "0.05",
                "--end-date",
                "2026-10-24",
                "--pipelines-dir",
                str(harness.state / "pipelines"),
            ],
            what="sample data at scale 0.05",
        )
        builds = []
        with duckdb.connect(str(harness.database)) as connection:
            connection.execute(CHILD_TABLES)
        for source in (tmp_path / "base/examples/ecommerce/transform", PROJECT):
            for part in parts:
                # An overlay would leave duplicate dbt models after a folder move.
                shutil.rmtree(project / part)
                shutil.copytree(source / part, project / part)
            shutil.copyfile(source / adapters, project / adapters)
            # The chain's load job publishes every `publish: true` record type
            # before dbt runs (jobs/load.py through record_publish.record_source),
            # so raw_records.budget exists typed and empty before the first budget.
            harness.dbt("parse")
            harness.create_empty_sources(
                json.loads((harness.target / "manifest.json").read_text())
            )
            # The second build starts over the first one's marts, whose columns
            # the incremental mart no longer has: build it from the start.
            harness.dbt("run", "--full-refresh", "--select", "tag:template:ecommerce")
            if source == PROJECT:
                with lake.connect(lake.folder_of(harness.database)) as connection:
                    connection.execute(JOIN_MOVED_COLUMNS)
            builds.append(marts_rows(harness.database))
    before, after = builds
    assert {table: (rows, doubles) for table, (rows, doubles, _) in before.items()} == {
        table: (rows, doubles) for table, (rows, doubles, _) in after.items()
    }
    for table, (_, doubles, paired) in before.items():
        for key, twins in paired.items():
            moved = after[table][2][key]
            for row, other in zip(twins, moved, strict=True):
                for name, value, close in zip(doubles, row, other, strict=True):
                    assert (close is None) == (value is None), (table, name, key)
                    if value is not None:
                        assert close == pytest.approx(value, rel=1e-12), (
                            table,
                            name,
                            key,
                        )


def test_twin_rows_pair_by_their_doubles_in_number_order() -> None:
    """Text order puts 10.0 before 2.0 and pairs the wrong twins."""
    twins = [(10.0,), (2.0,), (None,), (1.9999999999999998,)]
    assert sorted(twins, key=numeric_order) == [
        (None,),
        (1.9999999999999998,),
        (2.0,),
        (10.0,),
    ]
    assert sorted(twins[:2], key=repr) == [(10.0,), (2.0,)]
