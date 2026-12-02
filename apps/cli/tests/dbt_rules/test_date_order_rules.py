"""A fact mart ends ordered by its date (docs/standards/performance.md, Storage)."""

from dataclasses import replace
from pathlib import Path

import pytest

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord, load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.rules import manifest_failures

RULE = "models.date_ordered_prefixes"
UNORDERED = 'with final as (select * from {{ ref("x") }})\nselect *\nfrom final\n'


def manifest(name: str, code: str, materialized: str = "table") -> dict:
    node = dict(
        name=name,
        alias=name,
        unique_id=f"model.acme.{name}",
        package_name="acme",
        resource_type="model",
        original_file_path=f"models/orders/marts/{name}.sql",
        tags=[],
        contract={"enforced": True},
        columns={},
        raw_code=code,
        config={"materialized": materialized},
    )
    return {
        "metadata": {"project_name": "acme"},
        "nodes": {node["unique_id"]: node},
        "unit_tests": {},
    }


def date_order(
    name: str, code: str, materialized: str = "table", **options: object
) -> list[str]:
    return [
        failure.message
        for failure in manifest_failures(
            manifest(name, code, materialized), Path("."), **options
        )
        if failure.rule_id == RULE
    ]


@pytest.mark.parametrize(
    "ending",
    [
        'from final {{ order_by_date("order_created_date") }}\n',
        'from final\n{{- order_by_date("order_created_date") -}}\n',
        "from final\norder by order_created_date\n",
        "from final ORDER\n  BY order_created_date, order_id\n",
        # An expression in parentheses still orders the final select.
        "from final order by coalesce(order_created_date, order_updated_date)\n",
        "from final order by cast(order_created_at as date)\n",
    ],
)
def test_a_fact_mart_ordered_by_sql_or_the_template_macro_passes(ending: str) -> None:
    code = 'with final as (select * from {{ ref("x") }})\nselect *\n' + ending
    assert date_order("fct_orders__orders", code) == []


@pytest.mark.parametrize(
    "code",
    [
        UNORDERED,
        # Inside a CTE, an order by orders nothing the warehouse stores.
        "with final as (select * from x order by order_created_date)\n"
        "select * from final\n",
        # A window's order by is not the stored order.
        "select sum(a) over (order by order_created_date) as total from x\n",
        "select * from final -- order by order_created_date\n",
        "select * from final {# order by order_created_date #}\n",
        "select * from final /* order by order_created_date */\n",
        "select ')' as closing, * from final\n",
    ],
)
def test_an_unordered_fact_mart_is_refused_with_the_form_to_write(code: str) -> None:
    (message,) = date_order("fct_orders__orders", code)
    assert "select * from final order by <date>" in message
    assert "performance.md" in message
    # A warehouse that prunes by partition or cluster has its own route.
    assert "partition_by or cluster_by" in message
    assert "models.date_ordered_prefixes off" in message


def test_a_select_inside_parentheses_after_the_order_by_does_not_hide_it() -> None:
    code = (
        "with final as (select * from x)\nselect *\nfrom final\n"
        "order by (select max(d) from y), order_created_date\n"
    )
    assert date_order("fct_orders__orders", code) == []


@pytest.mark.parametrize("materialized", ["view", "ephemeral"])
def test_a_view_or_ephemeral_fact_stores_no_rows_to_order(materialized: str) -> None:
    assert date_order("fct_orders__orders", UNORDERED, materialized) == []


def test_dimensions_and_other_layers_are_not_held() -> None:
    assert date_order("dim_orders__customers", UNORDERED) == []
    assert date_order("int_orders__join_lines", UNORDERED) == []


def test_a_project_sets_its_own_prefixes_or_turns_the_rule_off() -> None:
    custom = replace(
        DEFAULTS,
        model_prefixes={**DEFAULTS.model_prefixes, "marts": ("fact_", "dim_")},
        date_ordered_prefixes=("fact_",),
    )
    assert date_order("fact_orders__orders", UNORDERED, conventions=custom)
    off = replace(DEFAULTS, off=frozenset({RULE}))
    assert date_order("fct_orders__orders", UNORDERED, conventions=off) == []


def test_a_model_exception_waives_the_rule_for_that_model() -> None:
    exceptions = Exceptions(
        (ExceptionRecord(RULE, "read whole, never by a date", "fct_orders__orders"),)
    )
    found = date_order(
        "fct_orders__orders",
        UNORDERED,
        exceptions=exceptions,
        excepted_models=frozenset(),
    )
    assert found == []
    assert exceptions.matched


def test_a_project_that_renamed_fct_is_held_by_its_own_prefix(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nmodels:\n  prefixes:\n    marts: [fact_, dim_]\n"
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    assert date_order("fact_orders__orders", UNORDERED, conventions=loaded.conventions)
