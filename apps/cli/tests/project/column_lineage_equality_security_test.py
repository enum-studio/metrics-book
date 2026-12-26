"""The tracer reads each query in place. sqlglot's own way is to copy the whole
query for each column it follows and trim the copy to that column. A trace
decides which columns are masked, so both must give the same one, value by value.
"""

from itertools import product
from typing import Any

import pytest
from sqlglot import exp
from sqlglot.lineage import lineage

from metrics_book import column_lineage
from metrics_book.column_lineage import (
    ColumnTrace,
    CompiledModel,
    KeptTraces,
    ModelTrace,
    column_edges,
    trace_model,
)

SCHEMA = {
    "db.raw.orders": {
        "id": "bigint",
        "customer_id": "bigint",
        "amount": "decimal(10,2)",
        "email": "varchar",
    },
    "db.raw.customers": {"id": "bigint", "email": "varchar", "city": "varchar"},
    "db.raw.old_orders": {
        "id": "bigint",
        "buyer": "bigint",
        "total": "decimal(10,2)",
        "contact": "varchar",
    },
}
DIALECTS = ("duckdb", "bigquery", "postgres", "snowflake")

# What a model may read, each under the name r with the columns of orders.
RELATIONS = {
    "table": "db.raw.orders as r",
    "derived": "(select * from db.raw.orders) as r",
    "union": "(select * from db.raw.orders"
    " union all select * from db.raw.old_orders) as r",
    "renamed": "(select id, buyer as customer_id, total as amount,"
    " lower(contact) as email from db.raw.old_orders) as r",
    "join": "(select o.id, o.customer_id, o.amount, c.email from db.raw.orders as o"
    " left join db.raw.customers as c on o.customer_id = c.id) as r",
    "undescribed": "db.raw.unknown as r",
    "column_list": "db.raw.orders as r(id, customer_id, amount, email)",
}
# What it makes of them.
ITEMS = {
    "star": "*",
    "relation_star": "r.*, r.id as again",
    "named": "r.id, r.customer_id as buyer, r.amount",
    "changed": "r.id, lower(trim(r.email)) as email, r.amount * 2 as doubled,"
    " case when r.amount > 1 then r.email else 'none' end as mixed",
    "windowed": "r.id, row_number() over (partition by r.email order by r.id) as n,"
    " sum(r.amount) over (partition by r.customer_id) as total",
    "scalar_subquery": "r.id, (select max(c.email) from db.raw.customers as c"
    " where c.id = r.customer_id) as latest",
    "unnamed": "r.id, r.amount + 1, count(*) over ()",
    "duplicate": "r.id, r.customer_id as id, r.email",
    "untyped_function": "r.id, some_udf(r.email) as hidden",
    "undeclared": "r.id, r.phone, r.amount",
}
# Where the select stands in the whole query.
QUERIES = {
    "plain": "select {items} from {relation}",
    "cte": "with base as (select * from {relation}),"
    " made as (select {items} from base as r) select * from made",
    "union": "select {items} from {relation}"
    " union all select {items} from db.raw.old_orders as r",
    "nested": "select * from"
    " (select * from (select {items} from {relation}) as a) as b",
}
ODD = (
    "select from where",
    "",
    "create table t as select 1 as id",
    "select 1 as id, 'x' as email",
    "select * from db.raw.orders union by name select * from db.raw.customers",
    "with recursive up as (select id, email from db.raw.orders union all"
    " select u.id, o.email from up as u join db.raw.orders as o on u.id = o.id)"
    " select * from up",
    "select * from read_csv('orders.csv')",
    "select orders from db.raw.orders",
    "select columns('e.*') from db.raw.orders",
    "select * exclude (email) from db.raw.orders",
    "select * replace (lower(email) as email) from db.raw.orders",
    "select t.x, o.id from db.raw.orders as o, unnest([o.email, 'a']) as t(x)",
    "select * from (select id, city, email from db.raw.customers)"
    " pivot (max(email) for city in ('a', 'b'))",
    "select id from db.raw.orders where email in"
    " (select email from db.raw.customers) order by amount",
)
SQL = {
    **{
        "-".join(names): QUERIES[names[0]].format(
            items=ITEMS[names[1]], relation=RELATIONS[names[2]]
        )
        for names in product(QUERIES, ITEMS, RELATIONS)
    },
    **{f"odd-{at}": sql for at, sql in enumerate(ODD)},
}
# The columns a warehouse or a YAML file may name for a model, one of them wrong.
NAMES = ("id", "Email", "email", "amount", "buyer", "hidden", "not_there")


def models() -> list[CompiledModel]:
    return [CompiledModel(name, "", sql, NAMES) for name, sql in SQL.items()]


def every_trace(dialect: str) -> tuple[ColumnTrace, list[ModelTrace]]:
    """Each model traced by both ways in. Every way of knowing a relation is
    used: described in full, in part, and open to columns nobody declared."""
    known: tuple[dict[str, Any], ...] = (
        {},
        {"partial": {"db.raw.orders"}},
        {"open_relations": {"db.raw.orders", "db.raw.old_orders"}},
    )
    return column_edges(models(), SCHEMA, dialect), [
        trace_model(model, SCHEMA, dialect, **relations)
        for relations in known
        for model in models()
    ]


@pytest.fixture
def copying(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    """Makes the tracer let sqlglot copy and trim, as it did before."""

    def trimmed(*args: Any, **kwargs: Any) -> Any:
        assert kwargs["trim_selects"] is False
        return lineage(*args, **{**kwargs, "trim_selects": True})

    monkeypatch.setattr(column_lineage, "lineage", trimmed)
    return monkeypatch


@pytest.mark.parametrize("dialect", DIALECTS)
def test_reading_in_place_gives_the_trace_that_copying_gives(
    copying: pytest.MonkeyPatch, dialect: str
) -> None:
    copied_edges, copied = every_trace(dialect)
    copying.undo()
    edges, traces = every_trace(dialect)

    assert edges.edges == copied_edges.edges
    assert edges.unresolved == copied_edges.unresolved
    for model, trace, expected in zip(models() * 3, traces, copied, strict=True):
        assert trace == expected, model.name
    # The models hold what they are meant to: traced columns, columns that
    # cannot be traced, outputs that cannot be named and undeclared reads.
    assert edges.edges and edges.unresolved
    assert {trace.columns is None for trace in traces} == {True, False}
    assert any(trace.undeclared for trace in traces)


def test_versions_of_one_model_never_share_a_trace(
    copying: pytest.MonkeyPatch,
) -> None:
    versions = [
        CompiledModel("orders", "", f"select {item} as v from db.raw.orders", ["v"])
        for item in ("id", "email", "lower(email)", "id")
    ]
    copied = column_edges(versions, SCHEMA, "duckdb")
    copying.undo()

    assert column_edges(versions, SCHEMA, "duckdb", KeptTraces()) == copied
    assert [edge.parent_column for edge in copied.edges] == [
        "id",
        "email",
        "email",
        "id",
    ]


def test_a_wider_model_copies_no_more_queries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    copies = 0
    copy = exp.Select.copy

    def counted(self: exp.Select) -> exp.Select:
        nonlocal copies
        copies += 1
        return copy(self)

    monkeypatch.setattr(exp.Select, "copy", counted)

    def copies_for(width: int) -> int:
        nonlocal copies
        copies = 0
        names = [f"c{at}" for at in range(width)]
        trace = trace_model(
            CompiledModel(
                "wide",
                "",
                "with a as (select * from db.raw.wide), b as (select * from a)"
                " select * from b",
                names,
            ),
            {"db.raw.wide": dict.fromkeys(names, "varchar")},
            "duckdb",
        )
        assert len(trace.edges) == width
        return copies

    assert copies_for(40) == copies_for(4)
