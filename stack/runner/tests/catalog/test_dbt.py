import json
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import psycopg
import pytest
import yaml
from catalog_support import built_artifacts, edges_of, load_packages
from jobs.jobs_support import Runs
from runner_support import GIT_SHA
from testkit.cache import CHECKOUT
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.catalog.dbt import (
    DbtTest,
    drop_unpublished_comments,
    generate_artifacts,
    keep_artifacts,
    read_artifacts,
    read_dbt,
    take_artifacts,
)
from metrics_book_runner.catalog.graph import Edge, Graph, Node
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.catalog.store import replace_graph
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import policy_tag_lineage, publish, transform
from metrics_book_runner.jobs.catalog import hash_inputs
from metrics_book_runner.warehouses import Warehouse

PROJECT = "proj"


@pytest.mark.parametrize(
    "folders,layer",
    [
        (["staging", "marts"], "staging"),
        (["intermediate", "marts"], "intermediate"),
        (["orders_base", "marts"], "mart"),
        (["templates", "ecommerce", "orders_base", "marts"], "mart"),
        (["other"], "intermediate"),
    ],
)
def test_first_layer(folders: list[str], layer: str) -> None:
    from metrics_book_runner.catalog.dbt import _layer

    assert _layer(["proj", *folders, "model"]) == layer


SHOP_ORDERS = '"w"."raw_shop"."orders"'
STG_ORDERS = '"w"."stg"."stg_orders"'
FCT_ORDERS = '"w"."marts"."fct_orders"'


def model(
    name: str,
    folder: str,
    sql: str,
    columns: Mapping[str, str],
    *,
    upstream: Sequence[str] = (),
    relation: str | None = None,
    package: str = PROJECT,
    fqn: Sequence[str] | None = None,
    materialized: str = "table",
    meta: Mapping[str, object] | None = None,
    column_meta: Mapping[str, Mapping[str, object]] | None = None,
) -> dict[str, Any]:
    """A manifest model node, with only the fields the reader uses."""
    return {
        "resource_type": "model",
        "package_name": package,
        "name": name,
        "unique_id": f"model.{package}.{name}",
        "fqn": list(fqn or [package, folder, name]),
        "original_file_path": f"models/{folder}/{name}.sql",
        "description": f"The {name} model.",
        "meta": dict(meta or {}),
        "config": {"materialized": materialized},
        "relation_name": relation,
        "compiled_code": sql,
        "depends_on": {"nodes": list(upstream)},
        "columns": {
            column: {
                "name": column,
                "data_type": None,
                "description": f"The {column} column.",
                "meta": dict((column_meta or {}).get(column, {})),
            }
            for column in columns
        },
    }


def manifest_of(*nodes: dict[str, Any]) -> dict[str, Any]:
    return {
        "metadata": {"project_name": PROJECT},
        "nodes": {node["unique_id"]: node for node in nodes},
        "sources": {
            "source.proj.shop.orders": {
                "source_name": "shop",
                "name": "orders",
                "schema": "raw_shop",
                "identifier": "orders",
                "relation_name": SHOP_ORDERS,
            },
            "source.proj.shop.refunds": {
                "schema": "raw_shop",
                "identifier": "refunds",
                "relation_name": '"w"."raw_shop"."refunds"',
            },
        },
    }


def catalog_of(**relations: Mapping[str, str]) -> dict[str, Any]:
    """A catalog.json with each model (by name) holding these columns, in order."""
    return {
        "nodes": {
            f"model.{PROJECT}.{name}": {
                "columns": {
                    column: {"name": column, "type": kind, "index": index}
                    for index, (column, kind) in enumerate(columns.items(), start=1)
                }
            }
            for name, columns in relations.items()
        },
        "sources": {},
    }


def raw_graph() -> Graph:
    """What read_sources gives for raw_shop.orders; refunds has not loaded."""
    graph = Graph()
    graph.add_node(Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders"))
    for column, kind in {"order_id": "text", "total": "double"}.items():
        node = f"raw_column:raw_shop.orders.{column}"
        graph.add_node(
            Node(node, "raw_column", "raw", column, attrs={"dlt_type": kind})
        )
        graph.add_edge(Edge(node, "raw_table:raw_shop.orders", "column", "contains"))
    return graph


STG_SQL = (
    f"select order_id, order_id as id, total * 2 as double_total from {SHOP_ORDERS}"
)
STG_COLUMNS = {"order_id": "text", "id": "text", "double_total": "double"}


def shop_models() -> tuple[dict[str, Any], dict[str, Any]]:
    staging = model(
        "stg_orders",
        "staging",
        STG_SQL,
        STG_COLUMNS,
        upstream=[
            "macro.proj.helper",
            "source.proj.shop.orders",
            "source.proj.shop.refunds",
        ],
        relation=STG_ORDERS,
    )
    mart = model(
        "fct_orders",
        "marts",
        f"select * from {STG_ORDERS}",
        STG_COLUMNS,
        upstream=["model.proj.stg_orders"],
        relation=FCT_ORDERS,
    )
    return staging, mart


def read_shop() -> Any:
    staging, mart = shop_models()
    return read_dbt(
        manifest_of(staging, mart),
        catalog_of(stg_orders=STG_COLUMNS, fct_orders=STG_COLUMNS),
        raw_graph(),
        "duckdb",
    )


def test_a_model_takes_its_layer_from_its_folder() -> None:
    nodes = [
        model(
            "stg_a",
            "staging",
            "select 1 as a",
            {"a": "integer"},
            relation='"w"."s"."stg_a"',
        ),
        model(
            "int_a",
            "orders_base",
            "select 1 as a",
            {"a": "integer"},
            relation='"w"."s"."int_a"',
        ),
        model(
            "fct_a",
            "marts",
            "select 1 as a",
            {"a": "integer"},
            relation='"w"."s"."fct_a"',
        ),
    ]
    catalog = catalog_of(
        stg_a={"a": "integer"}, int_a={"a": "integer"}, fct_a={"a": "integer"}
    )

    graph = read_dbt(manifest_of(*nodes), catalog, Graph(), "duckdb").graph

    assert {
        id: node.layer for id, node in graph.nodes.items() if node.kind == "dbt_model"
    } == {
        "dbt_model:stg_a": "staging",
        "dbt_model:int_a": "intermediate",
        "dbt_model:fct_a": "mart",
    }


def test_a_model_keeps_its_materialization_unique_id_file_and_description() -> None:
    node = read_shop().graph.nodes["dbt_model:stg_orders"]

    assert node.kind == "dbt_model"
    assert node.name == "stg_orders"
    assert node.description == "The stg_orders model."
    assert node.attrs == {
        "materialization": "table",
        "unique_id": "model.proj.stg_orders",
        "path": "models/staging/stg_orders.sql",
        "manifest": {
            "access": None,
            "contract_enforced": False,
            "version": None,
            "deprecation_date": None,
            "grain": None,
            "primary_key": None,
        },
        "labels": [],
        "freshness_inputs_incomplete": True,
    }


def test_a_model_records_what_the_manifest_says_about_its_contract() -> None:
    declared = model("fct_a", "marts", "select 1 as a", {"a": "integer"})
    declared.update(
        access="public",
        contract={"enforced": True},
        version=2,
        deprecation_date="2027-01-31",
        description="One row per order line. Cancelled lines are kept.",
    )
    graph = read_dbt(
        manifest_of(declared), catalog_of(fct_a={"a": "integer"}), Graph(), "duckdb"
    ).graph

    assert graph.nodes["dbt_model:fct_a"].attrs["manifest"] == {
        "access": "public",
        "contract_enforced": True,
        "version": "2",
        "deprecation_date": "2027-01-31",
        "grain": "One row per order line.",
        "primary_key": None,
    }


def test_a_grain_the_description_does_not_state_comes_from_meta() -> None:
    plain = model(
        "fct_a", "marts", "select 1 as a", {"a": "integer"}, meta={"grain": "order"}
    )
    graph = read_dbt(
        manifest_of(plain), catalog_of(fct_a={"a": "integer"}), Graph(), "duckdb"
    ).graph

    assert graph.nodes["dbt_model:fct_a"].attrs["manifest"]["grain"] == "order"


def test_a_grain_holds_whole_links_only() -> None:
    link = "[gain, net) excl. VAT](/catalog/metrics/finance/margin)"
    near = "One row per " + "order " * 35
    whole = model("fct_a", "marts", "select 1 as a", {"a": "integer"})
    whole["description"] = f"One row per {link}. More."
    capped = model("fct_b", "marts", "select 1 as a", {"a": "integer"})
    capped["description"] = f"{near}{link}."
    graph = read_dbt(
        manifest_of(whole, capped),
        catalog_of(fct_a={"a": "integer"}, fct_b={"a": "integer"}),
        Graph(),
        "duckdb",
    ).graph

    first, second = (graph.nodes[f"dbt_model:fct_{at}"] for at in "ab")
    assert first.attrs["manifest"]["grain"] == f"One row per {link}."
    assert second.attrs["manifest"]["grain"] == near.rstrip()


def test_a_grain_without_a_full_stop_stops_at_the_line_and_the_cap() -> None:
    unpunctuated = model("fct_a", "marts", "select 1 as a", {"a": "integer"})
    unpunctuated["description"] = (
        "One row per order line\nThe next paragraph names fct_b."
    )
    long_line = model("fct_b", "marts", "select 1 as a", {"a": "integer"})
    long_line["description"] = "One row per " + "order " * 100
    graph = read_dbt(
        manifest_of(unpunctuated, long_line),
        catalog_of(fct_a={"a": "integer"}, fct_b={"a": "integer"}),
        Graph(),
        "duckdb",
    ).graph

    assert (
        graph.nodes["dbt_model:fct_a"].attrs["manifest"]["grain"]
        == "One row per order line"
    )
    capped = graph.nodes["dbt_model:fct_b"].attrs["manifest"]["grain"]
    assert isinstance(capped, str)
    assert len(capped) <= 240


def test_a_column_keeps_its_type_in_the_order_of_the_catalog() -> None:
    graph = read_shop().graph

    columns = [
        (node.name, node.attrs["data_type"], node.description)
        for id, node in graph.nodes.items()
        if id.startswith("dbt_column:stg_orders.")
    ]
    assert columns == [
        ("order_id", "text", "The order_id column."),
        ("id", "text", "The id column."),
        ("double_total", "double", "The double_total column."),
    ]
    assert (
        "dbt_column:stg_orders.id",
        "dbt_model:stg_orders",
        "contains",
    ) in edges_of(graph)


def test_a_model_depends_on_the_models_and_the_raw_tables_it_reads() -> None:
    graph = read_shop().graph

    depends = {
        (edge.child_id, edge.parent_id, edge.level)
        for edge in graph.edges
        if edge.edge_type == "depends_on"
    }
    # The macro is not a node, and refunds has no raw table: nothing loaded it.
    assert depends == {
        ("dbt_model:stg_orders", "raw_table:raw_shop.orders", "table"),
        ("dbt_model:fct_orders", "dbt_model:stg_orders", "table"),
    }


def test_column_edges_run_to_raw_columns_and_to_model_columns_with_their_type() -> None:
    graph = read_shop().graph

    columns = {
        (edge.child_id, edge.parent_id, edge.edge_type)
        for edge in graph.edges
        if edge.level == "column" and edge.edge_type != "contains"
    }
    assert columns == {
        (
            "dbt_column:stg_orders.order_id",
            "raw_column:raw_shop.orders.order_id",
            "pass_through",
        ),
        ("dbt_column:stg_orders.id", "raw_column:raw_shop.orders.order_id", "rename"),
        (
            "dbt_column:stg_orders.double_total",
            "raw_column:raw_shop.orders.total",
            "transformation",
        ),
        (
            "dbt_column:fct_orders.order_id",
            "dbt_column:stg_orders.order_id",
            "pass_through",
        ),
        ("dbt_column:fct_orders.id", "dbt_column:stg_orders.id", "pass_through"),
        (
            "dbt_column:fct_orders.double_total",
            "dbt_column:stg_orders.double_total",
            "pass_through",
        ),
    }
    assert read_shop().unresolved == []


def test_the_graph_it_gets_is_left_as_it_was() -> None:
    raw = raw_graph()
    nodes, edges = dict(raw.nodes), list(raw.edges)
    staging, mart = shop_models()

    graph = read_dbt(
        manifest_of(staging, mart),
        catalog_of(stg_orders=STG_COLUMNS, fct_orders=STG_COLUMNS),
        raw,
        "duckdb",
    ).graph

    assert raw.nodes == nodes
    assert raw.edges == edges
    assert set(raw.nodes) < set(graph.nodes)
    assert set(edges) <= set(graph.edges)


def test_a_column_sqlglot_cannot_trace_is_counted_and_has_no_edge() -> None:
    # unknown_table is in no schema, so its star cannot be expanded.
    sql = f"select order_id, total from {SHOP_ORDERS}"
    broken = model(
        "stg_broken",
        "staging",
        'select * from "w"."elsewhere"."unknown_table"',
        {"order_id": "text"},
        relation='"w"."stg"."stg_broken"',
    )
    fine = model(
        "stg_fine",
        "staging",
        sql,
        {"order_id": "text", "total": "double"},
        relation='"w"."stg"."stg_fine"',
    )

    read = read_dbt(
        manifest_of(broken, fine),
        catalog_of(
            stg_broken={"order_id": "text"},
            stg_fine={"order_id": "text", "total": "double"},
        ),
        raw_graph(),
        "duckdb",
    )

    assert [(u.model, u.column) for u in read.unresolved] == [
        ("stg_broken", "order_id")
    ]
    assert read.unresolved_counts == {"stg_broken": 1}
    children = {
        edge.child_id for edge in read.graph.edges if edge.edge_type != "contains"
    }
    assert "dbt_column:stg_broken.order_id" not in children
    assert "dbt_column:stg_fine.order_id" in children


def test_missing_manifest_input_marks_incomplete_freshness() -> None:
    graph = read_shop().graph
    staging = graph.nodes["dbt_model:stg_orders"]
    mart = graph.nodes["dbt_model:fct_orders"]
    assert staging.attrs["freshness_inputs_incomplete"] is True
    assert "freshness_inputs_incomplete" not in mart.attrs
    assert any(
        edge.child_id == staging.id and edge.parent_id == "raw_table:raw_shop.orders"
        for edge in graph.edges
    )


@pytest.mark.parametrize(
    "upstream,incomplete",
    [
        (["seed.proj.countries"], False),
        (["seed.proj.countries", "source.proj.shop.orders"], False),
        (["seed.proj.countries", "snapshot.proj.orders_history"], True),
        # It may still read a table by name, which dbt cannot tell.
        ([], True),
    ],
)
def test_a_seed_is_a_known_input_and_leaves_freshness_complete(
    upstream: list[str], incomplete: bool
) -> None:
    reads = model(
        "stg_mapped", "staging", "select 1 as a", {"a": "integer"}, upstream=upstream
    )
    seed = {
        "unique_id": "seed.proj.countries",
        "resource_type": "seed",
        "package_name": PROJECT,
        "name": "countries",
    }

    graph = read_dbt(
        manifest_of(reads, seed),
        catalog_of(stg_mapped={"a": "integer"}),
        raw_graph(),
        "duckdb",
    ).graph

    attrs = graph.nodes["dbt_model:stg_mapped"].attrs
    assert ("freshness_inputs_incomplete" in attrs) is incomplete
    parents = {
        edge.parent_id
        for edge in graph.edges
        if edge.child_id == "dbt_model:stg_mapped"
    }
    assert parents == (
        {"raw_table:raw_shop.orders"}
        if "source.proj.shop.orders" in upstream
        else set()
    )


def test_a_column_that_reads_a_table_the_catalog_lacks_has_no_edge_at_all() -> None:
    # One half of the union is a raw column, the other a seed, which is no
    # node: the raw column alone would pass for the whole of where it comes from.
    union = (
        f"select order_id as value from {SHOP_ORDERS} "
        'union all select code as value from "w"."seeds"."countries"'
    )
    mixed = model(
        "stg_mixed",
        "staging",
        union,
        {"value": "text"},
        relation='"w"."stg"."stg_mixed"',
    )

    read = read_dbt(
        manifest_of(mixed),
        catalog_of(stg_mixed={"value": "text"}),
        raw_graph(),
        "duckdb",
    )

    assert [(u.model, u.column) for u in read.unresolved] == [("stg_mixed", "value")]
    assert "w.seeds.countries" in read.unresolved[0].reason
    assert not [
        edge
        for edge in read.graph.edges
        if edge.child_id == "dbt_column:stg_mixed.value"
        and edge.edge_type != "contains"
    ]


def test_pii_meta_marks_a_model_and_a_column() -> None:
    staging = model(
        "stg_people",
        "staging",
        f"select order_id as email from {SHOP_ORDERS}",
        {"email": "text", "plain": "text"},
        relation='"w"."stg"."stg_people"',
        meta={"pii": True},
        column_meta={"email": {"pii": True}, "plain": {"pii": False}},
    )

    nodes = read_dbt(
        manifest_of(staging),
        catalog_of(stg_people={"email": "text", "plain": "text"}),
        raw_graph(),
        "duckdb",
    ).graph.nodes

    assert nodes["dbt_model:stg_people"].attrs["pii"] is True
    assert nodes["dbt_column:stg_people.email"].attrs["pii"] is True
    assert "pii" not in nodes["dbt_column:stg_people.plain"].attrs


# The raw columns the api's model-tests fixture seeds (seedRawTargetTests),
# with the source meta that gives each its attrs. This test pins that shape.
RAW_TARGETS = json.loads(
    (CHECKOUT / "stack/testkit/fixtures/raw_target_columns/people.json").read_text()
)


def raw_target_artifacts() -> tuple[dict[str, Any], Graph]:
    """A manifest whose source crm.people declares meta on its columns, some
    in other capitals than dlt loaded them, and the raw graph dlt gives."""
    graph = Graph()
    table = "raw_table:raw_crm.people"
    graph.add_node(Node(table, "raw_table", "raw", "people"))
    for column in RAW_TARGETS["columns"]:
        node = f"raw_column:raw_crm.people.{column['raw']}"
        graph.add_node(
            Node(node, "raw_column", "raw", column["raw"], attrs={"dlt_type": "text"})
        )
        graph.add_edge(Edge(node, table, "column", "contains"))
    manifest = manifest_of()
    manifest["sources"]["source.proj.crm.people"] = {
        **RAW_TARGETS["source"],
        "schema": "raw_crm",
        "identifier": "people",
        "relation_name": '"w"."raw_crm"."people"',
        "columns": {
            column["declared"]: {
                "name": column["declared"],
                "meta": column["meta"],
                "config": {"meta": column["config_meta"]},
            }
            for column in RAW_TARGETS["columns"]
        },
    }
    return manifest, graph


def test_source_column_meta_marks_its_raw_column_as_the_catalog_stores_it(
    database: Database,
) -> None:
    """A source column's pii, hidden or sensitivity meta reaches the raw
    column dlt loaded, matched without case, so the api reads it there."""
    manifest, raw = raw_target_artifacts()
    graph = read_dbt(manifest, catalog_of(), raw, "duckdb").graph
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute(
            "truncate catalog_demo_profile_binding,catalog_model_preview,"
            "catalog_model_sql,catalog_dbt_test_sql,"
            "catalog_node,catalog_edge,catalog_sync,catalog_dbt_test,"
            "catalog_model_test_scope"
        )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="catalog", trigger="manual", git_sha=GIT_SHA
        )
        replace_graph(
            connection,
            graph,
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash="b" * 64,
            embeddings={},
            redact=str,
            unresolved_columns={},
            warnings={},
        )
        stored: dict[str, Any] = dict(
            connection.execute(
                "select name, attrs from catalog_node where kind = 'raw_column'"
            ).fetchall()
        )

    assert stored == {
        column["raw"]: column["attrs"] for column in RAW_TARGETS["columns"]
    }


def test_a_private_source_marks_every_raw_column_it_holds() -> None:
    manifest, raw = raw_target_artifacts()
    manifest["sources"]["source.proj.crm.people"]["meta"] = {"pii": True}
    nodes = read_dbt(manifest, catalog_of(), raw, "duckdb").graph.nodes
    for column in RAW_TARGETS["columns"]:
        attrs = nodes[f"raw_column:raw_crm.people.{column['raw']}"].attrs
        assert attrs["pii"] is True, column["raw"]


def test_a_hidden_source_hides_every_raw_column_it_holds() -> None:
    """A source's hidden meta hides its raw columns, as a column's own does."""
    manifest, raw = raw_target_artifacts()
    manifest["sources"]["source.proj.crm.people"]["config"] = {"meta": {"hidden": True}}
    nodes = read_dbt(manifest, catalog_of(), raw, "duckdb").graph.nodes
    for column in RAW_TARGETS["columns"]:
        attrs = nodes[f"raw_column:raw_crm.people.{column['raw']}"].attrs
        assert attrs["pii"] is True, column["raw"]
        assert attrs["hidden"] is True, column["raw"]


def dbt_test_node(
    name: str,
    attached: str | None,
    *,
    column: str | None = None,
    metadata: Mapping[str, object] | None = None,
    upstream: Sequence[str] = (),
    severity: str = "ERROR",
    package: str = PROJECT,
) -> dict[str, Any]:
    """A manifest test node, with only the fields the reader uses. A generic
    test has metadata; a singular test has none and reads its upstream."""
    node: dict[str, Any] = {
        "resource_type": "test",
        "package_name": package,
        "name": name,
        "unique_id": f"test.{package}.{name}",
        "config": {"severity": severity},
        "attached_node": attached,
        "column_name": column,
        "depends_on": {"nodes": list(upstream or ([attached] if attached else []))},
    }
    if metadata is not None:
        node["test_metadata"] = dict(metadata)
    return node


def shop_tests() -> list[dict[str, Any]]:
    """Tests on shop_models(): five attached to one model each, and three left
    out, on a source, on both models and on another package's model."""
    stg, fct = "model.proj.stg_orders", "model.proj.fct_orders"
    where = "{{ get_where_subquery(ref('fct_orders')) }}"
    return [
        dbt_test_node(
            "not_null_stg_orders_order_id.1",
            stg,
            column="order_id",
            metadata={
                "name": "not_null",
                "namespace": None,
                "kwargs": {
                    "column_name": "order_id",
                    "model": "{{ get_where_subquery(ref('stg_orders')) }}",
                },
            },
        ),
        dbt_test_node(
            "accepted_values_fct_orders_id.2",
            fct,
            column="id",
            severity="WARN",
            metadata={
                "name": "accepted_values",
                "namespace": "dbt",
                "kwargs": {"column_name": "id", "values": ["a", "b"], "model": where},
            },
        ),
        dbt_test_node(
            "relationships_fct_orders_order_id.3",
            fct,
            column="order_id",
            upstream=[stg, fct],
            metadata={
                "name": "relationships",
                "namespace": None,
                "kwargs": {
                    "column_name": "order_id",
                    "to": "ref('stg_orders')",
                    "field": "order_id",
                    "model": where,
                },
            },
        ),
        dbt_test_node(
            "dbt_utils_expression_is_true_fct_orders.4",
            fct,
            metadata={
                "name": "expression_is_true",
                "namespace": "dbt_utils",
                "kwargs": {"expression": "double_total >= 0", "model": where},
            },
        ),
        dbt_test_node("assert_fct_orders_positive", None, upstream=[fct]),
        dbt_test_node(
            "source_not_null_shop_orders_order_id.5",
            None,
            column="order_id",
            upstream=["source.proj.shop.orders"],
            metadata={
                "name": "not_null",
                "namespace": None,
                "kwargs": {"column_name": "order_id"},
            },
        ),
        dbt_test_node("assert_fct_orders_in_stg_orders", None, upstream=[fct, stg]),
        dbt_test_node(
            "not_null_other_id.6",
            "model.other.stg_other",
            column="id",
            package="other",
            metadata={"name": "not_null", "namespace": None, "kwargs": {}},
        ),
    ]


def key_test(name: str, column: str | None, **kwargs: object) -> dict[str, Any]:
    """A generic test on fct_a; dbt_utils's combination test names its package."""
    namespace = "dbt_utils" if name == "unique_combination_of_columns" else None
    arguments = {**kwargs, **({"column_name": column} if column else {})}
    return dbt_test_node(
        f"{name}_fct_a_{column or 'combination'}.{len(arguments)}",
        "model.proj.fct_a",
        column=column,
        metadata={"name": name, "namespace": namespace, "kwargs": arguments},
    )


def primary_key_of(*tests: dict[str, Any], **declared: object) -> object:
    fct = model("fct_a", "marts", "select 1 as a", {"a": "integer", "b": "integer"})
    fct.update(declared)
    graph = read_dbt(
        manifest_of(fct, *tests),
        catalog_of(fct_a={"a": "integer", "b": "integer"}),
        Graph(),
        "duckdb",
    ).graph
    manifest = graph.nodes["dbt_model:fct_a"].attrs["manifest"]
    assert isinstance(manifest, dict)
    return manifest["primary_key"]


def test_a_primary_key_constraint_names_the_model_key() -> None:
    model_level = {"constraints": [{"type": "primary_key", "columns": ["b", "a"]}]}
    assert primary_key_of(key_test("unique", "a"), **model_level) == ["b", "a"]
    fct = model("fct_a", "marts", "select 1 as a", {"a": "integer", "b": "integer"})
    fct["columns"]["b"]["constraints"] = [{"type": "primary_key"}]
    assert primary_key_of(columns=fct["columns"]) == ["b"]


def test_one_unique_and_not_null_column_is_the_key() -> None:
    assert primary_key_of(key_test("unique", "a"), key_test("not_null", "a")) == ["a"]
    # unique alone, or two candidate columns, names no single key.
    assert primary_key_of(key_test("unique", "a"), key_test("not_null", "b")) is None
    both = [
        key_test(name, column) for name in ("unique", "not_null") for column in "ab"
    ]
    assert primary_key_of(*both) is None


def test_a_unique_combination_test_is_the_key_last() -> None:
    combination = key_test(
        "unique_combination_of_columns", None, combination_of_columns=["a", "b"]
    )
    assert primary_key_of(combination) == ["a", "b"]
    assert primary_key_of(
        combination, key_test("unique", "b"), key_test("not_null", "b")
    ) == ["b"]
    assert primary_key_of() is None


def read_shop_tests(tests: list[dict[str, Any]]) -> list[DbtTest]:
    staging, mart = shop_models()
    return read_dbt(
        manifest_of(staging, mart, *tests),
        catalog_of(stg_orders=STG_COLUMNS, fct_orders=STG_COLUMNS),
        raw_graph(),
        "duckdb",
    ).tests


def test_tests_attached_to_one_model_are_read_with_their_definition() -> None:
    assert read_shop_tests(shop_tests()) == [
        DbtTest(
            id="test.proj.accepted_values_fct_orders_id.2",
            model_id="dbt_model:fct_orders",
            column_name="id",
            test_name="accepted_values",
            namespace=None,
            kind="generic",
            severity="warn",
            arguments={"values": ["a", "b"]},
            column_argument="id",
        ),
        DbtTest(
            id="test.proj.assert_fct_orders_positive",
            model_id="dbt_model:fct_orders",
            column_name=None,
            test_name="assert_fct_orders_positive",
            namespace=None,
            kind="singular",
            severity="error",
            arguments={},
        ),
        DbtTest(
            id="test.proj.dbt_utils_expression_is_true_fct_orders.4",
            model_id="dbt_model:fct_orders",
            column_name=None,
            test_name="expression_is_true",
            namespace="dbt_utils",
            kind="generic",
            severity="error",
            arguments={"expression": "double_total >= 0"},
        ),
        DbtTest(
            id="test.proj.not_null_stg_orders_order_id.1",
            model_id="dbt_model:stg_orders",
            column_name="order_id",
            test_name="not_null",
            namespace=None,
            kind="generic",
            severity="error",
            arguments={},
            column_argument="order_id",
        ),
        DbtTest(
            id="test.proj.relationships_fct_orders_order_id.3",
            model_id="dbt_model:fct_orders",
            column_name="order_id",
            test_name="relationships",
            namespace=None,
            kind="generic",
            severity="error",
            arguments={"to": "stg_orders", "field": "order_id"},
            column_argument="order_id",
            target_model="stg_orders",
            target_column="order_id",
        ),
    ]


@pytest.mark.parametrize(
    ("to", "field", "upstream", "target"),
    [
        ("ref('stg_orders')", "order_id", ["stg"], ("stg_orders", "order_id")),
        ('{{ ref("proj", "stg_orders") }}', "id", ["stg"], ("stg_orders", "id")),
        # The catalog's spelling of the column.
        ("ref('stg_orders')", "ORDER_ID", ["stg"], ("stg_orders", "order_id")),
        # A literal names whatever table has that name, not a model.
        ("stg_orders", "order_id", ["stg"], None),
        # Another package's model of the same name as a local one.
        ("ref('other', 'stg_orders')", "order_id", ["other"], None),
        ("ref('other', 'fct_orders')", "order_id", ["other_fct"], None),
        # A ref the manifest did not resolve into depends_on.
        ("ref('stg_orders')", "order_id", [], None),
        ("ref('stg_orders')", "nope", ["stg"], None),
        ("source('shop', 'orders')", "order_id", ["source"], None),
    ],
)
def test_a_relationship_target_is_only_what_the_manifest_resolved(
    to: str, field: str, upstream: list[str], target: tuple[str, str] | None
) -> None:
    """The target link names the project model a ref() reached through
    depends_on and its catalog column; arguments drop a ref's package, so
    `to` alone can point at a visible local model of the same name."""
    dependencies = {
        "stg": "model.proj.stg_orders",
        "other": "model.other.stg_orders",
        "other_fct": "model.other.fct_orders",
        "source": "source.proj.shop.orders",
    }
    staging, mart = shop_models()
    foreign = [
        staging | {"package_name": "other", "unique_id": "model.other.stg_orders"},
        mart | {"package_name": "other", "unique_id": "model.other.fct_orders"},
    ]
    test = dbt_test_node(
        "relationships_fct_orders_order_id.9",
        "model.proj.fct_orders",
        column="order_id",
        upstream=["model.proj.fct_orders", *(dependencies[key] for key in upstream)],
        metadata={
            "name": "relationships",
            "namespace": None,
            "kwargs": {"column_name": "order_id", "to": to, "field": field},
        },
    )
    [read] = read_dbt(
        manifest_of(staging, mart, *foreign, test),
        catalog_of(stg_orders=STG_COLUMNS, fct_orders=STG_COLUMNS),
        raw_graph(),
        "duckdb",
    ).tests
    found = (
        None if read.target_model is None else (read.target_model, read.target_column)
    )
    assert found == target


def described(test: dict[str, Any], **fields: object) -> str | None:
    [read] = read_shop_tests([test | fields])
    return read.description


def test_a_test_description_is_its_yml_text_or_its_leading_comment() -> None:
    """The yml description wins; a singular test without one is described by
    the Jinja comment its SQL opens with, dedented. A generic test's SQL is
    never read for one."""
    singular = dbt_test_node(
        "assert_fct_orders_positive", None, upstream=["model.proj.fct_orders"]
    )
    generic = dbt_test_node(
        "not_null_fct_orders_id.1",
        "model.proj.fct_orders",
        column="id",
        metadata={"name": "not_null", "namespace": None, "kwargs": {}},
    )
    comment = (
        "\n{#\n    Every order total is positive.\n"
        "      Refunds are their own model.\n#}\nselect 1"
    )
    assert (
        described(singular, description=" Totals are positive.\n", raw_code=comment)
        == "Totals are positive."
    )
    assert (
        described(singular, description=" ", raw_code=comment)
        == "Every order total is positive.\n  Refunds are their own model."
    )
    trimmed = "{#- Orders have a customer. -#}\nselect 1"
    assert described(singular, raw_code=trimmed) == "Orders have a customer."
    assert described(singular, raw_code="select 1 {# not leading #}") is None
    assert described(singular, raw_code="{#  \n #}\nselect 1") is None
    assert described(singular, raw_code="select 1") is None
    assert described(singular) is None
    assert described(generic, description="", raw_code=trimmed) is None
    assert described(generic, description="Ids are set.") == "Ids are set."
    # Postgres text holds no NUL and no lone surrogate.
    assert described(singular, description="a\x00b") == "ab"
    assert described(singular, description="a\ud800b") == "ab"
    # The reader keeps the whole text; the store redacts, then cuts it.
    assert described(singular, description="x" * 2500) == "x" * 2500


def test_a_leading_comment_is_kept_only_where_sql_is_published() -> None:
    """The comment is the test's SQL, so with SQL publication off the
    comment-derived description is gone, as the SQL is; a yml description
    stays, and with publication on nothing changes."""
    singular = dbt_test_node(
        "assert_fct_orders_positive", None, upstream=["model.proj.fct_orders"]
    )
    comment = "{# Totals never go below the secret floor of 7. #}\nselect 1"
    found = read_shop_tests(
        [
            singular | {"raw_code": comment},
            dbt_test_node(
                "assert_fct_orders_yml", None, upstream=["model.proj.fct_orders"]
            )
            | {"description": "Totals are positive.", "raw_code": comment},
            dbt_test_node(
                "assert_fct_orders_plain", None, upstream=["model.proj.fct_orders"]
            ),
        ]
    )
    by_name = {t.id.rsplit(".", 1)[-1]: t for t in found}
    from_comment = by_name["assert_fct_orders_positive"]
    from_yml = by_name["assert_fct_orders_yml"]
    plain = by_name["assert_fct_orders_plain"]
    assert [t.description_from_comment for t in (from_comment, from_yml, plain)] == [
        True,
        False,
        False,
    ]
    tests = [from_comment, from_yml, plain]
    assert drop_unpublished_comments(tests, publishes_sql=True) == tests
    dropped = drop_unpublished_comments(tests, publishes_sql=False)
    assert [t.description for t in dropped] == [None, "Totals are positive.", None]
    assert not any("secret floor" in str(t) for t in dropped)


def test_only_a_relationships_test_has_a_target() -> None:
    test = dbt_test_node(
        "mine_fct_orders_order_id.10",
        "model.proj.fct_orders",
        column="order_id",
        upstream=["model.proj.fct_orders", "model.proj.stg_orders"],
        metadata={
            "name": "mine",
            "namespace": None,
            "kwargs": {"to": "ref('stg_orders')", "field": "order_id"},
        },
    )
    [read] = read_shop_tests([test])
    assert (read.target_model, read.target_column) == (None, None)


def test_a_column_name_argument_is_recorded_without_a_top_level_one() -> None:
    """A test declared under its model with `arguments: {column_name: ...}`
    has a null top-level column_name; its macro still reads the kwarg, so
    the reader keeps it for the trust rule (model_authority.py
    trusted_test). arguments still leaves it out."""
    test = dbt_test_node(
        "not_null_fct_orders_order_id.8",
        "model.proj.fct_orders",
        metadata={
            "name": "not_null",
            "namespace": None,
            "kwargs": {"column_name": "order_id", "model": "{{ x }}"},
        },
    )
    [read] = read_shop_tests([test])
    assert (read.column_name, read.column_argument, read.arguments) == (
        None,
        "order_id",
        {},
    )


@pytest.mark.parametrize(
    ("written", "stored"),
    [
        ("ref('stg_orders', v=2)", "stg_orders"),
        ('{{ ref("proj", "stg_orders", version=2) }}', "stg_orders"),
        ("ref('stg_orders', v='2')", "stg_orders"),
        ('ref("stg_orders", v="2")', "stg_orders"),
        ("ref('stg_orders', version=\"v2\")", "stg_orders"),
        ("source('shop', 'orders')", "raw_table:raw_shop.orders"),
        ('{{ source("shop", "orders") }}', "raw_table:raw_shop.orders"),
        # A source the manifest does not name stays, and the api leaves the
        # test out.
        ("source('shop', 'gone')", "source('shop', 'gone')"),
        ("ref('stg_orders') or something", "ref('stg_orders') or something"),
    ],
)
def test_a_versioned_ref_becomes_its_model_and_a_source_its_raw_table(
    written: str, stored: str
) -> None:
    test = dbt_test_node(
        "relationships_fct_orders_order_id.7",
        "model.proj.fct_orders",
        column="order_id",
        metadata={
            "name": "relationships",
            "namespace": None,
            "kwargs": {"column_name": "order_id", "to": written, "field": "id"},
        },
    )
    [read] = read_shop_tests([test])
    assert read.arguments == {"to": stored, "field": "id"}


def test_a_sync_replaces_the_tests_and_a_severity_change_alone_syncs(
    context: JobContext, database: Database
) -> None:
    """The tests land with the graph, and a manifest whose only change is a
    test's severity hashes apart, so the sync replaces instead of skipping."""
    staging, mart = shop_models()
    graph = read_shop().graph

    def sync(tests: list[dict[str, Any]]) -> str:
        manifest = manifest_of(staging, mart, *tests)
        manifest["sources"] = {}
        catalog = {"nodes": {}, "sources": {}}
        digest = hash_inputs(
            context, Graph(), manifest, catalog, graph, words_only=True
        )
        return replace_graph(
            context.connection,
            graph,
            run_id=context.run_id,
            git_sha=GIT_SHA,
            input_hash=digest,
            embeddings={},
            redact=str,
            unresolved_columns={},
            warnings={},
            dbt_tests=read_shop_tests(tests),
        ).status

    def stored() -> list[tuple[object, ...]]:
        with psycopg.connect(database.url("api_rw")) as reader:
            return reader.execute(
                "select id, model_id, column_name, test_name, namespace, kind, "
                "severity, arguments from catalog_dbt_test order by id"
            ).fetchall()

    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute(
            "truncate catalog_demo_profile_binding,catalog_model_preview,"
            "catalog_model_sql,catalog_dbt_test_sql,catalog_node,catalog_edge,"
            "catalog_dbt_test,"
            "catalog_model_test_scope"
        )
    tests = shop_tests()
    assert sync(tests) == "passed"
    first = stored()
    assert [row[0].split(".")[2] for row in first] == [
        "accepted_values_fct_orders_id",
        "assert_fct_orders_positive",
        "dbt_utils_expression_is_true_fct_orders",
        "not_null_stg_orders_order_id",
        "relationships_fct_orders_order_id",
    ]
    assert first[0][1:] == (
        "dbt_model:fct_orders",
        "id",
        "accepted_values",
        None,
        "generic",
        "warn",
        {"values": ["a", "b"]},
    )
    assert first[4][7] == {"to": "stg_orders", "field": "order_id"}
    assert sync(tests) == "skipped"

    tests[1]["config"]["severity"] = "ERROR"
    assert sync(tests) == "passed"
    assert stored()[0][6] == "error"
    counts = context.connection.execute(
        "select counts->'dbt_tests' from catalog_sync where status = 'passed' "
        "order by started_at desc limit 1"
    ).fetchone()
    assert counts == ({"generic": 4, "singular": 1},)
    fields = {"code": "text", "customer": "text", "region": "text", "entry": "integer"}
    staging = model(
        "stg_a",
        "staging",
        "select 'a' as code, 'c' as customer, 'DK' as region, 1 as entry",
        fields,
        relation='"w"."s"."stg_a"',
        column_meta={"code": {"metrics_book": {"profile_role": "structured_text"}}},
    )
    manifest = manifest_of(staging)
    for column, name in (
        ("code", "accepted_values"),
        ("customer", "relationships"),
        ("customer", "accepted_values"),
        ("region", "accepted_values"),
        ("entry", "unique"),
    ):
        manifest["nodes"][f"test.proj.{name}_{column}"] = dbt_test_node(
            f"{name}_{column}",
            staging["unique_id"],
            column=column,
            metadata={
                "name": name,
                "namespace": None,
                "kwargs": {"column_name": column},
            },
        )
    nodes = read_dbt(manifest, catalog_of(stg_a=fields), Graph(), "duckdb").graph.nodes
    assert nodes["dbt_column:stg_a.code"].attrs["profile_role"] == "structured_text"
    assert nodes["dbt_column:stg_a.customer"].attrs["profile_role"] == "identifier"
    assert nodes["dbt_column:stg_a.region"].attrs["profile_role"] == "category"
    assert nodes["dbt_column:stg_a.entry"].attrs["profile_role"] == "identifier"


def test_a_profile_setting_that_cannot_be_used_is_left_out_and_named() -> None:
    columns = {"status": "text", "customer": "text"}
    staging = model(
        "stg_a",
        "staging",
        "select 'a' as status, 'c' as customer",
        columns,
        relation='"w"."s"."stg_a"',
        meta={"metrics_book": {"profile_every_hours": 721, "profile_on_publish": True}},
        column_meta={
            "status": {"metrics_book": {"profile_role": "money"}},
            "customer": {
                "pii": True,
                "metrics_book": {"profile_categories": ["new"]},
            },
        },
    )
    staging["columns"]["customer"]["meta"]["pii"] = True

    read = read_dbt(manifest_of(staging), catalog_of(stg_a=columns), Graph(), "duckdb")

    nodes = read.graph.nodes
    assert "profile_every_hours" not in nodes["dbt_model:stg_a"].attrs
    assert nodes["dbt_model:stg_a"].attrs["profile_on_publish"] is True
    assert "profile_role" not in nodes["dbt_column:stg_a.status"].attrs
    assert "profile_categories" not in nodes["dbt_column:stg_a.customer"].attrs
    named = [line.partition(": meta.metrics_book.")[2] for line in read.ignored]
    assert [line.split()[0] for line in named] == [
        "profile_every_hours",
        "profile_role",
        "profile_categories",
    ]


def test_categories_beside_a_misspelt_role_are_left_out() -> None:
    columns = {"code": "text"}
    settings = {"profile_role": "identifer", "profile_categories": ["a"]}
    staging = model(
        "stg_a",
        "staging",
        "select 'a' as code",
        columns,
        relation='"w"."s"."stg_a"',
        column_meta={"code": {"metrics_book": settings}},
    )

    read = read_dbt(manifest_of(staging), catalog_of(stg_a=columns), Graph(), "duckdb")

    attrs = read.graph.nodes["dbt_column:stg_a.code"].attrs
    assert "profile_categories" not in attrs
    assert "profile_role" not in attrs
    named = [line.partition(": meta.metrics_book.")[2] for line in read.ignored]
    assert [line.split()[0] for line in named] == [
        "profile_role",
        "profile_categories",
    ]


def test_only_the_root_projects_models_are_read() -> None:
    root = model(
        "stg_a",
        "staging",
        "select 1 as a",
        {"a": "integer"},
        relation='"w"."s"."stg_a"',
    )
    local = model(
        "fct_b",
        "marts",
        "select 1 as a",
        {"a": "integer"},
        package="tpl_ecommerce",
        relation='"w"."s"."fct_b"',
    )
    hub = model(
        "fct_naming",
        "marts",
        "select 1 as a",
        {"a": "integer"},
        package="dbt_project_evaluator",
        relation='"w"."s"."fct_naming"',
    )

    graph = read_dbt(
        manifest_of(root, local, hub),
        catalog_of(stg_a={"a": "integer"}),
        Graph(),
        "duckdb",
    ).graph

    assert [id for id in graph.nodes if id.startswith("dbt_model:")] == [
        "dbt_model:stg_a"
    ]


def test_a_model_the_catalog_does_not_hold_gets_its_contract_columns_typed_or_not() -> (
    None
):
    mart = model(
        "fct_a",
        "marts",
        "select 1 as a",
        {"a": "integer", "b": "text"},
        relation='"w"."marts"."fct_a"',
    )
    for column, kind in {"a": "integer", "b": "text"}.items():
        mart["columns"][column]["data_type"] = kind
    mart["columns"]["c"] = {
        "name": "c",
        "data_type": None,
        "description": "",
        "meta": {},
    }

    graph = read_dbt(
        manifest_of(mart), {"nodes": {}, "sources": {}}, Graph(), "duckdb"
    ).graph

    assert {
        node.name: node.attrs["data_type"]
        for id, node in graph.nodes.items()
        if id.startswith("dbt_column:fct_a.")
    } == {"a": "integer", "b": "text", "c": None}


SHOP_SOURCES = """
version: 2
sources:
  - name: shop
    schema: raw_shop
    tables:
      - name: orders
"""
STG_SHOP_ORDERS = """
select order_id, total * 2 as double_total
from {{ source("shop", "orders") }}
"""


def test_artifacts_of_the_fixture_project_give_models_layers_and_column_edges(
    built_runs: Runs,
    job_project: Project,
    warehouse: Warehouse,
    tmp_path: Path,
) -> None:
    runs = built_runs
    load_packages(runs)
    staging = job_project.root / "transform" / "models" / "staging"
    (staging / "sources.yml").write_text(SHOP_SOURCES)
    (staging / "stg_shop_orders.sql").write_text(STG_SHOP_ORDERS)
    manifest, catalog = built_artifacts(runs, tmp_path / "artifacts")
    sources = read_sources(job_project.root, warehouse)

    read = read_dbt(
        manifest,
        catalog,
        sources,
        warehouse.sql_dialect,
    )

    graph = read.graph
    assert {
        id: (node.layer, node.attrs["materialization"])
        for id, node in graph.nodes.items()
        if node.kind == "dbt_model"
    } == {
        "dbt_model:stg_orders": ("staging", "table"),
        "dbt_model:stg_shop_orders": ("staging", "table"),
        "dbt_model:fct_orders": ("mart", "table"),
    }
    assert ("dbt_model:fct_orders", "dbt_model:stg_orders", "depends_on") in edges_of(
        graph
    )
    types = {"order_id": "VARCHAR", "net_sales_excl_vat_eur": "DECIMAL(18,4)"}
    assert {
        node.name: node.attrs["data_type"]
        for id, node in graph.nodes.items()
        if id.startswith("dbt_column:fct_orders.")
    } == types
    for column in types:
        assert (
            f"dbt_column:fct_orders.{column}",
            f"dbt_column:stg_orders.{column}",
            "pass_through",
        ) in edges_of(graph)
    # The model reads the dlt table through the source's relation_name, and its
    # columns trace to the raw columns read_sources found.
    relation = manifest["sources"]["source.runner_fixture.shop.orders"]["relation_name"]
    compiled = manifest["nodes"]["model.runner_fixture.stg_shop_orders"]
    assert relation in compiled["compiled_code"]
    assert {
        ("dbt_model:stg_shop_orders", "raw_table:raw_shop.orders", "depends_on"),
        (
            "dbt_column:stg_shop_orders.order_id",
            "raw_column:raw_shop.orders.order_id",
            "pass_through",
        ),
        (
            "dbt_column:stg_shop_orders.double_total",
            "raw_column:raw_shop.orders.total",
            "transformation",
        ),
    } <= edges_of(graph)
    assert read.unresolved == []


def test_unresolved_columns_are_counted_per_model_in_the_sync_record(
    database: Database,
) -> None:
    graph = read_shop().graph
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute(
            "truncate catalog_demo_profile_binding,catalog_model_preview,"
            "catalog_model_sql,catalog_dbt_test_sql,"
            "catalog_node,catalog_edge,catalog_sync,catalog_dbt_test,"
            "catalog_model_test_scope"
        )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        run_id = records.start_run(
            connection, job="catalog", trigger="manual", git_sha=GIT_SHA
        )
        result = replace_graph(
            connection,
            graph,
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash="a" * 64,
            embeddings={},
            redact=str,
            unresolved_columns={"stg_orders": 2},
            warnings={},
        )
        stored = connection.execute(
            "select counts from catalog_sync where id = %s", (result.sync_id,)
        ).fetchone()

    assert stored is not None
    assert stored[0]["unresolved_columns"] == {"stg_orders": 2}
    assert stored[0]["nodes"]["dbt_model"] == 2
    assert result.counts["unresolved_columns"] == {"stg_orders": 2}


@pytest.mark.parametrize(
    "run_id,target",
    [(None, "catalog"), ("00000000-0000-0000-0000-000000000001", "build")],
)
def test_only_a_compile_without_a_run_may_attach_a_stand_in(
    tmp_path: Path, run_id: str | None, target: str
) -> None:
    no_current_build = SimpleNamespace(fetchone=lambda: None)
    context = SimpleNamespace(
        project=SimpleNamespace(root=tmp_path),
        run_id="00000000-0000-0000-0000-000000000001",
        git_sha=GIT_SHA,
        benchmark_environment=None,
        secret_values=(),
        connection=SimpleNamespace(execute=lambda *_: no_current_build),
        warehouse=SimpleNamespace(
            dbt_catalog_environment=lambda run_id=None: {},
            dbt_target=lambda: {"type": "build"},
            dbt_catalog_target=lambda scratch: {"type": "catalog"},
            refuse_unsafe_build_file=lambda: None,
        ),
        run_step=lambda name, kind, argv, env: None,
    )

    generate_artifacts(cast(JobContext, context), tmp_path / "out", run_id=run_id)

    profiles = yaml.safe_load((tmp_path / "out/profiles.yml").read_text())
    [profile] = profiles.values()
    assert profile["outputs"][profile["target"]]["type"] == target


def test_docs_generate_leaves_out_the_evaluator_mb_check_runs(tmp_path: Path) -> None:
    # Compiling an evaluator rule queries the project's exceptions seed, which a
    # generation built without the seed does not hold, so the catalog would stop.
    steps: list[Sequence[str]] = []
    no_current_build = SimpleNamespace(fetchone=lambda: None)
    context = SimpleNamespace(
        project=SimpleNamespace(root=tmp_path),
        run_id="00000000-0000-0000-0000-000000000001",
        git_sha=GIT_SHA,
        connection=SimpleNamespace(execute=lambda *_: no_current_build),
        warehouse=SimpleNamespace(
            dbt_catalog_environment=lambda run_id=None: {},
            dbt_target=lambda: {"type": "fake"},
            dbt_catalog_target=lambda scratch: {"type": "fake"},
            refuse_unsafe_build_file=lambda: None,
        ),
        run_step=lambda name, kind, argv, env: steps.append(argv),
    )

    generate_artifacts(cast(JobContext, context), tmp_path / "out")

    [argv] = steps
    assert argv[1:3] == ["docs", "generate"]
    assert argv[argv.index("--exclude") + 1] == "package:dbt_project_evaluator"


@pytest.mark.parametrize(
    ("strategy", "compiled", "anew"),
    [
        ("microbatch", {}, True),
        ("microbatch", {"compiled_code": "select 1"}, False),
        # Any other model without its SQL is a fault, which read_dbt refuses.
        ("merge", {}, False),
    ],
)
def test_the_sql_dbt_leaves_out_of_a_microbatch_model_is_compiled_anew(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    strategy: str,
    compiled: dict[str, str],
    anew: bool,
) -> None:
    run_id = "00000000-0000-0000-0000-000000000001"
    model = {
        "resource_type": "model",
        "config": {"materialized": "incremental", "incremental_strategy": strategy},
        **compiled,
    }
    manifest = {
        "metadata": {"adapter_type": "fake"},
        "nodes": {
            "test.one": {"resource_type": "test"},
            "model.fct": model,
            "model.beside": {
                "resource_type": "model",
                "config": {"materialized": "incremental"},
                "compiled_code": "select email as contact",
            },
        },
    }
    monkeypatch.setattr(
        "metrics_book_runner.catalog.dbt.read_run_manifest", lambda *_, **__: manifest
    )
    steps: list[Sequence[str]] = []

    def docs(name: str, kind: str, argv: Sequence[str], env: object) -> None:
        steps.append(argv)
        if "--no-compile" not in argv:
            nodes = {
                id: {**node, "compiled_code": "compiled anew"}
                for id, node in manifest["nodes"].items()
            }
            (tmp_path / "out/manifest.json").write_text(json.dumps({"nodes": nodes}))

    whole_build = SimpleNamespace(fetchone=lambda: (GIT_SHA, False))
    context = SimpleNamespace(
        project=SimpleNamespace(root=tmp_path),
        run_id=run_id,
        git_sha=GIT_SHA,
        connection=SimpleNamespace(execute=lambda *_: whole_build),
        warehouse=SimpleNamespace(
            dbt_catalog_environment=lambda **_: {"MB_RUN_ID": run_id},
            dbt_target=lambda: {"type": "fake"},
            dbt_catalog_target=lambda scratch: {"type": "fake"},
            refuse_unsafe_build_file=lambda: None,
        ),
        run_step=docs,
    )

    generate_artifacts(cast(JobContext, context), tmp_path / "out")

    [argv] = steps
    assert ("--no-compile" not in argv) is anew
    described = json.loads((tmp_path / "out/manifest.json").read_text())["nodes"]
    # Only the SQL the build left out is new. Every other model keeps what ran: the
    # policy tag check reads it, and compiled again it may take another branch.
    assert described["model.beside"]["compiled_code"] == "select email as contact"
    assert (described["model.fct"].get("compiled_code") == "compiled anew") is anew
    # And says so, for the policy tag check cannot know that it is what ran.
    assert described["model.fct"].get("sql_left_out", False) is anew


GENERIC_ORDER_TESTS = """
models:
  - name: fct_orders
    columns:
      - name: order_id
        data_tests: [not_null, unique]
"""


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("public_demo", [False, True])
def test_a_partial_run_compiles_every_model_and_no_generic_test_for_its_docs(
    built_runs: Runs, database: Database, tmp_path: Path, public_demo: bool
) -> None:
    """The tag check and the lineage read every model's SQL, skipped or not.
    Nothing but the public demo reads a generic test's."""
    root = built_runs.project.root
    (root / "transform/models/marts/_orders.yml").write_text(GENERIC_ORDER_TESTS)
    if public_demo:
        (root / "access").mkdir(exist_ok=True)
        (root / "access/anonymous.yml").write_text("enabled: true\n")
    context = built_runs.start("chain")
    context.args = {"select": "fct_orders"}
    transform.run(context)

    generate_artifacts(context, tmp_path / "out", run_id=context.run_id)

    manifest, catalog = read_artifacts(tmp_path / "out")
    nodes = manifest["nodes"].values()
    models = {n["name"]: n for n in nodes if n["resource_type"] == "model"}
    assert {"stg_orders", "fct_orders"} <= set(models)
    assert all(model["compiled_code"] for model in models.values())
    assert "model.runner_fixture.fct_orders" in catalog["nodes"]
    tests = [n for n in nodes if n["resource_type"] == "test"]
    generic = [n for n in tests if n.get("test_metadata")]
    # Still in the manifest, with what they test: only their SQL is left out.
    assert sorted(n["test_metadata"]["name"] for n in generic) == ["not_null", "unique"]
    assert all(
        n["depends_on"]["nodes"] == ["model.runner_fixture.fct_orders"] for n in generic
    )
    assert {bool(n.get("compiled_code")) for n in generic} == {public_demo}
    singular = [n for n in tests if not n.get("test_metadata")]
    assert singular and all(n["compiled_code"] for n in singular)
    # The build compiled and ran the tests of what it selected.
    with psycopg.connect(database.url("migrator")) as owner:
        ran = owner.execute(
            "select test_id from dbt_test_result where run_id = %s and status = 'pass'",
            (context.run_id,),
        ).fetchall()
    assert {n["unique_id"] for n in generic} <= {id for (id,) in ran}


def test_what_the_lineage_step_read_is_what_dbt_reports_once_published(
    runs: Runs, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The catalog job takes the lineage step's answer instead of asking dbt
    again, so publishing must change nothing in it, on either warehouse."""
    monkeypatch.setattr(policy_tag_lineage, "declares_tags", lambda *_: True)
    context = runs.start("chain")
    transform.run(context)
    policy_tag_lineage.run(context)
    publish.run(context)
    kept = take_artifacts(context)

    generate_artifacts(context, tmp_path / "served")
    manifest, catalog = read_artifacts(tmp_path / "served")

    assert kept is not None
    assert kept[0] == manifest
    assert "model.runner_fixture.fct_orders" in catalog["nodes"]
    for section in ("nodes", "sources", "errors"):
        assert kept[1][section] == catalog[section]


def written(out_dir: Path) -> Path:
    (out_dir / "manifest.json").write_text('{"nodes": {"a": {}}}')
    (out_dir / "catalog.json").write_text('{"nodes": {"b": {}}}')
    return out_dir


def holding(served: str | None) -> JobContext:
    return cast(
        JobContext,
        SimpleNamespace(
            run_id="this-run",
            docs_artifacts=None,
            warehouse=SimpleNamespace(current_run=lambda: served),
        ),
    )


def test_kept_artifacts_are_taken_once_and_unchanged_by_their_first_reader(
    tmp_path: Path,
) -> None:
    context = holding("this-run")
    manifest, _ = keep_artifacts(context, written(tmp_path))
    manifest["nodes"].clear()

    assert take_artifacts(context) == ({"nodes": {"a": {}}}, {"nodes": {"b": {}}})
    assert take_artifacts(context) is None


@pytest.mark.parametrize("served", [None, "another-run"])
def test_kept_artifacts_never_describe_another_runs_build(
    tmp_path: Path, served: str | None
) -> None:
    context = holding(served)
    keep_artifacts(context, written(tmp_path))

    assert take_artifacts(context) is None
