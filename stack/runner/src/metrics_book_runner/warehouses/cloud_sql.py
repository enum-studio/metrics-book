import re
from typing import LiteralString

from metrics_book_runner.warehouses import WarehouseRefusal

IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]*")


def refuse_name(name: str) -> str:
    if not IDENTIFIER.fullmatch(name):
        raise WarehouseRefusal(
            "warehouse_unsafe_name",
            field="identifier",
            value=name,
            rule="Names must match [a-z_][a-z0-9_]*.",
            suggestion="Use a name such as fct_orders.",
        )
    return name


def bigquery_relation(dataset: str, name: str) -> str:
    return f"`{refuse_name(dataset)}`.`{refuse_name(name)}`"


def snowflake_relation(schema: str, name: str) -> str:
    return f'"{refuse_name(schema).upper()}"."{refuse_name(name).upper()}"'


def snowflake_column_alias(name: str) -> str:
    return f'"{refuse_name(name)}"'


def bigquery_marker() -> str:
    return "select RUN_ID from `marts`.`_MB_SERVED_RUN`"


def bigquery_create_marker() -> str:
    return (
        "create table if not exists `marts`.`_MB_SERVED_RUN` "
        "as select @run_id as RUN_ID"
    )


def bigquery_save_marker() -> str:
    return "update `marts`.`_MB_SERVED_RUN` set RUN_ID = @run_id where true"


def bigquery_read(dataset: str, name: str) -> str:
    return f"select * from {bigquery_relation(dataset, name)}"


def bigquery_view(dataset: str, name: str, served: str) -> str:
    return (
        f"create or replace view {bigquery_relation(served, name)} "
        f"as {bigquery_read(dataset, name)}"
    )


def bigquery_drop_view(dataset: str, name: str) -> str:
    return f"drop view {bigquery_relation(dataset, name)}"


SNOWFLAKE_TIMEOUT = (
    "SHOW PARAMETERS LIKE 'STATEMENT_TIMEOUT_IN_SECONDS' IN WAREHOUSE IDENTIFIER(%s)"
)
SNOWFLAKE_WAREHOUSES = "SHOW WAREHOUSES LIKE %s"
SNOWFLAKE_TABLES = "SHOW TABLES IN DATABASE IDENTIFIER(%s)"
SNOWFLAKE_ROLE_GRANTS = "SHOW GRANTS TO ROLE IDENTIFIER(%s)"


def snowflake_swap(a: str, b: str) -> str:
    return (
        f'ALTER SCHEMA "{refuse_name(a).upper()}" SWAP WITH "{refuse_name(b).upper()}"'
    )


def snowflake_explain(query: str) -> str:
    return f"EXPLAIN USING JSON {query}"


def snowflake_statement(statement: LiteralString) -> str:
    return statement


def bigquery_orphan_keys(
    record_table: str, generation: str, model: str, column: str
) -> str:
    return (
        "with orphan as (select distinct r._entity_key as record_key from "
        f"{bigquery_relation('raw_records', record_table)} r "
        "where r._entity_key is not null and not exists (select 1 from "
        f"{bigquery_relation(generation, model)} e "
        f"where cast(e.`{refuse_name(column)}` as string)=r._entity_key)) "
        "select count(*), array(select record_key from orphan "
        "order by record_key limit @limit) from orphan"
    )
