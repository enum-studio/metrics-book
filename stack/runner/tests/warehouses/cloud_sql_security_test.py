"""cloud_sql.py must refuse unsafe identifiers before quoting SQL names."""

import pytest

from metrics_book_runner.warehouses import WarehouseError, WarehouseRefusal
from metrics_book_runner.warehouses import cloud_sql as sql


def test_sql_identifiers() -> None:
    assert (
        sql.bigquery_relation("marts__abc", "fct_orders") == "`marts__abc`.`fct_orders`"
    )
    assert (
        sql.snowflake_relation("marts__abc", "fct_orders")
        == '"MARTS__ABC"."FCT_ORDERS"'
    )
    assert sql.snowflake_column_alias("order_id") == '"order_id"'


@pytest.mark.parametrize(
    "name",
    [
        "",
        "UPPER",
        "a.b",
        "a`",
        'a"',
        "a;drop",
        "x\n",
        "x\u2028",
        "x\u202e",
        "é",
        "1x",
        "X" * 254,
        "X" * 255,
    ],
)
def test_sql_refusals_have_structured_safe_values(name: str) -> None:
    for build in (sql.bigquery_relation, sql.snowflake_relation):
        for args in ((name, "safe"), ("safe", name)):
            with pytest.raises(WarehouseRefusal) as error:
                build(*args)
            refusal = error.value
            assert refusal.code == "warehouse_unsafe_name"
            assert refusal.field and refusal.value == name
            assert all(
                ord(character) >= 32 and not 127 <= ord(character) <= 159
                for character in str(refusal)
            )
            assert str(refusal).isprintable()
            measured = repr(name)
            if len(measured) > 256:
                measured = measured[:253] + "..."
            assert (
                str(refusal) == f"{refusal.code}: {refusal.rule} Measured: {measured}. "
                f"{refusal.suggestion}"
            )
    with pytest.raises(WarehouseError, match="warehouse_unsafe_name"):
        sql.snowflake_column_alias(name)
