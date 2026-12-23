"""A source column no YAML declares carries no policy tag, so a model that reads
it under a new name could show a personal value in full. In a project that tags
a column, the guard names each such column, whatever shape the SQL reads it in."""

from collections.abc import Mapping

import pytest
from sqlglot.errors import SqlglotError

from metrics_book import column_lineage
from metrics_book.project.column_tags import trace_lineage

SOURCE = "source.t.raw.customers"
ORDERS = "source.t.raw.orders"
SRC = "{{ source('raw', 'customers') }}"
OTHER = "{{ source('raw', 'orders') }}"


def columns(*names: str) -> dict[str, object]:
    return {
        name: {
            "name": name,
            "data_type": "text",
            "meta": {"policy_tags": ["pii"]} if name == "email" else {},
        }
        for name in names
    }


def source(name: str, *names: str) -> dict[str, object]:
    return {
        "resource_type": "source",
        "source_name": "raw",
        "name": name,
        "original_file_path": "models/raw.yml",
        "relation_name": f'"db"."raw"."{name}"',
        "columns": columns(*names),
    }


def model(name: str, sql: str, *depends_on: str) -> dict[str, object]:
    return {
        "resource_type": "model",
        "package_name": "t",
        "name": name,
        "relation_name": f'"db"."main"."{name}"',
        "depends_on": {"nodes": list(depends_on or (SOURCE, ORDERS))},
        "raw_code": sql,
        "columns": columns("id"),
        "config": {"contract": {"enforced": True}},
    }


def undeclared(models: Mapping[str, object]) -> dict[str, list[str]]:
    manifest = {
        "metadata": {"project_name": "t"},
        "sources": {
            SOURCE: source("customers", "id", "email", "tags", "details"),
            ORDERS: source("orders", "id", "customer_id"),
        },
        "nodes": dict(models),
    }
    lineage = trace_lineage(manifest, {"pii"}, "duckdb")
    return {each.address: each.models for each in lineage.undeclared}


def read_by(sql: str) -> list[str]:
    return sorted(undeclared({"model.t.stg": model("stg", sql)}))


PHONE = ["raw.customers.phone"]


@pytest.mark.parametrize(
    "sql",
    [
        f"select id, phone as contact_line from {SRC}",
        f"select id, c.PHONE as contact_line from {SRC} as c",
        f"select id, lower(phone) as phone from {SRC}",
        f"with source as (select * from {SRC}) select id, phone as line from source",
        f"with a as (select * exclude (email) from {SRC}), b as (select a.* from a) "
        "select id, b.phone as line from b",
        f"select id, line from (select id, phone as line from {SRC}) as inside",
        # The last step makes the name the first one reads.
        f"with source as (select * from {SRC}), "
        "renamed as (select id, phone from source), "
        "final as (select renamed.phone, id from renamed) select id, phone from final",
        f"select id, phone from (select id, lower(phone) as phone from {SRC}) as x",
        # A read that shows no value still tells one row from another.
        f"select id from {SRC} where phone is not null",
        f"select c.id from {SRC} as c join {OTHER} as o on c.phone = o.customer_id",
        f"select id from {OTHER} where customer_id in (select phone from {SRC})",
        f"select id, max(id) over (partition by phone) as n from {SRC}",
        f"select o.id, t.line from {OTHER} as o, "
        f"unnest((select list(phone) from {SRC})) as t(line)",
        # The lineage of these columns cannot be traced; the read still counts.
        f"select id, my_udf(phone) as line from {SRC}",
        # Other rows beside it, by name or by place.
        f"with u as (select * from {SRC} union all by name select 'x' as phone) "
        "select id, phone as line from u",
        f"select id, customer_id from {OTHER} union all select id, phone from {SRC}",
        # Beside a list turned into rows.
        f"select c.id, t.tag, phone from {SRC} as c, unnest(c.tags) as t(tag)",
    ],
)
def test_an_undeclared_source_column_is_named(sql: str) -> None:
    assert read_by(sql) == PHONE


def test_a_field_of_an_undeclared_value_names_the_value() -> None:
    assert read_by(f"select id, profile.phone as line from {SRC}") == [
        "raw.customers.profile"
    ]


def test_a_column_either_table_may_hold_is_named_on_both() -> None:
    sql = f"select c.id, phone from {SRC} as c join {OTHER} as o on c.id = o.id"

    assert read_by(sql) == ["raw.customers.phone", "raw.orders.phone"]


@pytest.mark.parametrize(
    "sql",
    [
        f"select id, email as contact from {SRC}",
        f"select ID, Email from {SRC}",
        f"with source as (select * from {SRC}) select id, email from source",
        f"with s as (select *, lower(email) as line from {SRC}) select id, line from s",
        f"select id, lower(email) as line from {SRC} order by line",
        f"select id, count(*) as n from {SRC} group by id having n > 1",
        f"select id, details.phone as line from {SRC}",
        f"select c.id, tag from {SRC} as c, unnest(c.tags) as t(tag)",
        f"select id from {SRC} as c where exists "
        f"(select 1 from {OTHER} as o where o.customer_id = email)",
        f"select id, list_transform(tags, x -> upper(x)) as tags from {SRC}",
        # dlt's own columns name a load, never a person.
        f"select id, _dlt_id, _dlt_load_id from {SRC}",
        # A * alone reads what the YAML declares; nothing else can be named.
        f"select * from {SRC}",
    ],
)
def test_a_declared_or_made_column_is_not_named(sql: str) -> None:
    assert read_by(sql) == []


def test_every_model_that_reads_it_is_listed_once() -> None:
    found = undeclared(
        {
            "model.t.b": model("b", f"select id, phone from {SRC}"),
            "model.t.a": model("a", f"select id, phone, phone as p from {SRC}"),
        }
    )

    assert found == {"raw.customers.phone": ["a", "b"]}


def test_a_later_run_of_an_incremental_model_counts() -> None:
    stg = model("stg", f"select id from {SRC}")
    stg["compiled_code_incremental"] = (
        'select id, phone from "db"."raw"."customers" '
        'where id > (select max(id) from "db"."main"."stg")'
    )

    assert undeclared({"model.t.stg": stg}) == {"raw.customers.phone": ["stg"]}


def test_a_model_that_branches_on_production_state_counts() -> None:
    sql = f"select id, phone from {SRC} where '{{{{ target.name }}}}' = 'x'"
    stg = model("stg", sql)
    stg["compiled_code"] = """select id, phone from "db"."raw"."customers"
        where 'dev' = 'x'"""

    assert undeclared({"model.t.stg": stg}) == {"raw.customers.phone": ["stg"]}


def test_a_model_column_no_yaml_declares_is_not_a_source_column() -> None:
    found = undeclared(
        {
            "model.t.stg": model("stg", f"select id, email from {SRC}"),
            "model.t.dim": model(
                "dim", "select id, email from {{ ref('stg') }}", "model.t.stg"
            ),
        }
    )

    assert found == {}


def test_a_query_that_cannot_be_analysed_leaves_no_column_traced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fails(*_: object) -> tuple[tuple[str, str], ...]:
        raise SqlglotError("no scope")

    monkeypatch.setattr(column_lineage, "undeclared_reads", fails)
    manifest = {
        "metadata": {"project_name": "t"},
        "sources": {SOURCE: source("customers", "id", "email")},
        "nodes": {"model.t.stg": model("stg", f"select id from {SRC}", SOURCE)},
    }
    lineage = trace_lineage(manifest, {"pii"}, "duckdb")

    own = [c for c in lineage.columns.values() if c.owner == "model.t.stg"]
    assert [c.name for c in own] == ["id"]
    assert "cannot be analysed" in str(own[0].untraced)
