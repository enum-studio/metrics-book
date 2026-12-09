"""Reading a local build's marts: their date layout, and two builds' differences."""

import json
from dataclasses import replace
from pathlib import Path

import duckdb
import pytest
import testkit
from cli_support import assert_result
from typer.testing import CliRunner

from metrics_book import lake
from metrics_book.cli import app
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.rules import layout_failures
from metrics_book.marts import compare_marts, export, mart_layouts

ROWS = 10_000
# Small row groups, so a few thousand rows show what 122,880-row groups do at scale.
GROUP = 2_048


def write(path: Path, select: str) -> None:
    """Writes the one file of the mart path names, as a published generation
    holds it: <folder>/<mart>.parquet is written to <folder>/<mart>/0.parquet."""
    path = path.with_suffix("") / "0.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    with duckdb.connect() as connection:
        connection.execute(
            f"copy ({select}) to '{path}' (format parquet, row_group_size {GROUP})"
        )


FACT = (
    "select i as order_id, date '2024-01-01' + (i % 900)::int as order_created_date, "
    "(i % 97)::decimal(18, 4) as net_sales_excl_vat_eur, i / 7.0 as rate "
    f"from range({ROWS}) t(i)"
)


def test_a_sorted_mart_reports_its_date_and_an_unsorted_one_its_overlap(
    tmp_path: Path,
) -> None:
    write(tmp_path / "fct_orders__sorted.parquet", f"{FACT} order by 2")
    write(tmp_path / "fct_orders__unsorted.parquet", f"{FACT} order by hash(i)")
    write(tmp_path / "dim_orders__small.parquet", "select 1 as id")
    layouts = {layout.name: layout for layout in mart_layouts(tmp_path)}

    small = layouts["dim_orders__small"]
    assert (small.rows, small.row_groups, small.sorted_by) == (1, 1, None)

    ordered = layouts["fct_orders__sorted"]
    assert ordered.rows == ROWS
    assert ordered.row_groups == 5
    assert ordered.sorted_by == "order_created_date"
    assert ordered.document()["dates"] == [
        {"column": "order_created_date", "ordered": True, "overlapping_row_groups": 0}
    ]

    shuffled = layouts["fct_orders__unsorted"]
    assert shuffled.sorted_by is None
    assert shuffled.dates[0].overlapping_row_groups == 4
    assert shuffled.bytes > 0


def manifest(*names: str) -> dict:
    nodes = {
        f"model.acme.{name}": dict(
            name=name,
            alias=name,
            unique_id=f"model.acme.{name}",
            package_name="acme",
            resource_type="model",
            original_file_path=f"models/orders/marts/{name}.sql",
        )
        for name in names
    }
    return {"metadata": {"project_name": "acme"}, "nodes": nodes}


def test_a_built_fact_mart_out_of_date_order_is_refused(tmp_path: Path) -> None:
    write(tmp_path / "fct_orders__sorted.parquet", f"{FACT} order by 2")
    write(tmp_path / "fct_orders__unsorted.parquet", f"{FACT} order by hash(i)")
    write(tmp_path / "dim_orders__unsorted.parquet", f"{FACT} order by hash(i)")
    write(tmp_path / "fct_orders__small.parquet", f"{FACT} limit 10")
    layouts = {layout.name: layout for layout in mart_layouts(tmp_path)}
    names = (
        "fct_orders__sorted",
        "fct_orders__unsorted",
        "dim_orders__unsorted",
        "fct_orders__small",
    )
    (failure,) = layout_failures(manifest(*names), layouts, Path("."))
    assert failure.subject == "fct_orders__unsorted"
    assert failure.rule_id == "models.date_ordered_prefixes"
    assert "10000 rows in 5 row groups" in failure.message
    assert "order_created_date: 4 of 4" in failure.message


def test_two_builds_differ_only_where_rows_or_columns_do(tmp_path: Path) -> None:
    before, after = tmp_path / "before", tmp_path / "after"
    write(before / "fct_orders__orders.parquet", FACT)
    # The same rows in another order are the same mart.
    write(after / "fct_orders__orders.parquet", f"{FACT} order by 2")
    write(before / "fct_orders__lines.parquet", FACT)
    write(
        after / "fct_orders__lines.parquet",
        FACT.replace("(i % 97)", "(i % 97) + (i = 3)::int"),
    )
    write(before / "fct_orders__gone.parquet", "select 1 as id")
    write(after / "fct_orders__new.parquet", "select 1 as id, 2 as extra")

    found = {each.name: each.document() for each in compare_marts(before, after)}
    assert found["fct_orders__orders"]["same"] is True
    lines = found["fct_orders__lines"]
    assert (lines["same"], lines["rows_only_in_a"], lines["rows_only_in_b"]) == (
        False,
        1,
        1,
    )
    (column,) = lines["columns"]
    assert column["column"] == "net_sales_excl_vat_eur"
    assert (column["values_only_in_a"], column["values_only_in_b"]) == (1, 1)
    assert column["sum_relative_difference"] == pytest.approx(1 / 479_808, rel=1e-3)
    assert found["fct_orders__gone"]["rows_b"] is None
    assert found["fct_orders__new"]["rows_a"] is None


def test_an_emptied_mart_is_present_with_no_rows(tmp_path: Path) -> None:
    # DuckLake writes no file for a table with no rows, so its export folder is
    # empty: the mart is still there, with 0 files and 0 rows.
    folder = tmp_path / "lake"
    lake.prepare(folder)
    with lake.connect(folder) as connection:
        connection.execute("create table lake.marts.fct_x__empty (id integer)")
    built = tmp_path / "after"
    assert export(folder, built) == {"fct_x__empty": []}
    write(tmp_path / "before/fct_x__empty.parquet", "select 1 as id")

    (layout,) = mart_layouts(built)
    assert (layout.name, layout.rows, layout.files) == ("fct_x__empty", 0, 0)
    (difference,) = compare_marts(tmp_path / "before", built)
    assert (difference.name, difference.rows_a, difference.rows_b) == (
        "fct_x__empty",
        1,
        0,
    )
    assert difference.verdict == "differs"


def test_a_comparison_names_no_value(tmp_path: Path) -> None:
    before, after = tmp_path / "before", tmp_path / "after"
    write(before / "fct_people__people.parquet", "select 'alice@example.com' as email")
    write(after / "fct_people__people.parquet", "select 'bob@example.com' as email")
    (found,) = compare_marts(before, after)
    assert "example.com" not in repr(found.document())


def mb(*arguments: str) -> tuple[int, dict]:
    result = CliRunner().invoke(app, ["marts", *arguments, "--json"])
    document = json.loads(result.stdout)
    assert_result(document)
    return result.exit_code, document


def test_layout_and_compare_exit_with_the_codes_an_agent_acts_on(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    sorted_, unsorted = tmp_path / "sorted", tmp_path / "unsorted"
    write(sorted_ / "fct_orders__orders.parquet", f"{FACT} order by 2")
    write(unsorted / "fct_orders__orders.parquet", f"{FACT} order by hash(i)")
    for folder in (sorted_, unsorted):
        (folder / "manifest.json").write_text(
            json.dumps(manifest("fct_orders__orders"))
        )

    code, document = mb("layout", str(sorted_))
    assert (code, document["refusals"]) == (0, [])
    assert document["marts"][0]["sorted_by"] == "order_created_date"

    code, document = mb("layout", str(unsorted))
    (refusal,) = document["refusals"]
    assert (code, refusal["code"], refusal["field"]) == (
        1,
        "marts.date_unordered",
        "fct_orders__orders",
    )
    assert "order by <date>" in refusal["suggestion"]

    # The same rows in another order are the same mart.
    code, document = mb("compare", str(sorted_), str(unsorted))
    assert (code, document["marts"][0]["same"]) == (0, True)

    code, document = mb("layout", str(tmp_path / "missing"))
    assert (code, document["refusals"][0]["code"]) == (2, "marts.not_found")
    assert "mb marts build --out" in document["refusals"][0]["suggestion"]

    # Which model wrote a mart comes from the build's manifest, as in mb check.
    (unsorted / "manifest.json").unlink()
    code, document = mb("layout", str(unsorted))
    (refusal,) = document["refusals"]
    assert (code, refusal["code"]) == (2, "marts.not_found")
    assert "manifest.json" in refusal["rule"]


def test_compare_refuses_a_changed_number_and_names_its_column(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    before, after = tmp_path / "before", tmp_path / "after"
    write(before / "fct_orders__orders.parquet", FACT)
    write(
        after / "fct_orders__orders.parquet",
        FACT.replace("(i % 97)", "(i % 97) + (i = 3)::int"),
    )
    code, document = mb("compare", str(before), str(after))
    (refusal,) = document["refusals"]
    assert (code, refusal["code"]) == (1, "marts.differ")
    assert "net_sales_excl_vat_eur" in refusal["value"]
    assert document["marts"][0]["verdict"] == "differs"


def test_build_refuses_a_folder_that_is_not_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "marts_build")
    (tmp_path / "out").mkdir()
    (tmp_path / "out/kept.txt").write_text("kept")
    monkeypatch.chdir(root)
    code, document = mb("build", "--out", str(tmp_path / "out"))
    assert (code, document["refusals"][0]["code"]) == (2, "marts.out_not_empty")
    assert (tmp_path / "out/kept.txt").read_text() == "kept"


def test_only_a_column_the_caller_names_passes_as_made_at_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    rows = (
        "select md5(i::text || '{seed}') as refund_line_id, i % 9 as quantity, "
        "{amount}::double as amount from range(50) t(i)"
    )
    for folder, seed, amount in (
        ("before", "a", "i / 3"),
        ("after", "b", "i / 3"),
        ("null", "b", "case when i = 0 then null else i / 3 end"),
    ):
        write(
            tmp_path / folder / "fct_orders__refunds.parquet",
            rows.format(seed=seed, amount=amount),
        )

    # Unnamed, a column that changed in every row differs.
    code, document = mb("compare", "before", "after")
    assert (code, document["marts"][0]["verdict"]) == (1, "differs")

    named = ("--regenerated", "refund_line_id")
    code, document = mb("compare", "before", "after", *named)
    (mart,) = document["marts"]
    assert (code, document["refusals"]) == (0, [])
    assert (mart["verdict"], mart["same_apart_from"]) == (
        "same_apart_from",
        ["refund_line_id"],
    )

    # Named, it still holds nothing else: a double that became NULL differs.
    code, document = mb("compare", "before", "null", *named)
    assert (code, document["marts"][0]["verdict"]) == (1, "differs")

    # A name no mart has is a typo, refused with the columns that changed.
    code, document = mb("compare", "before", "after", "--regenerated", "refund_lin_id")
    (refusal,) = document["refusals"]
    assert (code, refusal["code"], refusal["field"], refusal["value"]) == (
        2,
        "marts.unknown_column",
        "--regenerated",
        "refund_lin_id",
    )
    assert refusal["suggestion"].endswith(": refund_line_id")

    # With nothing changed, the suggestion that passes is to leave it out.
    code, document = mb("compare", "before", "before", "--regenerated", "nope")
    (refusal,) = document["refusals"]
    assert (code, refusal["code"]) == (2, "marts.unknown_column")
    assert "Leave out --regenerated" in refusal["suggestion"]


@pytest.mark.parametrize(
    ("before", "after"),
    [
        # A cast between these fails, and DuckDB's message quotes the value.
        ("'secret-text-3' as x", "[1, 2] as x"),
        ("{'k': 'secret-struct-9'} as x", "5 as x"),
        # This one casts, to text, and would compare a date with a word.
        ("date '2026-01-01' as x", "'secret-not-a-date' as x"),
    ],
)
def test_a_retyped_column_is_named_and_no_value_reaches_the_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, before: str, after: str
) -> None:
    monkeypatch.chdir(tmp_path)
    for folder, column in (("a", before), ("b", after)):
        write(tmp_path / folder / "fct_x__x.parquet", f"select {column}, 1 as y")
    result = CliRunner().invoke(app, ["marts", "compare", "a", "b", "--json"])
    assert "secret" not in result.output + str(result.exception or "")
    document = json.loads(result.stdout)
    (mart,) = document["marts"]
    assert [each["column"] for each in mart["columns_retyped"]] == ["x"]
    # Its values are still compared, as text, so the changed row is counted.
    assert [(each["column"], each["values_only_in_a"]) for each in mart["columns"]] == [
        ("x", 1)
    ]
    assert (mart["verdict"], mart["same_apart_from"]) == ("differs", [])
    (refusal,) = document["refusals"]
    assert (result.exit_code, refusal["code"]) == (1, "marts.differ")
    assert "x retyped" in refusal["value"]


def test_a_mart_duckdb_cannot_read_is_refused_without_its_error_text(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    write(tmp_path / "a/fct_x__x.parquet", "select 'secret-row-1' as x")
    (tmp_path / "b/fct_x__x").mkdir(parents=True)
    (tmp_path / "b/fct_x__x/0.parquet").write_bytes(b"secret-row-1 is not parquet")
    for arguments in (["compare", "a", "b"], ["layout", "b"]):
        result = CliRunner().invoke(app, ["marts", *arguments, "--json"])
        assert "secret" not in result.output + str(result.exception or "")
        (refusal,) = json.loads(result.stdout)["refusals"]
        assert (result.exit_code, refusal["code"], refusal["field"]) == (
            1,
            "marts.unreadable",
            "fct_x__x",
        )


def compare(tmp_path: Path, before: str, after: str) -> tuple[int, dict, dict]:
    """mb marts compare of one mart whose two builds select before and after."""
    for folder, select in (("a", before), ("b", after)):
        write(tmp_path / folder / "fct_x__x.parquet", select)
    result = CliRunner().invoke(
        app,
        ["marts", "compare", str(tmp_path / "a"), str(tmp_path / "b"), "--json"],
    )
    document = json.loads(result.stdout)
    assert_result(document)
    (mart,) = document["marts"]
    return result.exit_code, document, mart


@pytest.mark.parametrize(
    ("before", "after", "verdict"),
    [
        # Integers moved between rows with the same sum: a changed number.
        (
            "select * from (values (1, 10::bigint), (2, 5::bigint)) t(id, amount)",
            "select * from (values (1, 7::bigint), (2, 8::bigint)) t(id, amount)",
            "differs",
        ),
        # One double moved by 0.01 among 20,000 of a million: a changed number.
        (
            "select i as id, 1e6::double as amount from range(20000) t(i)",
            "select i as id, case when i = 0 then 1e6 + 0.01 else 1e6 end::double "
            "as amount from range(20000) t(i)",
            "differs",
        ),
        # Every double moved in its last digits: the order it was summed in.
        (
            "select i as id, (1e6 + i / 7)::double as amount from range(2000) t(i)",
            "select i as id, ((1e6 + i / 7) * (1 + 1e-15))::double as amount "
            "from range(2000) t(i)",
            "summation_noise",
        ),
        # A decimal that became a double with the same values is not the same mart.
        (
            "select 1 as id, 2.5::decimal(18, 4) as amount",
            "select 1 as id, 2.5::double as amount",
            "differs",
        ),
        # No column in common.
        ("select 1 as a", "select 1 as b", "differs"),
        # A text column changed in every row, but it repeats: not ids.
        (
            "select i as id, 'paid' as status from range(5) t(i)",
            "select i as id, 'PAID' as status from range(5) t(i)",
            "differs",
        ),
        # A distinct value per row, all changed: a rewrite or an id made at
        # load, which the data cannot tell apart. Unnamed, it differs.
        (
            "select i as id, 'paid_' || i as status from range(5) t(i)",
            "select i as id, 'PAID_' || i as status from range(5) t(i)",
            "differs",
        ),
        # A double that became NULL, came from NULL, or became NaN changed.
        (
            "select i as id, 1.0::double as amount from range(5) t(i)",
            "select i as id, case when i = 0 then null else 1.0 end::double "
            "as amount from range(5) t(i)",
            "differs",
        ),
        (
            "select i as id, case when i = 0 then null else 1.0 end::double "
            "as amount from range(5) t(i)",
            "select i as id, 1.0::double as amount from range(5) t(i)",
            "differs",
        ),
        (
            "select i as id, 1.0::double as amount from range(5) t(i)",
            "select i as id, case when i = 0 then 'nan'::double else 1.0 end "
            "as amount from range(5) t(i)",
            "differs",
        ),
        # NULL and NaN where both builds have them, beside noise, stay noise.
        (
            "select i as id, case when i = 0 then null when i = 1 then 'nan'::double "
            "else 1e6 + i / 7 end::double as amount from range(50) t(i)",
            "select i as id, case when i = 0 then null when i = 1 then 'nan'::double "
            "else (1e6 + i / 7) * (1 + 1e-15) end::double as amount "
            "from range(50) t(i)",
            "summation_noise",
        ),
    ],
    ids=(
        "integers_redistributed",
        "one_double_changed",
        "doubles_last_digits",
        "decimal_to_double",
        "no_shared_column",
        "repeated_text_changed",
        "distinct_text_changed",
        "double_to_null",
        "null_to_double",
        "double_to_nan",
        "null_and_nan_kept",
    ),
)
def test_each_mart_gets_the_verdict_its_rows_earn(
    tmp_path: Path, before: str, after: str, verdict: str
) -> None:
    code, document, mart = compare(tmp_path, before, after)
    assert mart["verdict"] == verdict
    assert code == (1 if verdict == "differs" else 0)
    assert [r["code"] for r in document["refusals"]] == (
        ["marts.differ"] if verdict == "differs" else []
    )


def test_a_type_change_is_named_and_never_summed(tmp_path: Path) -> None:
    code, _, mart = compare(
        tmp_path, "select 1 as a, 'x' as s", "select 'one' as a, 'x' as s"
    )
    assert (code, mart["verdict"]) == (1, "differs")
    assert mart["columns_retyped"] == [
        {"column": "a", "type_a": "INTEGER", "type_b": "VARCHAR"}
    ]
    (column,) = mart["columns"]
    assert (column["column"], column["sum_relative_difference"]) == ("a", None)


def test_a_path_duckdb_would_read_as_a_glob_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    write(tmp_path / "g[1]/fct_x.parquet", "select 1 as id")
    write(tmp_path / "g1/fct_x.parquet", "select 1 as id, 2 as other")
    write(tmp_path / "star/fct_*.parquet", "select 1 as id")
    write(tmp_path / "star/fct_y.parquet", "select 2 as id")
    for arguments in (
        ["layout", "g[1]"],
        ["compare", "g[1]", "g1"],
        ["compare", "star", "g1"],
        ["build", "--out", "out?"],
    ):
        code, document = mb(*arguments)
        (refusal,) = document["refusals"]
        assert (code, refusal["code"]) == (2, "marts.path_glob"), arguments


def test_layout_holds_the_marts_mb_check_holds(tmp_path: Path) -> None:
    """layout_failures is the one rule behind mb marts layout and mb check --all."""
    write(tmp_path / "fct_orders__unsorted.parquet", f"{FACT} order by hash(i)")
    layouts = {layout.name: layout for layout in mart_layouts(tmp_path)}
    found = manifest("fct_orders__unsorted")
    assert layout_failures(found, layouts, Path("transform"))

    off = replace(DEFAULTS, off=frozenset({"models.date_ordered_prefixes"}))
    assert layout_failures(found, layouts, Path("transform"), conventions=off) == []

    waived = Exceptions(
        (
            ExceptionRecord(
                "models.date_ordered_prefixes",
                "read whole, never by a date",
                "fct_orders__unsorted",
            ),
        )
    )
    assert layout_failures(found, layouts, Path("transform"), exceptions=waived) == []

    # A template file keeps the default style: the project's own prefixes and
    # its waiver do not reach it.
    default = frozenset({"transform/models/orders/marts/fct_orders__unsorted.sql"})
    house = replace(
        DEFAULTS,
        model_prefixes={**DEFAULTS.model_prefixes, "marts": ("fact_", "dim_")},
        date_ordered_prefixes=("fact_",),
    )
    for options in ({"conventions": house}, {"exceptions": waived}):
        assert layout_failures(
            found, layouts, Path("transform"), default_style=default, **options
        )
    assert layout_failures(found, layouts, Path("transform"), conventions=house) == []


MODEL = (
    '{{ config(materialized="table") }}\n'
    "select i as order_id, date '2024-01-01' + i::int as order_created_date\n"
    "from range(10) t(i)\norder by order_created_date\n"
)


def test_build_keeps_the_marts_and_the_manifest_layout_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "marts_build")
    model = root / "transform/models/orders/marts/fct_orders__orders.sql"
    model.parent.mkdir(parents=True, exist_ok=True)
    model.write_text(MODEL)
    monkeypatch.chdir(root)
    out = tmp_path / "out"
    code, document = mb("build", "--out", str(out))
    assert (code, document["refusals"]) == (0, [])
    assert [mart["name"] for mart in document["marts"]] == ["fct_orders__orders"]
    assert (out / "manifest.json").is_file()
    code, document = mb("layout", str(out))
    assert (code, document["marts"][0]["rows"]) == (0, 10)

    model.write_text('{{ config(materialized="table") }}\nselect * from nowhere\n')
    code, document = mb("build", "--out", str(tmp_path / "broken"))
    (refusal,) = document["refusals"]
    assert (code, refusal["code"]) == (1, "marts.build_failed")


def test_build_loads_the_seeds_a_mart_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "marts_build")
    seed = root / "transform/seeds/markets.csv"
    seed.parent.mkdir(parents=True, exist_ok=True)
    seed.write_text("market_code,market_name\nDK,Denmark\nSE,Sweden\n")
    model = root / "transform/models/orders/marts/dim_orders__markets.sql"
    model.parent.mkdir(parents=True, exist_ok=True)
    model.write_text(
        '{{ config(materialized="table") }}\n'
        "select market_code, market_name from {{ ref('markets') }}\n"
    )
    monkeypatch.chdir(root)
    code, document = mb("build", "--out", str(tmp_path / "out"))
    assert (code, document["refusals"]) == (0, [])
    assert [(m["name"], m["rows"]) for m in document["marts"]] == [
        ("dim_orders__markets", 2)
    ]


def test_a_mart_s_date_ranges_count_across_its_files_in_any_order(
    tmp_path: Path,
) -> None:
    """DuckLake's parallel writer lays sorted row groups out of order, and a mart
    may span files: a date filter skips a row group by its range, so only
    overlapping ranges count."""
    days = (
        "select date '{start}' + (i // 100)::int as order_created_date "
        "from range(5000) t(i)"
    )
    for mart, starts in (
        ("fct_x__apart", ("2024-01-01", "2023-01-01")),
        ("fct_x__overlap", ("2024-01-01", "2024-01-20")),
    ):
        for index, start in enumerate(starts):
            path = tmp_path / mart / f"{index}.parquet"
            path.parent.mkdir(parents=True, exist_ok=True)
            with duckdb.connect() as connection:
                connection.execute(
                    f"copy ({days.format(start=start)}) to '{path}' "
                    "(format parquet, row_group_size 2048)"
                )
    layouts = {layout.name: layout for layout in mart_layouts(tmp_path)}
    apart, overlap = layouts["fct_x__apart"], layouts["fct_x__overlap"]
    assert (apart.files, apart.row_groups, apart.sorted_by) == (
        2,
        6,
        "order_created_date",
    )
    assert overlap.sorted_by is None
    assert overlap.dates[0].overlapping_row_groups > 0
