"""mb upgrade from project format 3 to 4 (ducklake-marts spec, D8 and D13): a mart
is a table in the lake, so the migration rewrites the external materialization,
drops its zstd option, renames `partition_by`, replaces the format 3 schema
macro, keeps the lock honest about template copies, and lists what it will not
guess."""

import re
import shutil
from pathlib import Path

import pytest
import testkit
import yaml
from test_released_formats import released_format_loads

from metrics_book.assets import ASSETS
from metrics_book.templates.lock import file_digest, read_lock
from metrics_book.upgrade.format_4 import (
    FORMAT_3_SCHEMA_MACRO_SHA256,
    MATERIALIZATION_RULE,
    describe,
    migrate,
)

HERE = Path(__file__).parent
FROZEN = HERE / "frozen"
MACRO = "transform/macros/generate_schema_name.sql"
MARTS = "transform/models/shop/marts"
EXTERNAL = "{{ 'external' if target.type == 'duckdb' else 'table' }}"
COMMENT = (
    "# DuckDB writes the mart's Parquet with zstd (docs/standards/performance.md)."
)

MARTS_YML = f"""\
anchors:
  - &layer
    materialized: "{EXTERNAL}"
    {COMMENT}
    options: {{ compression: zstd }}
    tags: ["template:shop"]

models:
  - name: fct_shop__orders
    config:
      <<: *layer
      partition_by: order_month
  - name: dim_shop__customers
    config:
      materialized: '{EXTERNAL.replace("'", "''")}'  # kept comment
"""

MIGRATED_YML = """\
anchors:
  - &layer
    materialized: table
    tags: ["template:shop"]

models:
  - name: fct_shop__orders
    config:
      <<: *layer
      partitioned_by: order_month
  - name: dim_shop__customers
    config:
      materialized: table  # kept comment
"""


def write(root: Path, files: dict[str, str]) -> None:
    for relative, text in files.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)


@pytest.fixture
def root(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "project", "acme")


def test_the_external_materialization_becomes_a_table(root: Path) -> None:
    write(root, {f"{MARTS}/marts.yml": MARTS_YML})

    report = migrate(root)

    assert (root / MARTS / "marts.yml").read_text() == MIGRATED_YML
    assert report is not None
    assert report["files_rewritten"] == [
        {
            "file": f"{MARTS}/marts.yml",
            "changes": [
                "materialized: table",
                "removed options: { compression: zstd }",
                "partition_by to partitioned_by",
            ],
        }
    ]
    assert report["materializations_left"] == []


def test_the_options_line_goes_only_from_a_file_it_made_a_table(root: Path) -> None:
    other = (
        "models:\n  - name: dim_a\n    config:\n      options: { compression: zstd }\n"
    )
    write(root, {f"{MARTS}/marts.yml": MARTS_YML, f"{MARTS}/other.yml": other})

    migrate(root)

    assert (root / MARTS / "other.yml").read_text() == other


def test_dbt_project_rewrites_the_plus_prefixed_key(root: Path) -> None:
    write(
        root,
        {
            "transform/dbt_project.yml": (
                "name: acme\nmodels:\n  acme:\n    marts:\n"
                f'      +materialized: "{EXTERNAL}"\n      +partition_by: day\n'
            )
        },
    )

    migrate(root)

    assert (root / "transform/dbt_project.yml").read_text() == (
        "name: acme\nmodels:\n  acme:\n    marts:\n"
        "      +materialized: table\n      +partitioned_by: day\n"
    )


def test_a_test_argument_named_partition_by_is_left(root: Path) -> None:
    schema = """\
models:
  - name: fct_shop__stays
    config: {materialized: table, partition_by: valid_from}
  - name: fct_shop__ranges
    config:
      partition_by: valid_from
    data_tests:
      - dbt_utils.mutually_exclusive_ranges:
          lower_bound_column: valid_from
          upper_bound_column: valid_to
          partition_by: customer_id
    columns:
      - name: customer_id
        data_tests:
          - dbt_utils.mutually_exclusive_ranges:
              arguments:
                partition_by: customer_id
"""
    write(root, {f"{MARTS}/ranges.yml": schema})

    migrate(root)

    assert (root / MARTS / "ranges.yml").read_text() == schema.replace(
        "config: {materialized: table, partition_by:",
        "config: {materialized: table, partitioned_by:",
    ).replace(
        "    config:\n      partition_by: valid_from",
        "    config:\n      partitioned_by: valid_from",
    )


def test_a_bigquery_project_keeps_its_partition_by(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(
        re.sub(r"(?m)^(warehouse:\n  type:) duckdb$", r"\1 bigquery", stack.read_text())
    )
    assert "type: bigquery" in stack.read_text()
    sql = (
        "{{ config(materialized='external' if target.type == 'duckdb' "
        "else 'table', partition_by={'field': 'd'}) }}\nselect 1 as d\n"
    )
    project = (
        "name: acme\nmodels:\n  acme:\n    marts:\n      +partition_by: {field: d}\n"
    )
    write(
        root,
        {
            f"{MARTS}/marts.yml": MARTS_YML,
            f"{MARTS}/dim_a.sql": sql,
            "transform/dbt_project.yml": project,
        },
    )

    migrate(root)

    assert (root / MARTS / "marts.yml").read_text() == MIGRATED_YML.replace(
        "partitioned_by", "partition_by"
    )
    assert (root / MARTS / "dim_a.sql").read_text() == (
        "{{ config(materialized='table', partition_by={'field': 'd'}) }}\n"
        "select 1 as d\n"
    )
    assert (root / "transform/dbt_project.yml").read_text() == project


def test_a_model_sql_config_is_rewritten_in_place(root: Path) -> None:
    write(
        root,
        {
            f"{MARTS}/dim_a.sql": (
                "{{ config(materialized='external' if target.type == 'duckdb' "
                "else 'table', partition_by=['d']) }}\nselect 1 as d\n"
            ),
            f"{MARTS}/dim_b.sql": "select 'partition_by=' as note\n",
        },
    )

    report = migrate(root)

    assert (root / MARTS / "dim_a.sql").read_text() == (
        "{{ config(materialized='table', partitioned_by=['d']) }}\nselect 1 as d\n"
    )
    dim_b = (root / MARTS / "dim_b.sql").read_text()
    assert dim_b == "select 'partition_by=' as note\n"
    assert report is not None
    assert report["materializations_left"] == []


def test_a_materialization_it_does_not_know_is_listed_not_guessed(root: Path) -> None:
    yml = "models:\n  - name: fct_a\n    config: { materialized: dynamic_table }\n"
    keep = "models:\n  - name: fct_b\n    config: { materialized: incremental }\n"
    write(
        root,
        {
            f"{MARTS}/odd.yml": yml,
            f"{MARTS}/fine.yml": keep,
            f"{MARTS}/fct_c.sql": "{{ config(materialized='snapshot') }}\nselect 1\n",
            "transform/models/shop/staging/staging.yml": yml,
            "transform/dbt_project.yml": (
                "name: acme\nmodels:\n  acme:\n    marts:\n"
                "      +materialized: materialized_view\n"
                "    staging:\n      +materialized: view\n"
            ),
        },
    )

    report = migrate(root)

    assert report is not None
    left = report["materializations_left"]
    assert isinstance(left, list)
    assert {(m["file"], m["field"], m["value"]) for m in left} == {
        (f"{MARTS}/odd.yml", "fct_a.config.materialized", "dynamic_table"),
        (f"{MARTS}/fct_c.sql", "fct_c.config.materialized", "'snapshot'"),
        (
            "transform/dbt_project.yml",
            "models.acme.marts.+materialized",
            "materialized_view",
        ),
    }
    assert {m["code"] for m in left} == {MATERIALIZATION_RULE}
    assert all(m["reason"] and m["suggestion"] for m in left)
    assert (root / MARTS / "odd.yml").read_text() == yml
    lines = describe(report)
    assert any(line.startswith(f"left for you: {MARTS}/odd.yml") for line in lines)


def test_a_view_or_ephemeral_mart_is_listed_on_duckdb_only(root: Path) -> None:
    files = {
        f"{MARTS}/views.yml": (
            "models:\n  - name: fct_a\n    config: { materialized: view }\n"
        ),
        f"{MARTS}/fct_b.sql": "{{ config(materialized='ephemeral') }}\nselect 1\n",
        "transform/models/shop/staging/staging.yml": (
            "models:\n  - name: stg_a\n    config: { materialized: view }\n"
        ),
        "transform/dbt_project.yml": (
            "name: acme\nmodels:\n  acme:\n    marts:\n      +materialized: view\n"
        ),
    }
    write(root, files)

    report = migrate(root)

    assert report is not None
    left = report["materializations_left"]
    assert isinstance(left, list)
    # mb check refuses these on duckdb (dbt_rules.mart_materialization).
    assert {(m["file"], m["field"], m["value"]) for m in left} == {
        (f"{MARTS}/views.yml", "fct_a.config.materialized", "view"),
        (f"{MARTS}/fct_b.sql", "fct_b.config.materialized", "'ephemeral'"),
        ("transform/dbt_project.yml", "models.acme.marts.+materialized", "view"),
    }
    assert all("lake" in m["reason"] for m in left)

    stack = root / "stack.yml"
    stack.write_text(
        re.sub(r"(?m)^(warehouse:\n  type:) duckdb$", r"\1 bigquery", stack.read_text())
    )
    assert "type: bigquery" in stack.read_text()
    write(root, files)
    assert migrate(root) is None


def test_an_unedited_template_copy_keeps_matching_the_lock(root: Path) -> None:
    copy = "transform/models/templates/shop/marts/marts.yml"
    edited = "transform/models/templates/shop/marts/edited.yml"
    write(root, {copy: MARTS_YML, edited: MARTS_YML + "# mine\n"})
    (root / "templates.lock.yml").write_text(
        yaml.safe_dump(
            {
                "templates": {
                    "shop": {
                        "version": 1,
                        "files": {
                            copy: file_digest(copy, MARTS_YML.encode()),
                            edited: file_digest(edited, MARTS_YML.encode()),
                        },
                    }
                }
            }
        )
    )

    report = migrate(root)

    files = read_lock(root)["shop"].files
    migrated = (root / copy).read_bytes()
    assert migrated == MIGRATED_YML.encode()
    assert files[copy] == file_digest(copy, migrated)
    # An edited copy is rewritten too, and stays edited: its old hash stays.
    assert (root / edited).read_text() == MIGRATED_YML + "# mine\n"
    assert files[edited] == file_digest(edited, MARTS_YML.encode())
    assert report is not None
    assert report["templates_relocked"] == [copy]


def format_3_macro() -> bytes:
    return (FROZEN / "generate_schema_name_format_3.sql").read_bytes()


def test_the_frozen_format_3_macro_is_the_text_the_migration_recognises() -> None:
    from metrics_book.templates.lock import sha256

    assert sha256(format_3_macro()) == FORMAT_3_SCHEMA_MACRO_SHA256


def test_the_format_3_schema_macro_becomes_whatever_the_asset_holds(
    root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The migration reads the shipped macro when it runs, so it never embeds
    the text of a release."""
    assets = tmp_path / "assets"
    (assets / "project").mkdir(parents=True)
    shipped = b"{# a later release of the macro #}\n"
    (assets / "project/generate_schema_name.sql").write_bytes(shipped)
    monkeypatch.setattr("metrics_book.upgrade.format_4.ASSETS", assets)
    (root / MACRO).write_bytes(format_3_macro())

    report = migrate(root)

    assert (root / MACRO).read_bytes() == shipped
    assert report is not None
    assert report["schema_macro"] == {"file": MACRO, "status": "replaced"}
    assert any(
        line == f"replaced {MACRO} with the shipped one, which puts a mart in the lake"
        for line in describe(report)
    )


def test_the_format_3_schema_macro_ends_as_the_shipped_asset(root: Path) -> None:
    (root / MACRO).write_bytes(format_3_macro())

    migrate(root)

    assert (root / MACRO).read_bytes() == (
        ASSETS / "project/generate_schema_name.sql"
    ).read_bytes()


def test_an_edited_schema_macro_is_kept_and_listed(root: Path) -> None:
    edited = format_3_macro() + b"{# our own edit #}\n"
    (root / MACRO).write_bytes(edited)

    report = migrate(root)

    assert (root / MACRO).read_bytes() == edited
    assert report is not None
    macro = report["schema_macro"]
    assert isinstance(macro, dict)
    assert macro["status"] == "kept"
    assert "generate_database_name" in str(macro["suggestion"])
    assert any(
        line.startswith(f"left for you: {MACRO}: add generate_database_name")
        for line in describe(report)
    )


def test_the_shipped_schema_macro_needs_nothing(root: Path) -> None:
    shipped = (ASSETS / "project/generate_schema_name.sql").read_bytes()
    (root / MACRO).write_bytes(shipped)

    assert migrate(root) is None


def test_the_report_says_the_first_run_rebuilds_every_mart(root: Path) -> None:
    write(root, {f"{MARTS}/marts.yml": MARTS_YML})

    report = migrate(root)

    assert report is not None
    last = describe(report)[-1]
    assert "first run after this upgrade builds every mart" in last
    assert "no rollback reaches a run published before it" in last


def test_a_second_run_changes_nothing_and_reports_nothing(root: Path) -> None:
    write(root, {f"{MARTS}/marts.yml": MARTS_YML})
    (root / MACRO).write_bytes(format_3_macro())
    assert migrate(root) is not None
    migrated = (root / MARTS / "marts.yml").read_bytes()

    assert migrate(root) is None
    assert (root / MARTS / "marts.yml").read_bytes() == migrated


def test_a_project_with_no_marts_to_move_reports_nothing(root: Path) -> None:
    shipped = (ASSETS / "project/generate_schema_name.sql").read_bytes()
    (root / MACRO).write_bytes(shipped)

    assert migrate(root) is None


def test_a_format_2_project_reaches_format_4_through_both_migrations(
    tmp_path: Path,
) -> None:
    root = tmp_path / "project"
    shutil.copytree(HERE / "fixtures/format_2", root)

    released_format_loads(root)

    marts = (root / "transform/models/shop/marts/marts.yml").read_text()
    assert "materialized: table\n" in marts
    assert "partitioned_by: order_month" in marts
    assert "external" not in marts and "zstd" not in marts
    shipped = (ASSETS / "project/generate_schema_name.sql").read_bytes()
    assert (root / MACRO).read_bytes() == shipped


def test_the_format_3_example_migrates_to_the_committed_example(
    tmp_path: Path,
) -> None:
    """The example and the migration agree. The committed side is the example's
    marts as they stood at b537ddc^, just before the template's incremental
    variant days mart, frozen, so the template's later changes to a mart do not
    reach this test. The template's own changes
    before then, each fact mart's sorted_by and the comment that marts are lake
    tables, are not the migration's, so they are left out of the committed side."""
    example = FROZEN / "example_format_4_marts"
    root = tmp_path / "example"
    shutil.copytree(FROZEN / "example_format_3", root)
    (root / "stack.yml").write_text("format: 3\nname: ecommerce_example\n")
    before = read_lock(root)["ecommerce"].files

    migrate(root)

    def committed(relative: str) -> bytes:
        text = (example / relative).read_text()
        text = re.sub(r"(?m)^ +sorted_by: .*\n", "", text)
        for now, then in (
            (
                "marts are lake tables\n      # and take no index",
                "marts are external\n      # Parquet and take no index",
            ),
            (
                "marts are lake tables and take no index.",
                "marts are external Parquet and take no index.",
            ),
        ):
            text = text.replace(now, then)
        return text.encode()

    marts = sorted(
        path.relative_to(root).as_posix()
        for path in (root / "transform").rglob("marts.yml")
    )
    assert len(marts) == 11
    after = read_lock(root)["ecommerce"].files
    for relative in marts:
        assert (root / relative).read_bytes() == committed(relative), relative
        assert after[relative] == file_digest(relative, committed(relative))
    assert {k: v for k, v in after.items() if k not in marts} == {
        k: v for k, v in before.items() if k not in marts
    }
    assert "format: 4" in (root / "stack.yml").read_text()
    live = Path(__file__).resolve().parents[4] / "examples/ecommerce"
    assert "format: 4" in (live / "stack.yml").read_text()
