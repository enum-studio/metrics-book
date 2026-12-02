"""What a SQL text reads, by sqlglot scope: the one resolver the domains check,
the api build stage and the runner's dataset authority share.

A relation is every table name a statement reads that is not a CTE visible in
its own scope. An unqualified name that matches a CTE of another scope is a
relation: the warehouse resolves it through its search path, so it can read a
model in the default schema.

A table function reads nothing only when it is on `HARMLESS_TABLE_FUNCTIONS`.
Any other one counts as a read whose relation cannot be known, so a caller
fails closed on it. A function that runs SQL or reads a table from a string,
or one that reads a path, is refused by name wherever it appears, in a FROM
clause or in a scalar position (`refused_function`).

It reads plain strings and returns plain values, so the CLI and the runner both
import it. The policy tags lineage tracer (`project/column_tags.py`) still
walks SQL on its own; folding it in here is a follow-up (`docs/decisions/catalog.md`).
"""

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from sqlglot import exp

# The table functions that read no relation, the one list of them.
HARMLESS_TABLE_FUNCTIONS = frozenset({"range", "generate_series", "unnest"})
# Functions that run SQL or read a table named by a string, refused by name.
SQL_RUNNERS = frozenset(
    {
        "query",
        "query_table",
        "query_to_xml",
        "table_to_xml",
        "cursor_to_xml",
        # Postgres text search functions that run their query argument.
        "ts_stat",
        "ts_rewrite",
    }
)
# The rest of each family: Postgres's other *_to_xml readers, dblink, and
# tablefunc's crosstab, crosstab2 to crosstab4 and connectby, which run a query
# or read a table named by a string. tablefunc is a trusted extension, so a
# database owner can create it without a superuser.
RUNNER_FAMILY = re.compile(r"^(?:.*_to_xml.*|dblink.*|crosstab.*|connectby)$")
# DuckDB's file readers: read_csv, read_parquet, read_json, read_text and more.
PATH_READER = re.compile(r"^read_")

RUNS_SQL = "runs_sql"
READS_PATH = "reads_path"
TABLE_FUNCTION = "table_function"


@dataclass(frozen=True)
class SqlRead:
    """One thing a statement reads.

    A relation has `function` None, `parts` as written (catalog, schema, name,
    whichever are given) and `schema` and `name` case-folded, `schema` "" when
    it is unqualified. A table function has `function`, its name lowercased,
    and `refused` None only when it is harmless. A function refused by name
    carries `RUNS_SQL` or `READS_PATH`; any other table function carries
    `TABLE_FUNCTION`."""

    spelling: str
    schema: str
    name: str
    parts: tuple[str, ...] = ()
    function: str | None = None
    refused: str | None = None


def refused_function(name: str) -> str | None:
    """Why a function of this name is refused wherever it appears, or None."""
    lowered = name.casefold()
    if lowered in SQL_RUNNERS or RUNNER_FAMILY.match(lowered):
        return RUNS_SQL
    if PATH_READER.match(lowered):
        return READS_PATH
    return None


def _function_name(node: "exp.Expr") -> str:
    from sqlglot import exp

    if isinstance(node, exp.Anonymous):
        return str(node.name).casefold()
    if isinstance(node, (exp.GenerateSeries, exp.ExplodingGenerateSeries)):
        return "generate_series"
    if isinstance(node, (exp.Unnest, exp.Explode)):
        return "unnest"
    if isinstance(node, exp.Func):
        return node.sql_name().casefold()
    return type(node).__name__.casefold()


def _table_function(table: "exp.Table", dialect: str | None) -> SqlRead:
    function = table.this
    name = _function_name(function)
    refused = refused_function(name)
    # A harmless name counts only unqualified: `marts.range(1)` may be a user
    # macro that shadows the built-in and reads a table.
    qualified = bool(table.db or table.catalog)
    if refused is None and (qualified or name not in HARMLESS_TABLE_FUNCTIONS):
        refused = TABLE_FUNCTION
    return SqlRead(function.sql(dialect=dialect), "", name, (), name, refused)


def sql_reads(sql: str, dialect: str | None) -> list[SqlRead] | None:
    """Everything a SQL text reads, in statement order, or None when sqlglot
    cannot parse it or walk its scopes."""
    # Imported here: sqlglot is slow to import, and the runner reads plain values.
    import sqlglot
    from sqlglot import exp
    from sqlglot.errors import SqlglotError
    from sqlglot.optimizer.normalize_identifiers import normalize_identifiers
    from sqlglot.optimizer.scope import Scope, traverse_scope

    try:
        statements = sqlglot.parse(sql, read=dialect)
        found: list[SqlRead] = []
        for statement in statements:
            if statement is None:
                continue
            # A table node that a scope selects from a CTE it sees is no relation.
            # Names match as the warehouse matches them: unquoted names fold to
            # lower case, a quoted one keeps its case on Postgres, and DuckDB
            # ignores case. So the scopes are walked on a normalized copy, and
            # its nodes map back to the statement's by walk order.
            normalized = normalize_identifiers(statement.copy(), dialect=dialect)
            originals = list(statement.walk())
            copies = list(normalized.walk())
            if len(originals) != len(copies):
                return None
            position = {id(node): index for index, node in enumerate(copies)}
            cte_positions: set[int] = set()
            for scope in traverse_scope(normalized):
                for selected, source in scope.selected_sources.values():
                    if isinstance(source, Scope) and isinstance(selected, exp.Table):
                        cte_positions.add(position[id(selected)])
                # Semi and anti join sources are not in selected_sources.
                for table in scope.tables:
                    if (
                        not table.db
                        and not table.catalog
                        and isinstance(scope.cte_sources.get(table.name), Scope)
                    ):
                        cte_positions.add(position[id(table)])
            for index, node in enumerate(originals):
                if isinstance(node, exp.Table):
                    if index in cte_positions:
                        continue
                    if not isinstance(node.this, exp.Identifier):
                        found.append(_table_function(node, dialect))
                        continue
                    parts = tuple(part.name for part in node.parts)
                    found.append(
                        SqlRead(
                            ".".join(parts),
                            node.db.casefold(),
                            node.name.casefold(),
                            parts,
                        )
                    )
                elif isinstance(node, exp.Func) and not isinstance(
                    node.parent, exp.Table
                ):
                    name = _function_name(node)
                    if refused := refused_function(name):
                        found.append(
                            SqlRead(
                                node.sql(dialect=dialect), "", name, (), name, refused
                            )
                        )
    except SqlglotError:
        return None
    return found
