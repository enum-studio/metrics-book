"""Only reviewed fields on a current physical model can be sampled."""

import json
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import UUID

import duckdb
import pytest

from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Node,
    dbt_column_id,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.model_preview import (
    ModelPreview,
    demo_profile_relations,
    every_model,
    model_preview_relations,
    raw_preview_relations,
    reviewed_preview_scope,
)
from metrics_book_runner.jobs.catalog import encoded_previews
from metrics_book_runner.warehouses import duckdb as warehouse_module
from metrics_book_runner.warehouses import native
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.model_preview import ModelPreviewRelation

MODEL = "dbt_model:orders"
RUN = str(UUID(int=60))


def test_catalog_digest_encodes_current_publication_and_identifier_scope() -> None:
    relation = ModelPreviewRelation(
        "orders", "staging", "orders", ("id", "source_id"), RUN, False, True
    )
    preview = ModelPreview(relation, ("sales",), [["1", None]])
    original = encoded_previews({MODEL: preview})
    declared = replace(relation, profile_identifiers=frozenset(("source_id", "id")))
    scoped = encoded_previews({MODEL: replace(preview, relation=declared)})
    assert json.loads(scoped)[MODEL]["relation"]["profile_identifiers"] == [
        "id",
        "source_id",
    ]
    assert scoped != original
    assert original != encoded_previews({MODEL: replace(preview, rows=[])})
    assert original != encoded_previews(
        {
            MODEL: replace(
                preview, relation=replace(relation, publication_run=str(UUID(int=61)))
            )
        }
    )


def test_unknown_input_denies_private_preview_and_downstream_models() -> None:
    raw_id = "source.project.raw.orders"
    model_id = "model.project.orders"
    source = "raw_table:raw.orders"
    leaf = "dbt_model:summary"
    raw_name = '"raw"."orders"'
    model_name = '"staging"."orders"'
    graph = Graph(
        [
            Node(MODEL, "dbt_model", "staging", "orders", datasets=("sales",)),
            Node(leaf, "dbt_model", "mart", "summary", datasets=("sales",)),
            Node(source, "raw_table", "raw", "orders", datasets=("sales",)),
        ],
        [
            Edge(MODEL, source, "table", "depends_on"),
            Edge(leaf, MODEL, "table", "depends_on"),
        ],
    )
    model = {
        "name": "orders",
        "resource_type": "model",
        "package_name": "project",
        "depends_on": {"nodes": [raw_id]},
        "relation_name": model_name,
        "raw_code": 'select status from {{ source("raw", "orders") }}',
        "compiled_code": f"select status from {raw_name}",
    }
    manifest = {
        "metadata": {"project_name": "project"},
        "sources": {
            raw_id: {
                "source_name": "raw",
                "name": "orders",
                "schema": "raw",
                "identifier": "orders",
                "relation_name": raw_name,
            }
        },
        "nodes": {
            model_id: model,
            "model.project.summary": {
                "name": "summary",
                "resource_type": "model",
                "package_name": "project",
                "depends_on": {"nodes": [model_id]},
                "raw_code": 'select status from {{ ref("orders") }}',
                "compiled_code": f"select status from {model_name}",
            },
        },
    }
    assert reviewed_preview_scope(manifest, graph, "postgres", functions=()) == {
        MODEL: ("sales",),
        leaf: ("sales",),
    }
    model["raw_code"] = model["compiled_code"] = 'select status from "private"."orders"'
    assert reviewed_preview_scope(manifest, graph, "postgres", functions=()) == {}


def seeded_project() -> tuple[dict[str, Any], Graph]:
    """orders reads a source and a seed through a macro; rates reads the seed
    alone and serves another dataset."""
    raw_id, seed_id = "source.project.raw.orders", "seed.project.markets"
    table = raw_table_id("raw", "orders")
    graph = Graph(
        [
            Node(MODEL, "dbt_model", "staging", "orders", datasets=("sales",)),
            Node("dbt_model:rates", "dbt_model", "mart", "rates", datasets=("fx",)),
            Node(table, "raw_table", "raw", "orders", datasets=("sales",)),
        ],
        [Edge(MODEL, table, "table", "depends_on")],
    )

    def model(name: str, depends: list[str], compiled: str) -> dict[str, Any]:
        return {
            "name": name,
            "resource_type": "model",
            "package_name": "project",
            "config": {"materialized": "table"},
            "depends_on": {"nodes": depends},
            "relation_name": f'"build"."staging"."{name}"',
            "raw_code": "select {{ clean_status() }} from {{ ref('markets') }}",
            "compiled_code": compiled,
            "columns": {},
        }

    manifest: dict[str, Any] = {
        "metadata": {"project_name": "project"},
        "sources": {
            raw_id: {
                "source_name": "raw",
                "name": "orders",
                "schema": "raw",
                "identifier": "orders",
                "relation_name": '"build"."raw"."orders"',
            }
        },
        "nodes": {
            seed_id: {
                "name": "markets",
                "resource_type": "seed",
                "package_name": "project",
                "relation_name": '"build"."staging"."markets"',
                "columns": {"code": {}},
            },
            "model.project.orders": model(
                "orders",
                [raw_id, seed_id],
                "with found as (select * from build.raw.orders) "
                "select if(status = 'x', null, md5(status)) as status "
                "from found join build.staging.markets using (code)",
            ),
            "model.project.rates": model(
                "rates", [seed_id], "select code from build.staging.markets"
            ),
        },
    }
    return manifest, graph


def test_a_macro_and_a_seed_keep_the_preview_scope_of_every_reader() -> None:
    manifest, graph = seeded_project()
    # The seed carries the datasets of every model that reads it, as a raw table
    # does, so a reader of either model needs both.
    assert reviewed_preview_scope(manifest, graph, "duckdb", functions=()) == {
        MODEL: ("fx", "sales"),
        "dbt_model:rates": ("fx", "sales"),
    }


@pytest.mark.parametrize(
    "compiled",
    [
        "select status from build.raw.salaries",
        "select status from build.raw.orders where id in (select id from hr.pay)",
        "select peek(status) as status from build.raw.orders",
        "select main.peek(status) as status from build.raw.orders",
        "select * from query('select * from build.raw.salaries')",
        "select * from read_csv('/data/salaries.csv')",
        "select status from build.raw.orders; select 1",
        "select status from",
    ],
)
def test_a_macro_that_reads_anything_undeclared_loses_the_preview(
    compiled: str,
) -> None:
    manifest, graph = seeded_project()
    manifest["nodes"]["model.project.orders"]["compiled_code"] = compiled
    assert MODEL not in reviewed_preview_scope(manifest, graph, "duckdb", functions=())


@pytest.mark.parametrize("name", ["md5", "MD5", "if"])
def test_a_function_the_warehouse_defines_loses_the_preview(name: str) -> None:
    """A macro may carry a built-in's name and read any table."""
    manifest, graph = seeded_project()
    found = reviewed_preview_scope(manifest, graph, "duckdb", functions=(name,))
    assert set(found) == {"dbt_model:rates"}


def test_a_sql_header_loses_the_preview() -> None:
    manifest, graph = seeded_project()
    manifest["nodes"]["model.project.orders"]["config"]["sql_header"] = (
        "create temp macro md5(a) as (select max(pay) from build.raw.salaries);"
    )
    assert MODEL not in reviewed_preview_scope(manifest, graph, "duckdb", functions=())


def test_a_hidden_reader_of_a_seed_still_adds_its_datasets() -> None:
    manifest, graph = seeded_project()
    rates = graph.nodes["dbt_model:rates"]
    graph.nodes["dbt_model:rates"] = replace(rates, attrs={"hidden": True})
    assert reviewed_preview_scope(manifest, graph, "duckdb", functions=()) == {
        MODEL: ("fx", "sales")
    }


def test_duckdb_names_its_macros_unless_one_overrides_a_built_in(
    tmp_path: Path,
) -> None:
    build = tmp_path / "build.duckdb"
    (tmp_path / "marts").mkdir()
    warehouse = DuckdbWarehouse(build_path=build, marts=tmp_path / "marts")
    with duckdb.connect(str(build)) as connection:
        connection.execute("create macro Safe_Divide(a, b) as a / b")
    assert warehouse._defined_functions() == ["safe_divide"]
    # `status like 'p%'` would call this one without writing its name.
    with duckdb.connect(str(build)) as connection:
        connection.execute('create macro "~~"(a, b) as true')
    assert warehouse._defined_functions() is None


def test_a_hook_or_a_private_seed_loses_the_preview() -> None:
    manifest, graph = seeded_project()
    orders = manifest["nodes"]["model.project.orders"]
    orders["config"]["post-hook"] = [
        {"sql": "insert into {{ this }} select * from build.raw.salaries"}
    ]
    assert MODEL not in reviewed_preview_scope(manifest, graph, "duckdb", functions=())
    orders["config"]["post-hook"] = [{"sql": "grant select on {{ this }} to reader"}]
    assert MODEL in reviewed_preview_scope(manifest, graph, "duckdb", functions=())
    manifest["nodes"]["model.package.log"] = {
        "name": "log",
        "resource_type": "model",
        "package_name": "package",
        "config": {"post-hook": [{"sql": "insert into staging.orders select 1"}]},
        "depends_on": {"nodes": []},
    }
    assert reviewed_preview_scope(manifest, graph, "duckdb", functions=()) == {}
    del manifest["nodes"]["model.package.log"]
    seed = manifest["nodes"]["seed.project.markets"]
    seed["config"] = {
        "post-hook": [{"sql": "insert into {{ this }} select * from hr.pay"}]
    }
    assert reviewed_preview_scope(manifest, graph, "duckdb", functions=()) == {}
    del seed["config"]
    seed["columns"]["code"] = {"meta": {"pii": True}}
    assert reviewed_preview_scope(manifest, graph, "duckdb", functions=()) == {}


def test_every_model_takes_the_first_twelve_fields_no_flag_keeps_out() -> None:
    names = ["salary", "restricted", "absent", *(f"field_{n:02d}" for n in range(14))]
    declared: dict[str, dict[str, Any]] = {name: {} for name in names}
    declared["restricted"] = {"meta": {"sensitivity": "restricted"}}
    item = {
        "name": "orders",
        "resource_type": "model",
        "package_name": "project",
        "columns": declared,
    }
    manifest: dict[str, Any] = {
        "metadata": {"project_name": "project"},
        "nodes": {"model.project.orders": item},
    }
    catalog = {
        "nodes": {
            "model.project.orders": {
                "columns": {n: {"name": n} for n in (*names, "new") if n != "absent"}
            }
        }
    }
    graph = Graph(
        [
            Node(
                "policy_tag:secret",
                "policy_tag",
                "semantic",
                "secret",
                attrs={"mask": "deny"},
            ),
            *(
                Node(
                    dbt_column_id("orders", name),
                    "dbt_column",
                    "staging",
                    name,
                    attrs={"policy_tags": ["secret"]} if name == "salary" else {},
                )
                for name in (*names, "new")
            ),
        ]
    )
    assert every_model(manifest, catalog, graph) == {
        "orders": tuple(f"field_{n:02d}" for n in range(12))
    }
    item["config"] = {"meta": {"hidden": True}}
    assert every_model(manifest, catalog, graph) == {}


def test_a_failed_batch_keeps_the_previews_of_the_others(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[int] = []

    class Child:
        def call(self, _: str, descriptor: dict[str, Any], __: str) -> object:
            if descriptor["alias"] == "orders_1":
                raise native.WarehouseRefusalError("warehouse_child_timeout", 30_000)
            return [["paid"]]

    @contextmanager
    def session(_: list[str]) -> Iterator[Child]:
        opened.append(1)
        yield Child()

    monkeypatch.setattr(native, "session", session)
    monkeypatch.setattr(warehouse_module, "PREVIEW_BATCH", 2)
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    relations = {
        f"orders_{n}": ModelPreviewRelation(
            f"orders_{n}", "staging", f"orders_{n}", ("status",), RUN, False, False
        )
        for n in range(5)
    }
    assert warehouse.read_model_previews(relations) == {
        f"orders_{n}": [["paid"]] for n in (0, 2, 3, 4)
    }
    assert len(opened) == 3


def test_the_versions_of_one_model_get_no_preview_scope() -> None:
    """orders.v1 and orders.v2 share the catalog id dbt_model:orders, and
    v1 reads a source in dataset hr that v2 does not. Neither version's
    preview gets a scope, nor does a model downstream, even when one version
    fails the SQL check and so drops out of the proof."""
    secret_id, public_id = "source.project.raw.secret", "source.project.raw.public"
    secret, public = raw_table_id("raw", "secret"), raw_table_id("raw", "public")
    leaf = "dbt_model:summary"
    graph = Graph(
        [
            Node(MODEL, "dbt_model", "mart", "orders", datasets=("sales",)),
            Node(leaf, "dbt_model", "mart", "summary", datasets=("sales",)),
            Node(secret, "raw_table", "raw", "secret", datasets=("hr",)),
            Node(public, "raw_table", "raw", "public", datasets=("pub",)),
        ],
        [
            Edge(MODEL, secret, "table", "depends_on"),
            Edge(MODEL, public, "table", "depends_on"),
            Edge(leaf, MODEL, "table", "depends_on"),
        ],
    )

    def version(number: int, source: str, table: str) -> dict[str, object]:
        return {
            "name": "orders",
            "version": number,
            "resource_type": "model",
            "package_name": "project",
            "depends_on": {"nodes": [source]},
            "relation_name": f'"mart"."orders_v{number}"',
            "raw_code": f'select status from {{{{ source("raw", "{table}") }}}}',
            "compiled_code": f'select status from "raw"."{table}"',
        }

    def source(table: str) -> dict[str, str]:
        return {
            "source_name": "raw",
            "name": table,
            "schema": "raw",
            "identifier": table,
            "relation_name": f'"raw"."{table}"',
        }

    v1 = version(1, secret_id, "secret")
    v2 = version(2, public_id, "public")
    nodes: dict[str, object] = {
        "model.project.orders.v1": v1,
        "model.project.orders.v2": v2,
        "model.project.summary": {
            "name": "summary",
            "resource_type": "model",
            "package_name": "project",
            "depends_on": {"nodes": ["model.project.orders.v2"]},
            "raw_code": 'select status from {{ ref("orders", v=2) }}',
            "compiled_code": 'select status from "mart"."orders_v2"',
        },
    }
    manifest = {
        "metadata": {"project_name": "project"},
        "sources": {secret_id: source("secret"), public_id: source("public")},
        "nodes": nodes,
    }
    assert reviewed_preview_scope(manifest, graph, "postgres", functions=()) == {}
    v1["compiled_code"] = "select status from"
    assert reviewed_preview_scope(manifest, graph, "postgres", functions=()) == {}
    # One version alone keeps its preview scope.
    del nodes["model.project.orders.v1"]
    assert reviewed_preview_scope(manifest, graph, "postgres", functions=())[MODEL] == (
        "pub",
        "sales",
    )


def test_resolve_exact_columns_and_refuse_pii_unproven_and_stale_relations() -> None:
    field_id = dbt_column_id("orders", "status")
    graph = Graph(
        [
            Node(MODEL, "dbt_model", "staging", "orders", datasets=("sales",)),
            Node(field_id, "dbt_column", "staging", "status"),
            Node(
                "dataset:sales",
                "dataset",
                "semantic",
                "sales",
                attrs={"row_scoped": False},
            ),
            Node(
                dbt_column_id("orders", "address"),
                "dbt_column",
                "staging",
                "address",
                attrs={"pii": True},
            ),
        ]
    )
    manifest = {
        "metadata": {"project_name": "project"},
        "nodes": {
            "model.project.orders": {
                "name": "orders",
                "resource_type": "model",
                "package_name": "project",
                "config": {"materialized": "view", "tags": ["template:ecommerce"]},
                "schema": "staging",
                "alias": "actual_orders",
                "relation_name": "staging.actual_orders",
                "columns": {"status": {}, "address": {}},
            }
        },
    }
    physical = {
        "nodes": {
            "model.project.orders": {
                "columns": {
                    "status": {"name": "status"},
                    "address": {"name": "address"},
                }
            }
        },
    }
    scopes = {MODEL: ("sales",)}
    assert model_preview_relations(
        manifest,
        physical,
        graph,
        scopes,
        {"orders": ("status",)},
        RUN,
        stable_build=True,
        synthetic=True,
    ) == {
        MODEL: ModelPreviewRelation(
            "orders", "staging", "actual_orders", ("status",), RUN, False, True
        )
    }
    for columns in (("address",), ("status", "address"), ("missing",)):
        assert not model_preview_relations(
            manifest,
            physical,
            graph,
            scopes,
            {"orders": columns},
            RUN,
            stable_build=True,
            synthetic=True,
        )
    assert not model_preview_relations(
        manifest,
        physical,
        graph,
        scopes,
        {"orders": ("status",)},
        RUN,
        stable_build=False,
        synthetic=True,
    )
    assert not model_preview_relations(
        manifest,
        physical,
        graph,
        {},
        {"orders": ("status",)},
        RUN,
        stable_build=True,
        synthetic=True,
    )


def test_tagged_columns_are_captured_unless_deny_unfit_undeclared_or_bare_pii() -> None:
    def tag(name: str, mask: str) -> Node:
        return Node(
            f"policy_tag:{name}",
            "policy_tag",
            "semantic",
            name,
            attrs={"mask": mask},
        )

    def column(name: str, **attrs: object) -> Node:
        return Node(
            dbt_column_id("orders", name), "dbt_column", "staging", name, attrs=attrs
        )

    nodes = [
        Node(MODEL, "dbt_model", "staging", "orders", datasets=("sales",)),
        Node(
            "dataset:sales", "dataset", "semantic", "sales", attrs={"row_scoped": False}
        ),
        tag("hashed", "sha256"),
        tag("secret", "deny"),
        column("plain"),
        column("email", policy_tags=["hashed"]),
        column("salary", policy_tags=["secret"]),
        column("mixed", policy_tags=["hashed", "secret"]),
        column("unfit", policy_tags=["hashed"], policy_tags_unfit=["hashed"]),
        column("undeclared", policy_tags=["ghost"]),
        column("bare_pii", pii=True),
        column("hidden", policy_tags=["hashed"], hidden=True),
    ]
    names = [n.name for n in nodes if n.kind == "dbt_column"]
    manifest = {
        "metadata": {"project_name": "project"},
        "nodes": {
            "model.project.orders": {
                "name": "orders",
                "resource_type": "model",
                "package_name": "project",
                "config": {"materialized": "view", "tags": ["template:ecommerce"]},
                "schema": "staging",
                "alias": "orders",
                "relation_name": "staging.orders",
                "columns": {name: {} for name in names},
            }
        },
    }
    physical = {
        "nodes": {"model.project.orders": {"columns": {n: {"name": n} for n in names}}}
    }

    def captured(graph: Graph, column: str) -> bool:
        return bool(
            model_preview_relations(
                manifest,
                physical,
                graph,
                {MODEL: ("sales",)},
                {"orders": (column,)},
                RUN,
                stable_build=True,
                synthetic=True,
            )
        )

    graph = Graph(nodes)
    assert {name: captured(graph, name) for name in names} == {
        "plain": True,
        "email": True,
        "salary": False,
        "mixed": False,
        "unfit": False,
        "undeclared": False,
        "bare_pii": False,
        "hidden": False,
    }
    # With a declared pii tag, pii: true stands for it and the column is kept;
    # a pii flag the tag does not cover still stays out. A reasoned declassify
    # of pii also stands for the flag, as the API reads it, so it is kept.
    declared = Graph(
        [
            *nodes,
            tag("pii", "sha256"),
            column("tagged_pii", pii=True, policy_tags=["pii"]),
            column("declassified_pii", pii=True),
            column("dropped_pii", pii=True, declassified={"pii": "Only a domain"}),
        ]
    )
    manifest["nodes"]["model.project.orders"]["columns"].update(
        {"tagged_pii": {}, "declassified_pii": {}, "dropped_pii": {}}
    )
    physical["nodes"]["model.project.orders"]["columns"].update(
        {
            "tagged_pii": {"name": "tagged_pii"},
            "declassified_pii": {"name": "declassified_pii"},
            "dropped_pii": {"name": "dropped_pii"},
        }
    )
    assert captured(declared, "tagged_pii")
    assert not captured(declared, "declassified_pii")
    assert captured(declared, "dropped_pii")


def test_duckdb_preview_limits_rows_fields_and_preserves_empty_and_null(
    tmp_path: Path,
) -> None:
    build = tmp_path / "build.duckdb"
    with duckdb.connect(str(build)) as data:
        data.execute("create schema staging")
        data.execute(
            "create table staging.orders as select "
            "i as ordinal, case when i=0 then null else repeat('a',600) end as status, "
            "'hidden' as private from range(100) result(i)"
        )
        data.execute(
            "create table staging.empty as select * from staging.orders limit 0"
        )
    warehouse = DuckdbWarehouse(build_path=build, marts=tmp_path / "marts")
    descriptor = {
        "schema": "staging",
        "alias": "orders",
        "columns": ["ordinal", "status"],
        "mart": False,
    }
    rows = warehouse._read_model_preview(descriptor, RUN)
    assert rows is not None and len(rows) == 50
    assert rows[0] == ["0", None]
    assert rows[1] == ["1", "a" * 256]
    assert warehouse._read_model_preview(descriptor | {"alias": "empty"}, RUN) == []
    assert warehouse._read_model_preview(descriptor | {"alias": "missing"}, RUN) is None


def test_raw_preview_requires_unscoped_authority_and_reviewed_scalar_fields() -> None:
    table = "raw_table:raw_shop.orders"
    manifest = {
        "sources": {
            "source.shop.raw.orders": {
                "schema": "raw_shop",
                "identifier": "orders",
                "columns": {
                    "total": {},
                    "email": {"meta": {"pii": True}},
                    "details": {},
                },
            }
        },
    }
    graph = Graph(
        [
            Node(table, "raw_table", "raw", "orders", datasets=("sales",)),
            Node(
                "raw_column:raw_shop.orders.total",
                "raw_column",
                "raw",
                "total",
                attrs={"dlt_type": "decimal"},
            ),
            Node(
                "raw_column:raw_shop.orders.email",
                "raw_column",
                "raw",
                "email",
                attrs={"dlt_type": "text"},
            ),
            Node(
                "raw_column:raw_shop.orders.details",
                "raw_column",
                "raw",
                "details",
                attrs={"dlt_type": "json"},
            ),
            Node(
                "dataset:sales",
                "dataset",
                "semantic",
                "sales",
                attrs={"row_scoped": False},
            ),
        ]
    )

    def lookup(*columns: str) -> dict[str, ModelPreviewRelation]:
        return raw_preview_relations(
            manifest, graph, {"raw_shop.orders": columns}, RUN, synthetic=False
        )

    assert lookup("total") == {
        table: ModelPreviewRelation(
            "orders", "raw_shop", "orders", ("total",), RUN, False, False, raw=True
        )
    }
    for restricted in (
        {"meta": {"sensitivity": "restricted"}},
        {"columns": {"total": {"config": {"meta": {"sensitivity": "restricted"}}}}},
    ):
        alias = {"schema": "raw_shop", "identifier": "orders", **restricted}
        manifest["sources"]["source.shop.alias.orders"] = alias
        assert not lookup("total")
        del manifest["sources"]["source.shop.alias.orders"]
    for denied in ("email", "details", "_dlt_id", "missing"):
        assert not lookup("total", denied)
    graph = Graph(
        (node for node in graph.nodes.values() if node.kind != "dataset"), graph.edges
    )
    assert not lookup("total")


def test_duckdb_raw_preview_reads_physical_tables_and_refuses_views(
    tmp_path: Path,
) -> None:
    build = tmp_path / "build.duckdb"
    with duckdb.connect(str(build)) as data:
        data.execute("create schema raw_shop")
        data.execute("create table raw_shop.orders as select 'paid' as status")
        data.execute(
            "create view raw_shop.orders_view as select * from raw_shop.orders"
        )
    warehouse = DuckdbWarehouse(build_path=build, marts=tmp_path / "marts")
    descriptor = {
        "schema": "raw_shop",
        "alias": "orders",
        "columns": ["status"],
        "mart": False,
        "raw": True,
    }
    assert warehouse._read_model_preview(descriptor, RUN) == [["paid"]]
    assert (
        warehouse._read_model_preview(descriptor | {"alias": "orders_view"}, RUN)
        is None
    )


def test_demo_profile_scope_is_wider_than_preview_without_exposing_private_fields() -> (
    None
):
    public_columns = tuple(f"field_{index:02d}" for index in range(14))
    physical_columns = (*public_columns, "address")
    schema = "raw_sample_ecommerce"
    raw = raw_table_id(schema, "orders")
    rogue = raw_table_id(schema, "substituted")
    graph = Graph(
        [
            Node(MODEL, "dbt_model", "staging", "orders", datasets=("sales",)),
            Node(
                "dataset:sales",
                "dataset",
                "semantic",
                "sales",
                attrs={"row_scoped": False},
            ),
            Node(raw, "raw_table", "raw", "orders", datasets=("sales",)),
            Node(rogue, "raw_table", "raw", "substituted", datasets=("sales",)),
            *(
                Node(dbt_column_id("orders", name), "dbt_column", "staging", name)
                for name in (*physical_columns, "undeclared")
            ),
            *(
                Node(raw_column_id(schema, "orders", name), "raw_column", "raw", name)
                for name in (*physical_columns, "_dlt_id", "undeclared")
            ),
            Node(
                raw_column_id(schema, "substituted", "total"),
                "raw_column",
                "raw",
                "total",
            ),
        ]
    )
    for name in (*physical_columns, "_dlt_id", "undeclared"):
        graph.add_edge(
            Edge(raw_column_id(schema, "orders", name), raw, "column", "contains")
        )
    graph.add_edge(
        Edge(raw_column_id(schema, "substituted", "total"), rogue, "column", "contains")
    )
    declarations = {
        name: ({"meta": {"pii": True}} if name == "address" else {})
        for name in physical_columns
    }
    manifest = {
        "metadata": {"project_name": "project"},
        "nodes": {
            "model.project.orders": {
                "name": "orders",
                "resource_type": "model",
                "package_name": "project",
                "config": {"materialized": "view", "tags": ["template:ecommerce"]},
                "schema": "staging",
                "alias": "orders",
                "relation_name": "staging.orders",
                "columns": declarations,
            }
        },
        "sources": {
            "source.project.sample_ecommerce.orders": {
                "source_name": "sample_ecommerce",
                "schema": schema,
                "identifier": "orders",
                "columns": {**declarations, "_dlt_id": {}},
            },
        },
    }
    physical = {
        "nodes": {
            "model.project.orders": {
                "columns": {
                    name: {"name": name} for name in (*physical_columns, "undeclared")
                }
            }
        }
    }
    scopes = {MODEL: ("sales",)}
    bindings = demo_profile_relations(
        manifest,
        physical,
        graph,
        scopes,
        RUN,
        stable_build=True,
        stable_raw=True,
        marts=(),
    )
    assert set(bindings) == {MODEL, raw}
    assert all(
        binding.relation.columns == public_columns for binding in bindings.values()
    )
    assert bindings[raw].relation.raw
    assert MODEL not in demo_profile_relations(
        manifest,
        physical,
        graph,
        scopes,
        RUN,
        stable_build=True,
        stable_raw=False,
        marts=(),
    )
    assert all(binding.relation.full_profile for binding in bindings.values())
    assert not demo_profile_relations(
        manifest,
        physical,
        graph,
        scopes,
        RUN,
        stable_build=False,
        stable_raw=False,
        marts=(),
    )
