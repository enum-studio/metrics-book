import json
from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book.column_lineage import (
    ColumnTrace,
    CompiledModel,
    KeptTraces,
    column_edges,
    trace_model,
)

FIXTURES = Path(__file__).parent / "fixtures" / "columns"
DIALECTS = ["duckdb", "postgres"]

ORDERS = '"warehouse"."raw"."orders"'
CUSTOMERS = '"warehouse"."raw"."customers"'


def load_schema(directory: Path) -> dict[str, dict[str, str]]:
    schema: dict[str, dict[str, str]] = json.loads(
        (directory / "schema.json").read_text()
    )
    return schema


def trace_case(case: str, columns: list[str], dialect: str) -> ColumnTrace:
    model = CompiledModel(
        name=case,
        relation=f'"warehouse"."mart"."{case}"',
        compiled_sql=(FIXTURES / "cases" / f"{case}.sql").read_text(),
        columns=columns,
    )
    return column_edges([model], load_schema(FIXTURES), dialect)


def edges_of(trace: ColumnTrace) -> set[tuple[str, str, str, str]]:
    return {
        (e.column, e.parent_relation, e.parent_column, e.edge_type) for e in trace.edges
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_renamed_column_is_a_rename_and_an_untouched_one_a_pass_through(
    dialect: str,
) -> None:
    trace = trace_case("rename", ["order_id", "customer_id"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("order_id", ORDERS, "id", "rename"),
        ("customer_id", ORDERS, "customer_id", "pass_through"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_cast_is_a_transformation(dialect: str) -> None:
    trace = trace_case("cast", ["amount_rounded"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("amount_rounded", ORDERS, "amount", "transformation"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_select_star_through_two_ctes_is_a_pass_through_per_column(
    dialect: str,
) -> None:
    columns = ["id", "customer_id", "amount", "discount", "created_at"]
    trace = trace_case("star_two_ctes", columns, dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {(c, ORDERS, c, "pass_through") for c in columns}


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_join_traces_columns_to_the_side_they_come_from(dialect: str) -> None:
    columns = ["order_id", "customer_id", "customer_name", "country"]
    trace = trace_case("join", columns, dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("order_id", ORDERS, "id", "rename"),
        ("customer_id", ORDERS, "customer_id", "pass_through"),
        ("customer_name", CUSTOMERS, "name", "rename"),
        ("country", CUSTOMERS, "country", "pass_through"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_coalesce_gives_a_transformation_edge_from_each_argument(
    dialect: str,
) -> None:
    trace = trace_case("coalesce", ["net_amount"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("net_amount", ORDERS, "amount", "transformation"),
        ("net_amount", ORDERS, "discount", "transformation"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_window_function_reads_its_partition_and_order_columns(
    dialect: str,
) -> None:
    trace = trace_case("window", ["id", "order_rank"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("id", ORDERS, "id", "pass_through"),
        ("order_rank", ORDERS, "customer_id", "transformation"),
        ("order_rank", ORDERS, "created_at", "transformation"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_the_strongest_type_along_a_chain_of_ctes_wins(dialect: str) -> None:
    trace = trace_case("chain", ["order_id", "order_key"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        # rename in one CTE, then a cast in the next
        ("order_id", ORDERS, "id", "transformation"),
        # rename in one CTE, then a rename in the next
        ("order_key", ORDERS, "id", "rename"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_an_ambiguous_column_is_reported_and_its_neighbour_still_traced(
    dialect: str,
) -> None:
    trace = trace_case("unresolved", ["id", "ambiguous_id"], dialect)

    assert edges_of(trace) == {("id", ORDERS, "id", "pass_through")}
    assert [(u.model, u.column) for u in trace.unresolved] == [
        ("unresolved", "ambiguous_id")
    ]
    assert "does not describe" in trace.unresolved[0].reason


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_column_the_schema_does_not_have_is_unresolved(dialect: str) -> None:
    trace = trace_case("missing_column", ["id", "missing_column"], dialect)

    assert edges_of(trace) == {("id", ORDERS, "id", "pass_through")}
    assert [(u.column, u.reason) for u in trace.unresolved] == [
        ("missing_column", f"{ORDERS} has no column missing_column")
    ]


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_qualified_column_the_schema_lacks_leaves_the_whole_model_unresolved(
    dialect: str,
) -> None:
    trace = trace_case("qualified_missing_column", ["id", "missing_column"], dialect)

    assert trace.edges == []
    assert [u.column for u in trace.unresolved] == ["id", "missing_column"]
    assert all("Unknown column: missing_column" in u.reason for u in trace.unresolved)


@pytest.mark.parametrize("dialect", DIALECTS)
def test_select_star_from_a_table_missing_from_the_schema_is_unresolved(
    dialect: str,
) -> None:
    trace = trace_case("unknown_table", ["id"], dialect)

    assert trace.edges == []
    assert [u.column for u in trace.unresolved] == ["id"]


@pytest.mark.parametrize("dialect", DIALECTS)
def test_sql_that_does_not_parse_leaves_every_column_unresolved(
    dialect: str,
) -> None:
    trace = trace_case("macro_leftover", ["id", "customer_id"], dialect)

    assert trace.edges == []
    assert [u.column for u in trace.unresolved] == ["id", "customer_id"]
    assert {u.reason for u in trace.unresolved} == {
        "the compiled SQL cannot be analysed: "
        "Invalid expression / Unexpected token at line 3, column 2"
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_macro_value_in_one_column_leaves_the_others_traced(dialect: str) -> None:
    trace = trace_case("macro_value", ["id", "picked"], dialect)

    assert edges_of(trace) == {("id", ORDERS, "id", "pass_through")}
    assert [u.column for u in trace.unresolved] == ["picked"]


@pytest.mark.parametrize("dialect", DIALECTS)
def test_pivoted_columns_are_unresolved_not_guessed(dialect: str) -> None:
    trace = trace_case("pivot", ["id", "1", "2"], dialect)

    assert trace.edges == []
    assert [u.column for u in trace.unresolved] == ["id", "1", "2"]


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_column_that_loses_a_scalar_subquery_is_unresolved_not_partial(
    dialect: str,
) -> None:
    trace = trace_case("scalar_subquery", ["day"], dialect)

    assert trace.edges == []
    assert [u.column for u in trace.unresolved] == ["day"]
    assert "dropped part of the column" in trace.unresolved[0].reason


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_union_branch_is_typed_against_the_name_the_union_outputs(
    dialect: str,
) -> None:
    trace = trace_case("union", ["k", "amount"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("k", ORDERS, "id", "rename"),
        # the second branch calls it customer_id, the union calls it k
        ("k", ORDERS, "customer_id", "rename"),
        ("amount", ORDERS, "amount", "transformation"),
        ("amount", ORDERS, "discount", "rename"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_union_inside_a_cte_types_each_branch_against_the_cte_column(
    dialect: str,
) -> None:
    trace = trace_case("union_in_cte", ["k"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("k", ORDERS, "id", "rename"),
        ("k", ORDERS, "customer_id", "rename"),
        ("k", CUSTOMERS, "id", "rename"),
    }


@pytest.mark.parametrize("case", ["union_nested_left", "union_nested_right"])
@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_union_nested_in_another_union_names_every_branch_for_the_outer_output(
    case: str, dialect: str
) -> None:
    trace = trace_case(case, ["k"], dialect)

    # Only the outermost union's first branch says what the column is called;
    # the branches of the union inside it are named after it.
    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("k", ORDERS, "id", "rename"),
        ("k", ORDERS, "customer_id", "rename"),
        ("k", CUSTOMERS, "id", "rename"),
    }


@pytest.mark.parametrize("dialect", DIALECTS)
def test_the_union_inside_a_union_does_not_name_its_branches_after_its_own_first(
    dialect: str,
) -> None:
    trace = trace_case("union_nested_cast", ["k"], dialect)

    # The inner union starts with a cast, which is called `id`. Were its other
    # branch named after that, customers.id would read as a pass_through.
    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("k", ORDERS, "id", "transformation"),
        ("k", CUSTOMERS, "id", "rename"),
    }


@pytest.mark.parametrize("case", ["union_rename_first", "union_cast_first"])
@pytest.mark.parametrize("dialect", DIALECTS)
def test_a_parent_reached_by_two_branches_keeps_the_strongest_type(
    case: str, dialect: str
) -> None:
    trace = trace_case(case, ["k"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {("k", ORDERS, "id", "transformation")}


@pytest.mark.parametrize("dialect", DIALECTS)
def test_columns_read_through_a_derived_table_are_traced(dialect: str) -> None:
    trace = trace_case("derived_table", ["order_id", "amount", "name_count"], dialect)

    assert trace.unresolved == []
    assert edges_of(trace) == {
        ("order_id", ORDERS, "id", "rename"),
        ("amount", ORDERS, "amount", "pass_through"),
        ("name_count", CUSTOMERS, "name", "transformation"),
    }


def test_the_same_sql_gives_the_same_edges_in_both_dialects() -> None:
    columns = {
        "union": ["k", "amount"],
        "union_in_cte": ["k"],
        "derived_table": ["order_id", "amount", "name_count"],
        "rename": ["order_id", "customer_id"],
        "cast": ["amount_rounded"],
        "star_two_ctes": ["id", "customer_id", "amount", "discount", "created_at"],
        "join": ["order_id", "customer_id", "customer_name", "country"],
        "coalesce": ["net_amount"],
        "window": ["id", "order_rank"],
        "chain": ["order_id", "order_key"],
    }
    for case, case_columns in columns.items():
        duckdb = trace_case(case, case_columns, "duckdb")
        postgres = trace_case(case, case_columns, "postgres")

        assert duckdb.edges, case
        assert duckdb == postgres, case


# The template's own models, compiled by its dev build (dbt compile on duckdb).
TEMPLATE = FIXTURES / "template"
TEMPLATE_MODELS = {
    "stg_orders_base__sample_ecommerce_refunds": "staging",
    "int_orders_base__calculate_refund_line_amounts": "intermediate",
    "fct_orders_base__refund_lines": "marts",
}


def template_models(schema: dict[str, dict[str, str]]) -> list[CompiledModel]:
    models = []
    for name, layer in TEMPLATE_MODELS.items():
        relation = f'"build"."tpl_ecommerce_{layer}"."{name}"'
        models.append(
            CompiledModel(
                name=name,
                relation=relation,
                compiled_sql=(TEMPLATE / f"{name}.sql").read_text(),
                columns=list(schema[relation]),
            )
        )
    return models


@pytest.mark.parametrize("dialect", DIALECTS)
def test_the_template_models_resolve_every_column_to_the_right_parent(
    dialect: str,
) -> None:
    schema = load_schema(TEMPLATE)
    trace = column_edges(template_models(schema), schema, dialect)

    assert trace.unresolved == []
    staging = '"build"."tpl_ecommerce_staging"'
    stg_refunds = f'{staging}."stg_orders_base__sample_ecommerce_refunds"'
    stg_lines = f'{staging}."stg_orders_base__sample_ecommerce_refund_lines"'
    int_lines = (
        '"build"."tpl_ecommerce_intermediate".'
        '"int_orders_base__calculate_refund_line_amounts"'
    )
    raw_refunds = '"build"."raw_sample_ecommerce"."refunds"'
    order_lines = '"build"."tpl_ecommerce_marts"."fct_orders_base__order_lines"'
    stg, int_, fct = list(TEMPLATE_MODELS)
    expected = {
        # a cast, and a rename
        (stg, "refund_id", raw_refunds, "refund_id", "transformation"),
        (stg, "refund_reason", raw_refunds, "reason", "rename"),
        # a join: the line from one side, the refund from the other
        (int_, "refund_line_id", stg_lines, "refund_line_id", "pass_through"),
        (int_, "refund_id", stg_refunds, "refund_id", "pass_through"),
        # a cast over the difference of two columns
        (
            int_,
            "refund_excl_vat_eur",
            stg_lines,
            "refund_incl_vat_eur",
            "transformation",
        ),
        (int_, "refund_excl_vat_eur", stg_lines, "refund_vat_eur", "transformation"),
        # select * through CTEs into the mart
        (fct, "refund_reason", int_lines, "refund_reason", "pass_through"),
        (fct, "is_sold_item", order_lines, "is_sold_item", "pass_through"),
    }
    found = {
        (e.model, e.column, e.parent_relation, e.parent_column, e.edge_type)
        for e in trace.edges
    }
    assert expected <= found
    assert {e.model for e in trace.edges} == set(TEMPLATE_MODELS)


def test_the_template_models_trace_alike_in_both_dialects() -> None:
    schema = load_schema(TEMPLATE)
    models = template_models(schema)

    assert column_edges(models, schema, "duckdb") == column_edges(
        models, schema, "postgres"
    )


def test_kept_edges_are_used_again_only_for_equal_sql_and_parents() -> None:
    """The catalog's graph, which the check in front of publish reads too."""
    kept = KeptTraces()
    schema = {ORDERS: {"id": "int", "email": "text"}}
    asked = CompiledModel("m", "", f"select id as a, email as b from {ORDERS}", ["a"])

    def traced(model: CompiledModel, known: dict[str, dict[str, str]]) -> ColumnTrace:
        trace = column_edges([model], known, "duckdb", kept)
        assert trace == column_edges([model], known, "duckdb")
        return trace

    first = traced(asked, schema)
    assert traced(asked, schema) == first
    assert (kept.traced, kept.reused) == (1, 1)

    assert traced(replace(asked, columns=["b"]), schema) != first
    changed = replace(asked, compiled_sql=f"select email as a from {ORDERS}")
    assert traced(changed, schema) != first
    # id is gone from the parent, so a can no longer be traced to it.
    traced(asked, schema)
    assert traced(asked, {ORDERS: {"email": "text"}}) != first
    assert kept.reused == 1

    # The check's trace of the same model is another one.
    traced(asked, schema)
    trace = trace_model(asked, schema, "duckdb", kept=kept)
    assert trace == trace_model(asked, schema, "duckdb")
    assert trace.columns == ("a", "b")
    assert kept.reused == 1
