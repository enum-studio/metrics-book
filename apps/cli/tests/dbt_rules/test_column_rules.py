"""The column rules of docs/standards/sql.md that a name and a type can decide."""

import pytest

from metrics_book.dbt_rules.rules import column_problem


@pytest.mark.parametrize(
    ("name", "data_type"),
    [
        ("order_line_id", "varchar"),
        ("address_line_1", None),
        ("is_cancelled_order", "boolean"),
        ("has_discount_code", "BOOLEAN"),
        ("order_created_timestamp", "timestamp with time zone"),
        ("order_created_timestamp", "timestamptz"),
        ("order_created_timestamp", "timestamp(6)"),
        ("order_created_date", "date"),
        ("net_sales_excl_vat_eur", "decimal(18, 4)"),
        # The type decides, not the name: nothing says a `_date` column is a date.
        ("order_created_date", "varchar"),
        ("is_cancelled", "varchar"),
    ],
)
def test_a_column_that_follows_the_rules_has_no_problem(
    name: str, data_type: str | None
) -> None:
    assert column_problem(name, data_type) is None


@pytest.mark.parametrize(
    ("name", "data_type", "complaint"),
    [
        ("OrderId", "varchar", "lowercase snake_case"),
        ("order-id", None, "lowercase snake_case"),
        ("_dlt_id", None, "lowercase snake_case"),
        ("order__id", None, "lowercase snake_case"),
        ("cancelled", "boolean", "is_ or has_"),
        ("cancelled", "bool", "is_ or has_"),
        ("order_created", "timestamp", "_timestamp"),
        ("order_created", "timestamp with time zone", "_timestamp"),
        ("order_created_at", "timestamptz", "_timestamp"),
        ("order_created", "date", "_date"),
    ],
)
def test_a_column_that_breaks_a_rule_says_which(
    name: str, data_type: str | None, complaint: str
) -> None:
    problem = column_problem(name, data_type)

    assert problem is not None
    assert complaint in problem[0]
