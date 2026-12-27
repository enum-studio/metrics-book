import hashlib
import json
import re
from functools import lru_cache
from typing import LiteralString

from metrics_book_runner.warehouses import WarehouseRefusal

# Where Google signs a service account in, whatever a key's document names.
GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
# The least BigQuery bills for each table that a query reads.
LEAST_BILLED_BYTES = 10 * 1024**2
BILLED_IN = 1024**2
# The last way on from a run that lacks the rows it would add to.
REBUILD = (
    'Only if you can lose old rows, run it with the argument {"full_refresh": true}: '
    "it builds every incremental model from nothing, which drops each row its sources "
    "no longer hold. A mart with `full_refresh: false` needs that setting taken out "
    "first."
)
IDENTIFIER = re.compile(r"[a-z_][a-z0-9_]*")


@lru_cache(maxsize=2048)
def definition_digest(sql: str, dialect: str) -> str:
    """The same for two texts of one query, however they are spaced or commented."""
    from sqlglot import tokenize
    from sqlglot.errors import SqlglotError

    try:
        tokens = [
            (token.token_type.name, token.text) for token in tokenize(sql, read=dialect)
        ]
    except SqlglotError:
        return ""
    while tokens and tokens[-1][0] == "SEMICOLON":
        tokens.pop()
    return hashlib.sha256(json.dumps(tokens).encode()).hexdigest()


def billed_bytes(logical_bytes: int) -> int:
    """What BigQuery bills for a query that reads this much of one table."""
    return max(LEAST_BILLED_BYTES, -(-logical_bytes // BILLED_IN) * BILLED_IN)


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


def bigquery_partitions(dataset: str) -> str:
    return (
        "select table_name, partition_id, total_rows, total_logical_bytes, "
        "last_modified_time "
        f"from `{refuse_name(dataset)}`.INFORMATION_SCHEMA.PARTITIONS "
        "where table_name in unnest(@names) and partition_id is not null"
    )


def bigquery_stored_schemas(dataset: str) -> str:
    """dlt's newest stored schema of each name, the last one stored last."""
    return (
        "select schema from (select schema, inserted_at, row_number() over "
        "(partition by schema_name order by inserted_at desc) as age "
        f"from {bigquery_relation(dataset, '_dlt_version')}) "
        "where age = 1 order by inserted_at"
    )


def snowflake_relation(schema: str, name: str) -> str:
    return f'"{refuse_name(schema).upper()}"."{refuse_name(name).upper()}"'


def snowflake_column_alias(name: str) -> str:
    return f'"{refuse_name(name)}"'


def bigquery_read(dataset: str, name: str) -> str:
    return f"select * from {bigquery_relation(dataset, name)}"


SNOWFLAKE_TIMEOUT = (
    "SHOW PARAMETERS LIKE 'STATEMENT_TIMEOUT_IN_SECONDS' IN WAREHOUSE IDENTIFIER(%s)"
)
SNOWFLAKE_WAREHOUSES = "SHOW WAREHOUSES LIKE %s"
SNOWFLAKE_TABLES = "SHOW TABLES IN DATABASE IDENTIFIER(%s)"
SNOWFLAKE_ROLE_GRANTS = "SHOW GRANTS TO ROLE IDENTIFIER(%s)"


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
