"""The catalog sync runs the lineage check of `mb check` itself, so masking
does not depend on `mb check` having run
(docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1). A
project that skipped `mb check` and left a derived column untagged publishes
the column under `policy_tags_lineage_untagged`, which the API denies for
every caller. The flag never becomes a declared tag, and declaring the tag
clears it.
"""

from typing import Any

import pytest

from metrics_book.column_lineage import KeptTraces
from metrics_book.project.policy_tags import PolicyTag
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Node,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.policy_tags import (
    LINEAGE,
    LINEAGE_UNTAGGED,
    Flags,
    apply_policy_tags,
    lineage_flags,
)

PII = "pii"
POLICIES = {
    PII: PolicyTag(
        name=PII,
        description="Identifies one person.",
        applies_when="On the column where the value enters.",
        examples=("email",),
        mask="sha256",
        aggregates="count_only",
    )
}
SOURCE_ID = "source.p.shop.customers"
MODEL_ID = "model.p.customer_orders"
EMAIL = "dbt_column:customer_orders.customer_email"
ID = "dbt_column:customer_orders.customer_id"
WIDE = "dbt_column:customer_orders.contact"


def graph() -> Graph:
    built = Graph()
    table = raw_table_id("shop", "customers")
    built.add_node(Node(table, "raw_table", "raw", "customers"))
    for name in ("email", "id"):
        column = raw_column_id("shop", "customers", name)
        built.add_node(
            Node(column, "raw_column", "raw", name, attrs={"dlt_type": "text"})
        )
        built.add_edge(Edge(column, table, "column", "contains"))
    built.add_node(
        Node("dbt_model:customer_orders", "dbt_model", "mart", "customer_orders")
    )
    for id in (EMAIL, ID, WIDE):
        name = id.rsplit(".", 1)[1]
        built.add_node(
            Node(id, "dbt_column", "mart", name, attrs={"data_type": "VARCHAR"})
        )
        built.add_edge(Edge(id, "dbt_model:customer_orders", "column", "contains"))
    return built


def manifest(columns: dict[str, object] | None = None) -> dict[str, object]:
    return {
        "metadata": {"project_name": "p"},
        "sources": {
            SOURCE_ID: {
                "resource_type": "source",
                "source_name": "shop",
                "name": "customers",
                "schema": "shop",
                "identifier": "customers",
                "relation_name": '"db"."shop"."customers"',
                "columns": {
                    "email": {"name": "email", "meta": {"policy_tags": [PII]}},
                    "id": {"name": "id"},
                },
            }
        },
        "nodes": {
            MODEL_ID: {
                "resource_type": "model",
                "package_name": "p",
                "name": "customer_orders",
                "depends_on": {"nodes": [SOURCE_ID]},
                "relation_name": '"db"."marts"."customer_orders"',
                "compiled_code": (
                    "select email as customer_email, id as customer_id, "
                    "lower(email) as contact "
                    'from "db"."shop"."customers"'
                ),
                "columns": columns or {},
            }
        },
    }


# The warehouse reports every column; the YAML of a project that skipped
# mb check declares none of them.
CATALOG = {
    "nodes": {
        MODEL_ID: {
            "columns": {
                name: {"name": name}
                for name in ("customer_email", "customer_id", "contact")
            }
        }
    }
}


def synced(columns: dict[str, object] | None = None) -> Graph:
    built = graph()
    apply_policy_tags(
        built, manifest(columns), POLICIES, (), catalog=CATALOG, dialect="duckdb"
    )
    return built


def test_an_untagged_derived_column_is_published_with_the_flag() -> None:
    built = synced()
    for id, origin in ((EMAIL, "shop.customers.email"), (WIDE, "shop.customers.email")):
        attrs = built.nodes[id].attrs
        assert attrs[LINEAGE_UNTAGGED] == [PII]
        detail = attrs[LINEAGE][PII]
        assert detail["code"] == "policy_tags.lineage_untagged"
        assert detail["origin"] == origin
        assert detail["suggestion"].startswith(
            f"Declare {id.rsplit('.', 1)[1]} under customer_orders's columns"
        )
        assert f"mb tags apply {PII} {origin} --downstream" in detail["suggestion"]
        # The flag is never a declared tag.
        assert "policy_tags" not in attrs
    assert LINEAGE_UNTAGGED not in built.nodes[ID].attrs


def test_a_declared_column_without_the_tag_says_how_to_apply_it() -> None:
    built = synced({"customer_email": {"name": "customer_email"}})
    detail = built.nodes[EMAIL].attrs[LINEAGE][PII]
    assert detail["suggestion"].startswith(
        f"mb tags apply {PII} shop.customers.email --downstream"
    )


def test_declaring_the_tag_clears_the_flag() -> None:
    tagged = {"meta": {"policy_tags": [PII]}}
    built = synced(
        {
            "customer_email": {"name": "customer_email", **tagged},
            "contact": {"name": "contact", **tagged},
        }
    )
    for id in (EMAIL, WIDE):
        attrs = built.nodes[id].attrs
        assert attrs["policy_tags"] == [PII]
        assert LINEAGE_UNTAGGED not in attrs
        assert LINEAGE not in attrs


def test_a_model_whose_columns_cannot_be_named_flags_every_warehouse_column() -> None:
    built = graph()
    broken = manifest()
    model = broken["nodes"][MODEL_ID]  # type: ignore[index]
    model["compiled_code"] = 'select * from "db"."shop"."customers" where ((('
    apply_policy_tags(built, broken, POLICIES, (), catalog=CATALOG, dialect="duckdb")
    for id in (EMAIL, ID, WIDE):
        assert built.nodes[id].attrs[LINEAGE_UNTAGGED] == [PII]


def test_a_tagged_column_over_an_untagged_parent_flags_the_parent() -> None:
    # The model declares pii on customer_email, which passes the source's
    # untagged id through: an upstream preview would show what it masks.
    built = graph()
    built_manifest = manifest(
        {
            "customer_id": {"name": "customer_id", "meta": {"policy_tags": [PII]}},
            "customer_email": {
                "name": "customer_email",
                "meta": {"policy_tags": [PII]},
            },
            "contact": {"name": "contact", "meta": {"policy_tags": [PII]}},
        }
    )
    apply_policy_tags(
        built, built_manifest, POLICIES, (), catalog=CATALOG, dialect="duckdb"
    )
    raw_id = raw_column_id("shop", "customers", "id")
    detail = built.nodes[raw_id].attrs[LINEAGE][PII]
    assert detail["code"] == "policy_tags.upstream_untagged"
    assert detail["origin"] == "customer_orders.customer_id"
    assert built.nodes[raw_id].attrs[LINEAGE_UNTAGGED] == [PII]


def test_a_flag_lists_every_relation_its_suggestion_names() -> None:
    """The API shows a suggestion only to who may see each of them. A snapshot
    has no catalog node, and a source's dbt name may differ from its table's."""
    built = graph()
    read = manifest(
        {"contact": {"name": "contact", "meta": {"policy_tags": [PII]}}},
    )
    source = read["sources"][SOURCE_ID]  # type: ignore[index]
    source["name"] = "people"
    source["columns"] = {"email": {"name": "email"}, "id": {"name": "id"}}
    snapshot = "snapshot.p.payroll_snapshot"
    nodes: dict[str, Any] = read["nodes"]  # type: ignore[assignment]
    nodes[snapshot] = {
        "resource_type": "snapshot",
        "package_name": "p",
        "name": "payroll_snapshot",
        "depends_on": {"nodes": [SOURCE_ID]},
        "relation_name": '"db"."snapshots"."payroll_snapshot"',
        "compiled_code": 'select id from "db"."shop"."customers"',
        "columns": {},
    }
    nodes[MODEL_ID]["depends_on"] = {"nodes": [SOURCE_ID, snapshot]}
    nodes[MODEL_ID]["compiled_code"] = (
        'select my_udf(c.id) as contact from "db"."shop"."customers" c '
        'join "db"."snapshots"."payroll_snapshot" s on s.id = c.id'
    )
    flags = lineage_flags(built, read, None, POLICIES, "duckdb")
    detail = flags[raw_column_id("shop", "customers", "id")][PII]
    assert detail["code"] == "policy_tags.upstream_untagged"
    assert "in shop.people, payroll_snapshot, with" in detail["suggestion"]
    assert detail["relations"] == ["customer_orders", "shop.customers", snapshot]


def test_every_flag_lists_its_relations() -> None:
    # A flag without the list is one an older core wrote: its fix is withheld.
    for built in (
        synced(),
        synced({"customer_email": {"name": "customer_email"}}),
        synced(
            {"customer_id": {"name": "customer_id", "meta": {"policy_tags": [PII]}}}
        ),
    ):
        flagged = [n for n in built.nodes.values() if LINEAGE in n.attrs]
        assert flagged
        for node in flagged:
            assert node.attrs[LINEAGE][PII]["relations"][0] == "customer_orders"


def siblings(staged: str, fct: str = "email") -> Flags:
    """stg reads the untagged email; dim.email tags it and fct.email does not.
    The warehouse reports every column, and the flags are by graph id."""
    tagged: dict[str, Any] = {
        "email": {"name": "email", "meta": {"policy_tags": [PII]}}
    }
    models: dict[str, tuple[str, str, list[str], dict[str, Any]]] = {
        "stg": (staged, SOURCE_ID, ["id", "email", "ssn"], {}),
        "dim": (
            'select email from "db"."marts"."stg"',
            "model.p.stg",
            ["email"],
            tagged,
        ),
        "fct": (f'select {fct} from "db"."marts"."stg"', "model.p.stg", ["email"], {}),
    }
    built = graph()
    every = manifest()
    source = every["sources"][SOURCE_ID]  # type: ignore[index]
    source["columns"] = {
        "email": {"name": "email"},
        "id": {"name": "id"},
        "ssn": {"name": "ssn", "meta": {"policy_tags": [PII]}},
    }
    every["nodes"] = {
        f"model.p.{name}": {
            "resource_type": "model",
            "package_name": "p",
            "name": name,
            "depends_on": {"nodes": [parent]},
            "relation_name": f'"db"."marts"."{name}"',
            "compiled_code": sql,
            "columns": declared
            or {column: {"name": column} for column in columns if column != "ssn"},
        }
        for name, (sql, parent, columns, declared) in models.items()
    }
    catalog: dict[str, Any] = {"nodes": {}}
    for name, (_, _, columns, _) in models.items():
        catalog["nodes"][f"model.p.{name}"] = {
            "columns": {column: {"name": column} for column in columns}
        }
        built.add_node(Node(f"dbt_model:{name}", "dbt_model", "mart", name))
        for column in columns:
            id = f"dbt_column:{name}.{column}"
            built.add_node(Node(id, "dbt_column", "mart", column))
            built.add_edge(Edge(id, f"dbt_model:{name}", "column", "contains"))
    return lineage_flags(built, every, catalog, POLICIES, "duckdb")


def test_a_flag_is_marked_carried_only_where_every_reader_has_one_of_its_own() -> None:
    source = 'from "db"."shop"."customers"'
    # fct.email reads stg.email, as dim.email does, and nothing flags it: the
    # api must not limit the lock on stg.email to stg.
    for staged in (
        f"select id, email, ssn {source}",
        # The cast has no name, so every column of stg is flagged at once.
        f"select id, email, ssn::varchar {source}",
    ):
        flags = siblings(staged)
        assert "dbt_column:fct.email" not in flags
        assert "carried" not in flags["dbt_column:stg.email"][PII]
    # fct.email reads the tagged ssn through stg: both have their own flag.
    flags = siblings(f"select id, email, ssn {source}", "ssn as email")
    for id in ("dbt_column:stg.ssn", "dbt_column:fct.email"):
        assert flags[id][PII]["carried"] == "down"


def test_a_column_nothing_traces_is_not_marked_carried() -> None:
    built = graph()
    other = manifest({"customer_id": {"name": "customer_id"}})
    model = other["nodes"][MODEL_ID]  # type: ignore[index]
    model["compiled_code"] = (
        'select my_udf(id) as contact, id as customer_id from "db"."shop"."customers"'
    )
    other["sources"][SOURCE_ID]["columns"]["email"] = {"name": "email"}  # type: ignore[index]
    other["sources"][SOURCE_ID]["columns"]["note"] = {  # type: ignore[index]
        "name": "note"
    }
    model["columns"]["customer_email"] = {
        "name": "customer_email",
        "meta": {"policy_tags": [PII]},
    }
    flags = lineage_flags(built, other, CATALOG, POLICIES, "duckdb")
    assert "carried" not in flags[WIDE][PII]


def test_without_a_dialect_the_sync_publishes_no_flag() -> None:
    # Only the catalog job passes the warehouse dialect; it always does.
    built = graph()
    apply_policy_tags(built, manifest(), POLICIES, ())
    assert LINEAGE_UNTAGGED not in built.nodes[EMAIL].attrs


def test_a_kept_trace_flags_a_column_whose_source_has_since_been_tagged() -> None:
    """The step before publish keeps traces between runs, never tags or flags."""
    kept = KeptTraces()

    def flagged(found: dict[str, object]) -> dict[str, list[str]]:
        built = graph()
        apply_policy_tags(
            built, found, POLICIES, (), catalog=CATALOG, dialect="duckdb", kept=kept
        )
        return {
            id: built.nodes[id].attrs[LINEAGE_UNTAGGED]
            for id in (EMAIL, ID, WIDE)
            if LINEAGE_UNTAGGED in built.nodes[id].attrs
        }

    assert flagged(manifest()) == {EMAIL: [PII], WIDE: [PII]}

    retagged = manifest()
    columns = retagged["sources"][SOURCE_ID]["columns"]  # type: ignore[index]
    columns["id"] = {"name": "id", "meta": {"policy_tags": [PII]}}
    assert flagged(retagged) == {EMAIL: [PII], ID: [PII], WIDE: [PII]}
    assert (kept.traced, kept.reused) == (1, 1)


# Wave 4c: what the tracer does not understand is flagged at run time too.

SALARY = "salary"
TWO_TAGS = {
    **POLICIES,
    SALARY: PolicyTag(
        name=SALARY,
        description="A person's pay.",
        applies_when="On pay amounts.",
        examples=("base_salary",),
        mask="null",
        aggregates="deny",
    ),
}
CUSTOMERS = 'from "db"."shop"."customers"'


def synced_sql(
    sql: str,
    catalog_columns: tuple[str, ...] = ("customer_email", "customer_id", "contact"),
    columns: dict[str, object] | None = None,
) -> Graph:
    built = graph()
    for name in catalog_columns:
        id = f"dbt_column:customer_orders.{name}"
        if id not in built.nodes:
            built.add_node(Node(id, "dbt_column", "mart", name))
            built.add_edge(Edge(id, "dbt_model:customer_orders", "column", "contains"))
    found = manifest(columns)
    found["nodes"][MODEL_ID]["compiled_code"] = sql  # type: ignore[index]
    catalog = {
        "nodes": {
            MODEL_ID: {"columns": {name: {"name": name} for name in catalog_columns}}
        }
    }
    apply_policy_tags(built, found, TWO_TAGS, (), catalog=catalog, dialect="duckdb")
    return built


@pytest.mark.parametrize("item", ["#1", "max(#1)", "upper(#1)", "my_udf(id)"])
def test_an_item_the_tracer_does_not_understand_is_flagged(item: str) -> None:
    """Wave 4b general High 1: `#1` is the email, and DuckDB returns it."""
    declared = {
        name: {"name": name} for name in ("customer_email", "customer_id", "contact")
    }
    declared["customer_email"]["meta"] = {"policy_tags": [PII]}  # type: ignore[index]
    built = synced_sql(
        f"select email as customer_email, {item} as customer_id, "
        f"cast(id as text) as contact {CUSTOMERS}",
        columns=declared,
    )

    assert built.nodes[ID].attrs[LINEAGE_UNTAGGED] == [PII]
    assert LINEAGE_UNTAGGED not in built.nodes[WIDE].attrs


def test_a_column_the_warehouse_names_from_its_expression_is_flagged() -> None:
    """Wave 4b general Medium 3: sqlglot names email::varchar email, DuckDB
    CAST(email AS VARCHAR); the catalog reports DuckDB's name."""
    cast = "CAST(email AS VARCHAR)"
    built = synced_sql(
        f"select email::varchar, id as customer_id {CUSTOMERS}",
        catalog_columns=(cast, "customer_id"),
    )

    assert (
        PII in built.nodes[f"dbt_column:customer_orders.{cast}"].attrs[LINEAGE_UNTAGGED]
    )


def test_a_renamed_duplicate_the_warehouse_reports_is_flagged() -> None:
    built = synced_sql(
        f"select id as x, email as x {CUSTOMERS}", catalog_columns=("x", "x_1")
    )

    for name in ("x", "x_1"):
        node = built.nodes[f"dbt_column:customer_orders.{name}"]
        assert PII in node.attrs[LINEAGE_UNTAGGED]


def test_an_untraced_warehouse_only_column_takes_every_project_tag() -> None:
    """Wave 4b security Medium 2: salary sits above no parent of the model,
    yet a column no YAML declares and the tracer cannot see may carry it."""
    built = synced_sql(
        f"select email as customer_email, id as customer_id, "
        f"my_udf(id) as contact {CUSTOMERS}",
        columns={"customer_id": {"name": "customer_id"}},
    )

    assert built.nodes[WIDE].attrs[LINEAGE_UNTAGGED] == [PII, SALARY]
    # A traced column takes only what its lineage reaches.
    assert built.nodes[EMAIL].attrs[LINEAGE_UNTAGGED] == [PII]
    assert LINEAGE_UNTAGGED not in built.nodes[ID].attrs


def test_a_declassify_that_does_not_count_says_how_to_remove_it() -> None:
    """Wave 4b general L9: the runner gives mb check's suggestion, not one
    that offers the declassify that was refused."""
    built = synced_sql(
        f"select lower(email) as customer_email, id as customer_id {CUSTOMERS}",
        catalog_columns=("customer_email", "customer_id"),
        columns={
            "customer_email": {
                "name": "customer_email",
                "meta": {"declassify": {PII: "Lower case"}},
            }
        },
    )

    detail = built.nodes[EMAIL].attrs[LINEAGE][PII]
    assert detail["code"] == "policy_tags.declassify_unchanged"
    assert detail["suggestion"].startswith(
        f"Remove {PII} from meta.declassify on customer_orders.customer_email"
    )
