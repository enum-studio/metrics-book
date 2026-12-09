"""Model source publication keeps compiled text confined to reviewed inputs."""

from collections.abc import Iterable
from typing import Any

import pytest
from runner_support import quoted_scope

from metrics_book_runner.catalog import model_sql
from metrics_book_runner.catalog.dbt import DbtTest
from metrics_book_runner.catalog.graph import Edge, Graph, Kind, Node
from metrics_book_runner.catalog.model_authority import (
    model_dataset_scope,
    physical_model_dataset_scope,
    scope_fits_column,
    scope_text_bytes,
    scopes_of_tested_models,
    scopes_of_tests,
)
from metrics_book_runner.catalog.model_sql import model_sql_publication
from metrics_book_runner.warehouses import dbt_target_database

MODEL = "model.project.orders"
SOURCE = "source.project.raw.orders"
NODE = "dbt_model:orders"
# The warehouse's own database, dbt's target, where every node of a trusted
# test must be.
DATABASE = "analytics"
RAW = "select id from {{ source('raw', 'orders') }}"
COMPILED = 'select id from "raw"."orders"'


def artifact(raw: str = RAW, compiled: str = COMPILED) -> dict:
    return {
        "metadata": {"project_name": "project", "adapter_type": "duckdb"},
        "nodes": {
            MODEL: {
                "resource_type": "model",
                "package_name": "project",
                "name": "orders",
                "original_file_path": "models/orders.sql",
                "database": DATABASE,
                "relation_name": '"mart"."orders"',
                "depends_on": {"nodes": [SOURCE]},
                "meta": {"publish_compiled_sql": True},
                "raw_code": raw,
                "compiled_code": compiled,
            }
        },
        "sources": {
            SOURCE: {
                "schema": "raw",
                "identifier": "orders",
                "source_name": "raw",
                "name": "orders",
                "database": DATABASE,
                "relation_name": '"raw"."orders"',
            }
        },
    }


def test_scope_requires_all_manifest_dependencies() -> None:
    manifest = artifact()
    base = "raw_table:raw.orders"
    model = Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",))
    raw = Node(base, "raw_table", "raw", "orders", datasets=("raw_visible",))
    edge = Edge(NODE, base, "table", "depends_on")
    second = "model.project.order_summary"
    summary = "dbt_model:order_summary"
    manifest["nodes"][second] = manifest["nodes"][MODEL] | {
        "name": "order_summary",
        "depends_on": {"nodes": [MODEL]},
        "raw_code": "select id from {{ ref('orders') }}",
        "compiled_code": 'select id from "mart"."orders"',
    }
    query = Node(summary, "dbt_model", "mart", "order_summary", datasets=("report",))
    chain = Edge(summary, NODE, "table", "depends_on")
    graph = Graph([model, raw, query], [edge, chain])
    assert model_dataset_scope(manifest, graph) == {
        NODE: ("raw_visible", "sales"),
        summary: ("raw_visible", "report", "sales"),
    }
    assert physical_model_dataset_scope(manifest, graph, "postgres")[summary] == (
        "raw_visible",
        "report",
        "sales",
    )
    manifest["nodes"][MODEL]["raw_code"] = "select id from unknown"
    manifest["nodes"][MODEL]["compiled_code"] = "select id from unknown"
    assert not physical_model_dataset_scope(manifest, graph, "postgres")
    assert not model_dataset_scope(manifest, Graph([model, raw, query], [chain]))
    manifest["nodes"][MODEL]["depends_on"]["nodes"].append("model.external.orders")
    assert not model_dataset_scope(manifest, graph)


SCOPED = 'select o.id from "raw"."orders" as o'
PROVED = [
    ("duckdb", SCOPED),
    # A CTE that reads only the bound source is no other relation.
    (
        "duckdb",
        'with b as (select id from "raw"."orders") '
        'select id from "raw"."orders" semi join b using (id)',
    ),
    ("postgres", 'with b as (select id from "raw"."orders") select id from b'),
]
UNPROVED = [
    # A table function reads what the proof cannot see, harmless or not.
    ("duckdb", f"{SCOPED} cross join generate_series(1, 3) as g(n)"),
    ("duckdb", f"{SCOPED} cross join range(3) as g(n)"),
    ("duckdb", f"{SCOPED} cross join query_table('hr.salaries')"),
    ("postgres", f"{SCOPED} cross join generate_series(1, 2) as g(n)"),
    # A function that runs SQL from a string, in a scalar position.
    (
        "postgres",
        f"select o.id, query_to_xml('select 1', true, false, '') {SCOPED[16:]}",
    ),
    ("postgres", 'select (ts_stat(\'select 1\')).word from "raw"."orders" as o'),
    # A CTE of another scope does not shadow this scope's unqualified name.
    (
        "duckdb",
        f"{SCOPED} where exists (select 1 from pay) "
        "and o.id in (with pay as (select 1 as id) select id from pay)",
    ),
    # A semi or anti join to a relation the manifest does not bind.
    ("duckdb", f"{SCOPED} semi join other on other.id = o.id"),
    ("duckdb", f"{SCOPED} anti join other on other.id = o.id"),
]


@pytest.mark.parametrize(("dialect", "sql"), PROVED + UNPROVED)
def test_the_physical_proof_treats_table_functions_and_cte_shadowing_as_unproved(
    dialect: str, sql: str
) -> None:
    manifest = artifact(sql, sql)
    manifest["metadata"]["adapter_type"] = dialect
    base = "raw_table:raw.orders"
    graph = Graph(
        [
            Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
            Node(base, "raw_table", "raw", "orders", datasets=("raw_visible",)),
        ],
        [Edge(NODE, base, "table", "depends_on")],
    )

    scope = physical_model_dataset_scope(manifest, graph, dialect)

    assert (NODE in scope) == ((dialect, sql) in PROVED)
    if NODE in scope:
        assert scope[NODE] == ("raw_visible", "sales")


def test_scope_leaves_out_a_model_with_a_hidden_ancestor() -> None:
    """The api answers its tests at no_scope: the scope cannot be named."""
    manifest = artifact()
    base = "raw_table:raw.orders"
    second = "model.project.order_summary"
    summary = "dbt_model:order_summary"
    manifest["nodes"][second] = manifest["nodes"][MODEL] | {
        "name": "order_summary",
        "depends_on": {"nodes": [MODEL]},
    }
    raw = Node(base, "raw_table", "raw", "orders", datasets=("raw_visible",))
    query = Node(summary, "dbt_model", "mart", "order_summary", datasets=("report",))
    edges = [
        Edge(NODE, base, "table", "depends_on"),
        Edge(summary, NODE, "table", "depends_on"),
    ]
    visible = Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",))
    assert summary in model_dataset_scope(manifest, Graph([visible, raw, query], edges))
    hidden = Node(
        NODE, "dbt_model", "mart", "orders", attrs={"hidden": True}, datasets=("sales",)
    )
    assert model_dataset_scope(manifest, Graph([hidden, raw, query], edges)) == {}


def test_every_tested_model_with_a_scope_gets_it_for_its_tests() -> None:
    """Previews are opt-in; the test scope is not."""

    def test(model: str) -> DbtTest:
        return DbtTest(
            id=f"test.project.not_null_{model}_id.1",
            model_id=f"dbt_model:{model}",
            column_name="id",
            test_name="not_null",
            namespace=None,
            kind="generic",
            severity="error",
            arguments={},
        )

    scopes = {
        "dbt_model:orders": ("raw_visible", "sales"),
        "dbt_model:order_summary": ("raw_visible", "report", "sales"),
    }
    # An untested model gets none, and a tested model whose scope could not
    # be named (hidden_parent) gets none either.
    assert scopes_of_tested_models(
        scopes, [test("orders"), test("orders"), test("hidden_parent")]
    ) == {"dbt_model:orders": ("raw_visible", "sales")}
    assert scopes_of_tested_models(scopes, []) == {}


def test_a_scope_the_table_would_refuse_is_left_out_not_fatal() -> None:
    """catalog_model_test_scope holds 1 to 128 datasets in 8192 bytes; a
    larger scope leaves its model at no_scope instead of failing the sync."""

    def tested(model: str) -> DbtTest:
        return DbtTest(
            id=f"test.project.not_null_{model}_id.1",
            model_id=f"dbt_model:{model}",
            column_name="id",
            test_name="not_null",
            namespace=None,
            kind="generic",
            severity="error",
            arguments={},
        )

    # 128 datasets of 60 bytes, 8064 bytes as counted; test_store.py stores
    # it.
    widest = tuple(f"{index:03}{'x' * 57}" for index in range(128))
    scopes = {
        "dbt_model:orders": ("sales",),
        "dbt_model:widest": widest,
        "dbt_model:many": (*widest, "d128"),
        "dbt_model:long": tuple(f"{index:02}{'x' * 200}" for index in range(41)),
    }
    assert scopes_of_tested_models(
        scopes, [tested(model.removeprefix("dbt_model:")) for model in scopes]
    ) == {"dbt_model:orders": ("sales",), "dbt_model:widest": widest}


def test_a_scope_is_measured_as_postgres_writes_its_text_form() -> None:
    assert scope_text_bytes(("a b", '"', "", "null", "plain")) == len(
        r'{"a b","\"","","null",plain}'
    )
    assert scope_text_bytes(("é y",)) == len('{"é y"}'.encode())
    assert scope_text_bytes(("sales",)) == len("{sales}")
    # At the limit with quoted names; one byte more is refused.
    assert scope_fits_column(quoted_scope(8192))
    assert not scope_fits_column(quoted_scope(8193))


def test_private_compiled_requires_opt_in_and_literal_compilation() -> None:
    base = "raw_table:raw.orders"
    graph = Graph(
        [
            Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
            Node(base, "raw_table", "raw", "orders", datasets=("sales",)),
        ],
        [Edge(NODE, base, "table", "depends_on")],
    )
    scope = {NODE: ("sales",)}

    def publish(manifest: dict, *, enabled: bool = True, compiled: bool = True) -> dict:
        return model_sql_publication(
            manifest,
            scope,
            physical_model_dataset_scope(manifest, graph, "postgres"),
            str,
            enabled=enabled,
            public_demo=False,
            private_compiled=compiled,
        )

    assert not publish(artifact(), enabled=False)
    raw_only = publish(artifact(), compiled=False)[NODE]
    assert raw_only.raw_code == RAW and raw_only.compiled_code is None
    known = publish(artifact())[NODE]
    assert known.compiled_reviewed and known.compiled_code == COMPILED
    no_meta = artifact()
    no_meta["nodes"][MODEL]["meta"] = {}
    assert publish(no_meta)[NODE].compiled_code is None
    no_source_name = artifact()
    del no_source_name["sources"][SOURCE]["source_name"]
    assert not publish(no_source_name)
    dynamic = artifact("select '{{ env_var(\"demo\") }}'", "select 'sample'")
    assert not publish(dynamic)
    other_relation = artifact("select id from other", "select id from other")
    assert not publish(other_relation)


def test_demo_preserves_exact_bytes_and_refuses_unbounded_or_redacted_text() -> None:
    def publish(manifest: dict) -> dict:
        return model_sql_publication(
            manifest,
            {NODE: ("sales",)},
            {},
            lambda text: text.replace("demo_redaction_sentinel", "[redacted]"),
            enabled=False,
            public_demo=True,
            private_compiled=False,
        )

    raw = "select {{ var('amount') }}"
    compiled = "select 1\n"
    model = publish(artifact(raw, compiled))[NODE]
    assert (
        model.public_demo and model.raw_code == raw and model.compiled_code == compiled
    )
    assert not publish(artifact("x" * 65_537, "select 'demo_redaction_sentinel'"))


def dbt_macros(*tests: str, package: str = "dbt") -> dict[str, Any]:
    """The manifest macros of generic tests, as dbt names them."""
    return {
        f"macro.{package}.test_{name}": {
            "name": f"test_{name}",
            "package_name": package,
        }
        for name in tests
    }


def generic_test(
    manifest: dict[str, Any],
    key: str,
    name: str,
    depends: Iterable[str],
    *,
    namespace: str | None = None,
    package: str = "dbt",
    arguments: dict[str, Any] | None = None,
    kwargs: dict[str, Any] | None = None,
    column: str | None = "id",
) -> DbtTest:
    """A generic test attached to orders, as the manifest holds it and as
    the catalog reads it: dbt's test macro is the one it depends on, with
    dbt's default config. kwargs are the manifest's test_metadata.kwargs,
    before the catalog turns ref() and source() into names; column is the
    top-level column_name. model is what dbt writes for a test of orders."""
    kwargs = {
        "column_name": "id",
        "model": "{{ get_where_subquery(ref('orders')) }}",
        **(kwargs or {}),
    }
    manifest["nodes"][f"test.project.{key}"] = {
        "resource_type": "test",
        "column_name": column,
        "config": {
            "where": None,
            "fail_calc": "count(*)",
            "severity": "ERROR",
            "materialized": "test",
            "limit": None,
            "store_failures": None,
        },
        "test_metadata": {
            "name": name,
            "namespace": namespace,
            "kwargs": kwargs,
        },
        "depends_on": {
            "nodes": list(depends),
            "macros": [f"macro.{package}.test_{name}", "macro.dbt.get_where_subquery"],
        },
    }
    argument = kwargs.get("column_name")
    return DbtTest(
        id=f"test.project.{key}",
        model_id=NODE,
        column_name=column,
        test_name=name,
        namespace=namespace,
        kind="generic",
        severity="error",
        arguments=arguments or {},
        column_argument=argument if isinstance(argument, str) else None,
    )


def columns(table: str, *names: str, **attrs: dict[str, object]) -> list[Any]:
    """Catalog column nodes of a model or raw table and the edges that
    attach them, each with the attrs given under its name."""
    kind: Kind = "dbt_column" if table.startswith("dbt_model:") else "raw_column"
    prefix = table.replace("dbt_model:", "dbt_column:").replace(
        "raw_table:", "raw_column:"
    )
    found: list[Any] = []
    for name in (*names, *attrs):
        node = f"{prefix}.{name}"
        found.append(Node(node, kind, "mart", name, attrs=attrs.get(name, {})))
        found.append(Edge(node, table, "column", "contains"))
    return found


def with_columns(graph: Graph, *added: list[Any]) -> Graph:
    """graph with the column nodes and edges added."""
    items = [item for group in added for item in group]
    return Graph(
        [*graph.nodes.values(), *(item for item in items if isinstance(item, Node))],
        [*graph.edges, *(item for item in items if isinstance(item, Edge))],
    )


def test_a_test_scope_covers_every_dependency_of_the_test() -> None:
    """A relationships test reads its target too, so its scope is the union
    of every manifest dependency's: each model's whole scope and each
    source's datasets. One dependency that cannot be named leaves the test
    without a scope, and the api shows it at status."""
    manifest = artifact()
    base = "raw_table:raw.orders"
    people = "raw_table:raw.people"
    customers = "model.project.customers"
    manifest["nodes"][customers] = manifest["nodes"][MODEL] | {
        "name": "customers",
        "columns": {"id": {"name": "id"}},
    }
    manifest["sources"]["source.project.raw.people"] = manifest["sources"][SOURCE] | {
        "identifier": "people",
        "name": "people",
        "columns": {"id": {"name": "id"}},
    }
    edges = [
        Edge(NODE, base, "table", "depends_on"),
        Edge("dbt_model:customers", base, "table", "depends_on"),
    ]

    def graph(customer_attrs: dict, people_attrs: dict, hr: tuple) -> Graph:
        return with_columns(
            Graph(
                [
                    Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
                    Node(
                        "dbt_model:customers",
                        "dbt_model",
                        "mart",
                        "customers",
                        attrs=customer_attrs,
                        datasets=("crm",),
                    ),
                    Node(base, "raw_table", "raw", "orders", datasets=("raw_visible",)),
                    Node(
                        people,
                        "raw_table",
                        "raw",
                        "people",
                        attrs=people_attrs,
                        datasets=hr,
                    ),
                ],
                edges,
            ),
            columns(NODE, "id"),
            columns("dbt_model:customers", "id"),
            columns(people, "id"),
        )

    manifest["macros"] = dbt_macros("relationships", "not_null")

    def test(name: str, to: str, *depends: str) -> DbtTest:
        return generic_test(
            manifest,
            name,
            "relationships",
            depends,
            kwargs={"to": to, "field": "id"},
        )

    customers_ref = "ref('customers')"
    tests = [
        generic_test(manifest, "not_null", "not_null", [MODEL]),
        test("to_customers", customers_ref, customers, MODEL),
        test("to_source", "source('raw','people')", "source.project.raw.people", MODEL),
        test("to_unknown", "ref('gone')", "model.project.gone", MODEL),
        test("to_external", customers_ref, "model.other.customers", MODEL),
        test("without_model", customers_ref, customers),
        test("nothing", customers_ref),
    ]

    def scoped(graph: Graph) -> dict[str, tuple[str, ...]]:
        found = scopes_of_tests(
            manifest,
            graph,
            model_dataset_scope(manifest, graph),
            tests,
            target=DATABASE,
        )
        return {key: trusted.datasets for key, trusted in found.items()}

    assert scoped(graph({}, {}, ("hr",))) == {
        "test.project.not_null": ("raw_visible", "sales"),
        "test.project.to_customers": ("crm", "raw_visible", "sales"),
        "test.project.to_source": ("hr", "raw_visible", "sales"),
    }
    # A hidden source, or one in no dataset, cannot be named.
    assert "test.project.to_source" not in scoped(graph({}, {"hidden": True}, ("hr",)))
    assert "test.project.to_source" not in scoped(graph({}, {}, ()))
    # Nor can a target model without a scope of its own.
    assert "test.project.to_customers" not in scoped(
        graph({"hidden": True}, {}, ("hr",))
    )
    # A scope catalog_dbt_test would refuse leaves the test without one.
    wide = tuple(f"d{index:03}" for index in range(128))
    assert "test.project.to_source" not in scoped(graph({}, {}, wide))


def test_a_test_scope_needs_a_read_set_its_arguments_name() -> None:
    """Only a generic test whose macro reads nothing but the fields its
    arguments name gets a scope: dbt's own four, from package dbt, with no
    other package's macro of their name. A project generic test can join any
    column, so it has none and the api shows it at status, and so has a test
    whose arguments name a private column of a source it reads."""
    manifest = artifact()
    people = "source.project.crm.people"
    manifest["sources"][people] = {
        "schema": "raw",
        "identifier": "people",
        "source_name": "crm",
        "name": "people",
        "database": DATABASE,
        "relation_name": '"raw"."people"',
        "columns": {
            "person_id": {"name": "person_id", "meta": {}},
            "Phone": {"name": "Phone", "meta": {"pii": True}},
            "salary": {
                "name": "salary",
                "meta": {},
                "config": {"meta": {"sensitivity": "restricted"}},
            },
        },
    }
    graph = with_columns(
        Graph(
            [
                Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
                Node(
                    "raw_table:raw.orders",
                    "raw_table",
                    "raw",
                    "orders",
                    datasets=("r",),
                ),
                Node(
                    "raw_table:raw.people",
                    "raw_table",
                    "raw",
                    "people",
                    datasets=("r",),
                ),
            ],
            [Edge(NODE, "raw_table:raw.orders", "table", "depends_on")],
        ),
        columns(NODE, "id"),
        # Phone and salary are private only in their manifest declaration.
        columns("raw_table:raw.people", "person_id", "Phone", "salary"),
    )
    manifest["macros"] = {
        **dbt_macros("not_null", "unique", "accepted_values", "relationships"),
        **dbt_macros("no_orphan_contact", package="project"),
        **dbt_macros("is_empty", package="dbt_project_evaluator"),
        **dbt_macros("accepted_range", package="dbt_utils"),
    }

    def to_people(key: str, field: str) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [people, MODEL],
            arguments={"to": "raw_table:raw.people", "field": field},
            kwargs={"to": "source('crm', 'people')", "field": field},
        )

    tests = [
        generic_test(manifest, "not_null", "not_null", [MODEL]),
        generic_test(manifest, "unique", "unique", [MODEL]),
        generic_test(
            manifest,
            "no_orphan_contact",
            "no_orphan_contact",
            [MODEL],
            package="project",
        ),
        generic_test(
            manifest, "is_empty", "is_empty", [MODEL], package="dbt_project_evaluator"
        ),
        generic_test(
            manifest,
            "accepted_range",
            "accepted_range",
            [MODEL],
            namespace="dbt_utils",
            package="dbt_utils",
        ),
        to_people("to_person_id", "person_id"),
        to_people("to_phone", "phone"),
        to_people("to_salary", "salary"),
    ]

    def scoped() -> set[str]:
        found = scopes_of_tests(
            manifest,
            graph,
            model_dataset_scope(manifest, graph),
            tests,
            target=DATABASE,
        )
        return {key.removeprefix("test.project.") for key in found}

    assert scoped() == {"not_null", "unique", "to_person_id"}

    # A project macro of a built-in's name, or of its dispatched name,
    # overrides dbt's, so its read set is the project's.
    for override in ("test_unique", "default__test_unique", "duckdb__test_unique"):
        manifest["macros"][f"macro.project.{override}"] = {
            "name": override,
            "package_name": "project",
        }
        assert scoped() == {"not_null", "to_person_id"}, override
        del manifest["macros"][f"macro.project.{override}"]
    # A built-in that runs another package's macro is not dbt's.
    manifest["nodes"]["test.project.unique"]["depends_on"]["macros"].append(
        "macro.project.helper"
    )
    assert scoped() == {"not_null", "to_person_id"}
    # A manifest without its macros proves nothing.
    del manifest["macros"]
    assert scoped() == set()


def read_set_case() -> tuple[dict[str, Any], Graph, str]:
    """orders, a customers model with a declared id column, and dbt's
    macros: a manifest where a plain built-in test gets a scope."""
    manifest = artifact()
    customers = "model.project.customers"
    manifest["nodes"][customers] = manifest["nodes"][MODEL] | {
        "name": "customers",
        "columns": {"Id": {"name": "Id"}},
    }
    manifest["macros"] = dbt_macros(
        "not_null", "unique", "accepted_values", "relationships"
    ) | {
        "macro.dbt.get_where_subquery": {
            "name": "get_where_subquery",
            "package_name": "dbt",
        },
        "macro.dbt.default__get_where_subquery": {
            "name": "default__get_where_subquery",
            "package_name": "dbt",
        },
    }
    base = "raw_table:raw.orders"
    graph = with_columns(
        Graph(
            [
                Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
                Node(
                    "dbt_model:customers",
                    "dbt_model",
                    "mart",
                    "customers",
                    datasets=("crm",),
                ),
                Node(base, "raw_table", "raw", "orders", datasets=("r",)),
            ],
            [
                Edge(NODE, base, "table", "depends_on"),
                Edge("dbt_model:customers", base, "table", "depends_on"),
            ],
        ),
        columns(NODE, "id", "status", email={"pii": True}, secret={"hidden": True}),
        columns("dbt_model:customers", "Id", phone={"pii": True}),
    )
    return manifest, graph, customers


def scoped_ids(
    manifest: dict[str, Any],
    graph: Graph,
    tests: list[DbtTest],
    target: str | None = DATABASE,
) -> set[str]:
    found = scopes_of_tests(
        manifest, graph, model_dataset_scope(manifest, graph), tests, target=target
    )
    return {key.removeprefix("test.project.") for key in found}


def test_a_test_with_a_where_config_has_no_scope() -> None:
    """A where config filters the rows the test counts by any predicate, a
    masked column's included, so its failure count is that predicate's. A
    project-wide +where reaches the node config the same way."""
    manifest, graph, _ = read_set_case()
    tests = [
        generic_test(manifest, "plain", "not_null", [MODEL]),
        generic_test(manifest, "blank", "not_null", [MODEL]),
        generic_test(manifest, "filtered", "not_null", [MODEL]),
        generic_test(manifest, "project_wide", "unique", [MODEL]),
    ]
    manifest["nodes"]["test.project.blank"]["config"]["where"] = ""
    manifest["nodes"]["test.project.filtered"]["config"]["where"] = (
        "email ilike '%@x.com'"
    )
    manifest["nodes"]["test.project.project_wide"]["config"]["where"] = " "
    assert scoped_ids(manifest, graph, tests) == {"plain", "blank"}


def test_a_test_with_another_fail_calc_has_no_scope() -> None:
    """fail_calc replaces count(*) with any expression over the failing
    rows, so the count shown could be a sum of a masked column."""
    manifest, graph, _ = read_set_case()
    tests = [
        generic_test(manifest, "counted", "not_null", [MODEL]),
        generic_test(manifest, "summed", "not_null", [MODEL]),
        generic_test(manifest, "unset", "not_null", [MODEL]),
    ]
    manifest["nodes"]["test.project.summed"]["config"]["fail_calc"] = "sum(salary)"
    del manifest["nodes"]["test.project.unset"]["config"]["fail_calc"]
    assert scoped_ids(manifest, graph, tests) == {"counted"}


def test_accepted_values_without_quoting_has_no_scope() -> None:
    """quote: false writes each value into the SQL as it is, so a value can
    be an expression over any column."""
    manifest, graph, _ = read_set_case()

    def accepted(key: str, **quote: object) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "accepted_values",
            [MODEL],
            kwargs={"values": ["a"], **quote},
        )

    tests = [
        accepted("default"),
        accepted("quoted", quote=True),
        accepted("unquoted", quote=False),
        accepted("spelled", quote="true"),
    ]
    assert scoped_ids(manifest, graph, tests) == {"default", "quoted"}


def test_accepted_values_trusts_only_values_its_quotes_contain() -> None:
    """Pinned dbt-adapters renders each value as '{{ value }}' with no
    escaping, so a value with a quote ends the literal and the rest is SQL
    over any table; on BigQuery and Snowflake a backslash escapes the closing
    quote. Only text, integers and floats with neither, and no control
    character, keep the read set to the column."""
    manifest, graph, _ = read_set_case()
    cases: dict[str, object] = {
        "plain": ["a", "b c", 1, 2.5, "é"],
        "quote": ["a') or (select count(*) from private) > ('0"],
        "backslash": ["a\\"],
        "newline": ["a\nb"],
        "nul": ["a\x00"],
        "delete": ["a\x7f"],
        "boolean": [True],
        "null": [None],
        "nested": [["a"]],
        "mapping": [{"a": 1}],
        "not_a_list": "a",
        "missing": None,
        # dbt-core renders test kwargs again at compile time, list entries
        # included, and wraps an implicit var(), ref() or env_var() call in
        # {{ }}, so the manifest text is not the literal the SQL gets.
        "jinja_format": [
            '{{ "%c"|format(39) }}) or (select count(*) from private)'
            ' > ({{ "%c"|format(39) }}0'
        ],
        "implicit_var": ['var("evil")'],
        "braced_var": ['{{ var("evil") }}'],
        "jinja_statement": ["{% set x = 1 %}a"],
        "implicit_env_var": ["env_var('SECRET')"],
    }
    tests = []
    for key, values in cases.items():
        kwargs: dict[str, object] = {} if values is None else {"values": values}
        tests.append(
            generic_test(manifest, key, "accepted_values", [MODEL], kwargs=kwargs)
        )
    assert scoped_ids(manifest, graph, tests) == {"plain"}


def test_a_built_in_trusts_only_the_arguments_its_macro_takes() -> None:
    """Pinned dbt-core's built-ins take model and column_name, and
    accepted_values also values and quote, relationships also to and field
    (tests/generic/builtin.sql). dbt renders every test kwarg again at
    compile time, so an argument it does not know, or a known one holding
    Jinja, is SQL the manifest does not show."""
    manifest, graph, _ = read_set_case()
    graph = with_columns(graph, columns(NODE, "{{ 'id' }}"))
    tests = [
        generic_test(manifest, "plain", "not_null", [MODEL]),
        generic_test(manifest, "unknown", "not_null", [MODEL], kwargs={"extra": "x"}),
        generic_test(
            manifest, "unknown_on_unique", "unique", [MODEL], kwargs={"where": "1"}
        ),
        generic_test(
            manifest,
            "unknown_on_accepted_values",
            "accepted_values",
            [MODEL],
            kwargs={"values": ["a"], "field": "id"},
        ),
        generic_test(
            manifest,
            "other_model",
            "not_null",
            [MODEL],
            kwargs={"model": "{{ get_where_subquery(ref('customers')) }}"},
        ),
        generic_test(
            manifest,
            "jinja_model",
            "not_null",
            [MODEL],
            kwargs={"model": "{{ var('evil') }}"},
        ),
        generic_test(
            manifest,
            "jinja_column",
            "not_null",
            [MODEL],
            kwargs={"column_name": "{{ 'id' }}"},
            column=None,
        ),
        generic_test(manifest, "no_model", "not_null", [MODEL]),
    ]
    kwargs = manifest["nodes"]["test.project.no_model"]["test_metadata"]["kwargs"]
    del kwargs["model"]
    assert scoped_ids(manifest, graph, tests) == {"plain"}


def test_a_relationship_field_with_jinja_takes_the_scope() -> None:
    """dbt renders relationships' field at compile time and writes it into
    the SQL, so Jinja in it, or an implicit call dbt wraps in {{ }}, reads
    what the manifest does not show, even when the catalog holds a column
    spelled as the text."""
    manifest, graph, customers = read_set_case()
    braced, statement, call = "{{ 'Id' }}", "{% if 1 %}Id{% endif %}", "var('f')"
    graph = with_columns(graph, columns("dbt_model:customers", braced, statement, call))

    def field(key: str, spelled: str, to: str = "ref('customers')") -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [customers, MODEL],
            kwargs={"to": to, "field": spelled},
        )

    tests = [
        field("plain", "id"),
        field("braced", braced),
        field("statement", statement),
        field("implicit_var", call),
        field("braced_ref_argument", "id", "ref('customers', v={{ 1 }})"),
    ]
    assert scoped_ids(manifest, graph, tests) == {"plain"}


# A column name that is SQL. dbt never renders column_name, and not_null,
# unique and accepted_values write it into the query as it is, as
# relationships does its field, so this not_null test's failure count is the
# row count of another table.
SQL_COLUMN = "id <= (select count(*) from secret) or id is null and id"


def test_a_column_name_that_is_sql_takes_the_scope() -> None:
    """The catalog keeps any column name the warehouse has, so matching a
    catalog column proves nothing about the text. Only a simple ASCII
    identifier is trusted, as the column a test is on, as its column_name
    kwarg and as a relationships field; a quoted or non-identifier column
    stays opaque."""
    manifest, graph, customers = read_set_case()
    # A sharp s folds to "ss", a catalog column, but is no ASCII identifier.
    quoted, folded = '"Id"', "\u00df"
    graph = with_columns(
        graph,
        columns(NODE, SQL_COLUMN, quoted, "Order_2", "ss"),
        columns("dbt_model:customers", SQL_COLUMN),
    )
    tests = [
        generic_test(manifest, "plain", "not_null", [MODEL]),
        generic_test(
            manifest,
            "underscored",
            "unique",
            [MODEL],
            kwargs={"column_name": "Order_2"},
            column="Order_2",
        ),
        generic_test(
            manifest,
            "sql_column",
            "not_null",
            [MODEL],
            kwargs={"column_name": SQL_COLUMN},
            column=SQL_COLUMN,
        ),
        generic_test(
            manifest,
            "sql_kwarg",
            "not_null",
            [MODEL],
            kwargs={"column_name": SQL_COLUMN},
            column=None,
        ),
        generic_test(
            manifest,
            "quoted",
            "unique",
            [MODEL],
            kwargs={"column_name": quoted},
            column=quoted,
        ),
        generic_test(
            manifest,
            "not_ascii",
            "not_null",
            [MODEL],
            kwargs={"column_name": folded},
            column=folded,
        ),
        generic_test(
            manifest,
            "sql_field",
            "relationships",
            [customers, MODEL],
            kwargs={"to": "ref('customers')", "field": SQL_COLUMN},
        ),
    ]
    assert scoped_ids(manifest, graph, tests) == {"plain", "underscored"}


def test_a_ref_keyword_argument_must_be_a_literal_version() -> None:
    """dbt renders a relationships `to` as Jinja, so a ref() keyword
    argument is an expression. Only v=<digits> and version='<digits or
    identifier>' are literals; anything else stays opaque."""
    manifest, graph, customers = read_set_case()

    def to(key: str, target: str) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [customers, MODEL],
            kwargs={"to": target, "field": "id"},
        )

    tests = [
        to("plain", "ref('customers')"),
        to("v", "ref('customers', v=2)"),
        to("version", "ref('customers', version='v2')"),
        to("expression", "ref('customers', v=x ~ y)"),
        to("name", "ref('customers', v=secret)"),
        to("unquoted_version", "ref('customers', version=x)"),
        to("other_keyword", "ref('customers', w=2)"),
    ]
    assert scoped_ids(manifest, graph, tests) == {"plain", "v", "version"}


LITERAL_VERSIONS = ("2", "'2'", '"2"', "'v2'", '"v2"', "'2_a'")


@pytest.mark.parametrize("alias", ["v", "version"])
def test_both_ref_version_aliases_take_the_same_literals(alias: str) -> None:
    """dbt takes v= and version= alike. Under either, an unquoted integer
    and a single- or double-quoted string of digits or simple identifier
    characters are literals; anything else, a mismatched quote included,
    stays opaque."""
    manifest, graph, customers = read_set_case()

    def to(key: str, version: str) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [customers, MODEL],
            kwargs={"to": f"ref('customers', {alias}={version})", "field": "id"},
        )

    literal = {f"literal_{index}" for index in range(len(LITERAL_VERSIONS))}
    tests = [to(f"literal_{index}", v) for index, v in enumerate(LITERAL_VERSIONS)]
    for key, version in (
        ("name", "x"),
        ("expression", "x ~ y"),
        ("negative", "-1"),
        ("decimal", "2.0"),
        ("mismatched", "'2\""),
        ("dashed", "'v-2'"),
        ("dotted", "'v.2'"),
        ("spaced", "'v 2'"),
        ("empty", "''"),
        ("unicode_digit", "'٢'"),
    ):
        tests.append(to(key, version))
    assert scoped_ids(manifest, graph, tests) == literal


# Relation names that are SQL. dbt renders {{ model }} and a relationships
# `to` as the node's relation: a part with quoting off goes in as written, and
# a quoted part is wrapped in double quotes without escaping. So a source's
# database, or a model's database, schema or alias, can read a table outside
# depends_on, one bit per test.
QUOTED_BREAKOUT = (
    '"probe"."raw"."orders" where exists '
    '(select 1 from "probe"."main"."secret" where v > 2) --"."raw"."orders"'
)
QUOTING_OFF = "(select 1 as one from probe.main.secret where v > 2) t, probe.raw.orders"


def test_a_relation_name_that_is_sql_takes_the_scope() -> None:
    """Every dependency's relation_name, sources and models alike, must be at
    most three parts, each a simple identifier or a quoted part with no
    quote, backtick, backslash or control character. Both payloads stay
    opaque on a source, on a relationships target model's alias and on the
    tested model's own; a missing relation_name stays opaque too."""
    manifest, graph, customers = read_set_case()
    graph = with_columns(graph, columns("raw_table:raw.orders", "id"))
    tests = [
        generic_test(
            manifest,
            "to_source",
            "relationships",
            [SOURCE, MODEL],
            kwargs={"to": "source('raw', 'orders')", "field": "id"},
        ),
        generic_test(
            manifest,
            "to_model",
            "relationships",
            [customers, MODEL],
            kwargs={"to": "ref('customers')", "field": "id"},
        ),
        generic_test(manifest, "own", "not_null", [MODEL]),
    ]
    everything = {"to_source", "to_model", "own"}
    assert scoped_ids(manifest, graph, tests) == everything
    for payload in (QUOTED_BREAKOUT, QUOTING_OFF, None):
        for key, node, opaque in (
            (SOURCE, manifest["sources"][SOURCE], {"to_source"}),
            (customers, manifest["nodes"][customers], {"to_model"}),
            (MODEL, manifest["nodes"][MODEL], everything),
        ):
            plain = node["relation_name"]
            node["relation_name"] = payload
            assert scoped_ids(manifest, graph, tests) == everything - opaque, (
                key,
                payload,
            )
            node["relation_name"] = plain


def test_a_plain_relation_name_keeps_the_scope() -> None:
    """A three-part quoted relation, as dbt-duckdb and dbt-postgres write
    it, a backtick-quoted one, as dbt-bigquery does, and an unquoted one
    keep a test trusted on their adapter; a fourth part, an empty quoted
    part, a backslash or a control character does not."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "own", "not_null", [MODEL])]
    for adapter, database, relation, trusted in (
        ("duckdb", "probe", '"probe"."mart"."orders"', True),
        ("duckdb", "my db", '"my db"."Mart"."orders.v2"', True),
        ("bigquery", "project-1", "`project-1`.`mart`.`orders`", True),
        ("duckdb", "probe", "probe.mart.orders", True),
        ("duckdb", "probe", "orders", True),
        ("duckdb", "a", '"a"."b"."c"."d"', False),
        ("duckdb", "probe", '"probe".""."orders"', False),
        ("duckdb", "probe", '"probe"."ma\\rt"."orders"', False),
        ("duckdb", "probe", '"probe"."mart"."orders\n"', False),
    ):
        manifest["metadata"]["adapter_type"] = adapter
        manifest["nodes"][MODEL]["database"] = database
        manifest["nodes"][MODEL]["relation_name"] = relation
        manifest["sources"][SOURCE]["database"] = database
        assert bool(scoped_ids(manifest, graph, tests, database)) is trusted, relation


# Each adapter quotes an identifier its own way (its Relation's
# quote_character): double quotes on duckdb, postgres, redshift and
# snowflake, backticks on bigquery, databricks and spark. A part quoted the
# other way is not the identifier dbt meant; on an adapter the rule does not
# know, only a plain name is.
DOUBLE_QUOTED = '"probe"."mart"."orders"'
BACKTICKED = "`probe`.`mart`.`orders`"


@pytest.mark.parametrize(
    ("adapter", "relation", "trusted"),
    [
        *(
            case
            for adapter in ("duckdb", "postgres", "redshift", "snowflake")
            for case in (
                (adapter, DOUBLE_QUOTED, True),
                (adapter, BACKTICKED, False),
            )
        ),
        ("bigquery", BACKTICKED, True),
        ("bigquery", "`project-1`.`mart`.`orders`", True),
        ("bigquery", DOUBLE_QUOTED, False),
        # BigQuery splits a quoted part at its dots into a path.
        ("bigquery", "`probe.mart.orders`", False),
        ("bigquery", "`probe`.`mart.secret`.`orders`", False),
        ("databricks", BACKTICKED, True),
        ("databricks", DOUBLE_QUOTED, False),
        ("spark", BACKTICKED, True),
        ("spark", DOUBLE_QUOTED, False),
        ("sqlserver", DOUBLE_QUOTED, False),
        ("sqlserver", BACKTICKED, False),
        ("sqlserver", "probe.mart.orders", True),
        ("DuckDB", DOUBLE_QUOTED, False),
        (None, DOUBLE_QUOTED, False),
        (None, BACKTICKED, False),
        (None, "probe.mart.orders", True),
    ],
)
def test_a_relation_is_quoted_the_way_its_adapter_quotes(
    adapter: str | None, relation: str, trusted: bool
) -> None:
    """The quoting a relation part may use follows metadata.adapter_type: a
    quoted part in another dialect, or any quoted part on an unknown or
    missing adapter, stays opaque."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "own", "not_null", [MODEL])]
    if adapter is None:
        del manifest["metadata"]["adapter_type"]
    else:
        manifest["metadata"]["adapter_type"] = adapter
    # The warehouse's database, so that only the quoting decides. Snowflake
    # resolves the plain target to uppercase, so its quoted part is too.
    if adapter == "snowflake":
        relation = relation.replace('"probe"', '"PROBE"')
    database = relation.split(".")[0].strip('"`')
    manifest["nodes"][MODEL]["database"] = database
    manifest["nodes"][MODEL]["relation_name"] = relation
    manifest["sources"][SOURCE]["database"] = database
    assert bool(scoped_ids(manifest, graph, tests, database)) is trusted


def database_case() -> tuple[dict[str, Any], Graph, str, list[DbtTest]]:
    """read_set_case with a test on orders, one to its source and one to
    customers: every node a test can read in another database."""
    manifest, graph, customers = read_set_case()
    graph = with_columns(graph, columns("raw_table:raw.orders", "id"))
    tests = [
        generic_test(
            manifest,
            "to_source",
            "relationships",
            [SOURCE, MODEL],
            kwargs={"to": "source('raw', 'orders')", "field": "id"},
        ),
        generic_test(
            manifest,
            "to_model",
            "relationships",
            [customers, MODEL],
            kwargs={"to": "ref('customers')", "field": "id"},
        ),
        generic_test(manifest, "own", "not_null", [MODEL]),
    ]
    return manifest, graph, customers, tests


def place(node: dict[str, Any], database: str | None, relation: str) -> None:
    node["database"] = database
    node["relation_name"] = relation


def test_a_dependency_in_another_database_takes_the_scope() -> None:
    """On BigQuery or Snowflake a source, or a model, can name another
    project's database, where a same-named table holds other rows. A test
    is trusted only when every dependency is in the warehouse's own
    database, the dbt target's, both in its database field and in the
    relation dbt renders. BigQuery compares project ids exactly."""
    manifest, graph, customers, tests = database_case()
    manifest["metadata"]["adapter_type"] = "bigquery"
    source = manifest["sources"][SOURCE]
    place(manifest["nodes"][MODEL], "shop-1", "`shop-1`.`mart`.`orders`")
    place(manifest["nodes"][customers], "shop-1", "`shop-1`.`mart`.`customers`")
    place(source, "shop-1", "`shop-1`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {
        "to_source",
        "to_model",
        "own",
    }
    # The same database spelled in other capitals is not the target's.
    place(source, "Shop-1", "`Shop-1`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_model", "own"}
    # A source in another project.
    place(source, "other-project", "`other-project`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_model", "own"}
    # A database field that disagrees with the relation dbt renders.
    place(source, "shop-1", "`other-project`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_model", "own"}
    place(source, "other-project", "`shop-1`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_model", "own"}
    # A source with no database.
    place(source, None, "`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_model", "own"}
    place(source, "shop-1", "`shop-1`.`raw`.`orders`")
    # A target model in another project.
    place(manifest["nodes"][customers], "other", "`other`.`mart`.`customers`")
    assert scoped_ids(manifest, graph, tests, "shop-1") == {"to_source", "own"}
    # Unicode folding would make these two one.
    place(manifest["nodes"][customers], "straße", "`straße`.`mart`.`customers`")
    place(manifest["nodes"][MODEL], "straße", "`straße`.`mart`.`orders`")
    place(source, "STRASSE", "`STRASSE`.`raw`.`orders`")
    assert scoped_ids(manifest, graph, tests, "straße") == {"to_model", "own"}
    # No target trusts nothing.
    assert scoped_ids(manifest, graph, tests, None) == set()


def test_a_tested_model_in_another_database_takes_the_scope() -> None:
    """A model with config(database='hr-project') reads from that project
    with every source it names there. The tested model's own database is no
    proof: every node, the tested model included, must be in the
    warehouse's target."""
    manifest, graph, customers, tests = database_case()
    manifest["metadata"]["adapter_type"] = "bigquery"
    for node, relation in (
        (manifest["nodes"][MODEL], "`hr-project`.`mart`.`orders`"),
        (manifest["nodes"][customers], "`hr-project`.`mart`.`customers`"),
        (manifest["sources"][SOURCE], "`hr-project`.`raw`.`orders`"),
    ):
        place(node, "hr-project", relation)
    assert scoped_ids(manifest, graph, tests, "shop-1") == set()
    assert scoped_ids(manifest, graph, tests, "hr-project") == {
        "to_source",
        "to_model",
        "own",
    }


def test_a_quoted_snowflake_database_is_case_sensitive() -> None:
    """Snowflake resolves an unquoted name to uppercase and takes a quoted
    one exactly, so "analytics" and ANALYTICS are two databases. The quote
    state of a relation's database part is kept and compared."""
    manifest, graph, customers, tests = database_case()
    manifest["metadata"]["adapter_type"] = "snowflake"
    source = manifest["sources"][SOURCE]
    place(manifest["nodes"][MODEL], "ANALYTICS", "ANALYTICS.mart.orders")
    place(manifest["nodes"][customers], "ANALYTICS", "ANALYTICS.mart.customers")
    place(source, "ANALYTICS", "ANALYTICS.raw.orders")
    everything = {"to_source", "to_model", "own"}
    # An identical name.
    assert scoped_ids(manifest, graph, tests, "ANALYTICS") == everything
    # Unquoted names resolve to uppercase, the plain target too.
    place(source, "analytics", "analytics.raw.orders")
    assert scoped_ids(manifest, graph, tests, "ANALYTICS") == everything
    assert scoped_ids(manifest, graph, tests, "analytics") == everything
    place(source, "ANALYTICS", '"ANALYTICS".raw.orders')
    assert scoped_ids(manifest, graph, tests, "analytics") == everything
    # A quoted lowercase database is not the uppercase one.
    place(source, "analytics", '"analytics".raw.orders')
    assert scoped_ids(manifest, graph, tests, "ANALYTICS") == {"to_model", "own"}
    assert scoped_ids(manifest, graph, tests, "analytics") == {"to_model", "own"}
    place(source, "ANALYTICS", "ANALYTICS.raw.orders")
    place(manifest["nodes"][MODEL], "analytics", '"analytics".mart.orders')
    assert scoped_ids(manifest, graph, tests, "ANALYTICS") == set()


def test_a_snowflake_database_with_a_dollar_sign_is_unquoted() -> None:
    """Snowflake accepts $ after the first character of an unquoted name and
    the configured database is unquoted, so it resolves to uppercase:
    analytics$db and ANALYTICS$DB are one database, "analytics$db" another."""
    manifest, graph, customers, tests = database_case()
    manifest["metadata"]["adapter_type"] = "snowflake"
    source = manifest["sources"][SOURCE]
    everything = {"to_source", "to_model", "own"}
    for spelled in ("ANALYTICS$DB", "analytics$db"):
        place(manifest["nodes"][MODEL], spelled, f"{spelled}.mart.orders")
        place(manifest["nodes"][customers], spelled, f"{spelled}.mart.customers")
        place(source, spelled, f"{spelled}.raw.orders")
        for target in ("analytics$db", "ANALYTICS$DB"):
            assert scoped_ids(manifest, graph, tests, target) == everything
    place(source, "analytics$db", '"analytics$db".raw.orders')
    assert scoped_ids(manifest, graph, tests, "analytics$db") == {"to_model", "own"}
    assert scoped_ids(manifest, graph, tests, "ANALYTICS$DB") == {"to_model", "own"}
    # The exact quoted uppercase name is the target's own.
    place(source, "ANALYTICS$DB", '"ANALYTICS$DB".raw.orders')
    assert scoped_ids(manifest, graph, tests, "analytics$db") == everything
    # A dollar sign never starts a name.
    place(source, "$db", "$db.raw.orders")
    assert scoped_ids(manifest, graph, tests, "ANALYTICS$DB") == {"to_model", "own"}


def test_each_adapter_resolves_database_names_its_own_way() -> None:
    """DuckDB matches catalog names case-insensitively; Postgres folds an
    unquoted name to lowercase and connects to its dbname exactly; any other
    adapter compares exactly."""
    manifest, graph, _, tests = database_case()
    own = {"own"}
    for adapter, database, relation, target, trusted in (
        ("duckdb", "Analytics", '"Analytics"."mart"."orders"', "analytics", True),
        ("duckdb", "analytics", "analytics.mart.orders", "ANALYTICS", True),
        ("duckdb", "straße", '"straße"."mart"."orders"', "STRASSE", False),
        ("postgres", "shop", '"shop"."mart"."orders"', "shop", True),
        ("postgres", "Shop", '"Shop"."mart"."orders"', "shop", False),
        ("postgres", "SHOP", "SHOP.mart.orders", "shop", True),
        ("postgres", "SHOP", "SHOP.mart.orders", "SHOP", False),
        ("redshift", "Shop", '"Shop"."mart"."orders"', "shop", False),
        ("redshift", "shop", '"shop"."mart"."orders"', "shop", True),
    ):
        manifest["metadata"]["adapter_type"] = adapter
        place(manifest["nodes"][MODEL], database, relation)
        found = scoped_ids(manifest, graph, tests, target)
        assert (own <= found) is trusted, (adapter, relation, target)


def test_a_catalog_column_must_be_a_plain_identifier() -> None:
    """A KELVIN SIGN column case-folds to an ASCII argument, but the SQL reads
    the ASCII name. The runner refuses it as the api does the stored
    effective column, so both sides decide the same tests."""
    manifest, graph, _ = read_set_case()
    graph = with_columns(graph, columns(NODE, "\u212a"))
    tests = [
        generic_test(manifest, "plain", "not_null", [MODEL]),
        generic_test(
            manifest,
            "kelvin",
            "not_null",
            [MODEL],
            kwargs={"column_name": "k"},
            column="k",
        ),
    ]
    assert scoped_ids(manifest, graph, tests) == {"plain"}


def test_a_get_where_subquery_override_takes_every_scope() -> None:
    """Every built-in test reads its model through get_where_subquery, so a
    macro of that name, or of its dispatched name, outside dbt decides what
    each of them reads."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "not_null", "not_null", [MODEL])]
    assert scoped_ids(manifest, graph, tests) == {"not_null"}
    for override in (
        "get_where_subquery",
        "default__get_where_subquery",
        "duckdb__get_where_subquery",
    ):
        manifest["macros"][f"macro.project.{override}"] = {
            "name": override,
            "package_name": "project",
        }
        assert scoped_ids(manifest, graph, tests) == set(), override
        del manifest["macros"][f"macro.project.{override}"]


def test_a_relationship_needs_a_target_the_manifest_resolved() -> None:
    """A relationships test reads its `to`. Only a ref() or source() that
    dbt resolved into the test's depends_on names a node whose scope is
    known; a literal table name reads whatever table has that name. Its
    field must be a declared column of that node."""
    manifest, graph, customers = read_set_case()

    def to(key: str, target: str, field: str = "id") -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [customers, MODEL],
            kwargs={"to": target, "field": field},
        )

    tests = [
        to("ref", "ref('customers')"),
        to("braced", '{{ ref("customers") }}'),
        to("literal", "customers"),
        to("physical", '"mart"."customers"'),
        to("other_model", "ref('orders_archive')"),
        to("undeclared_field", "ref('customers')", "email"),
        to("source_not_depended", "source('raw', 'orders')"),
        generic_test(
            manifest,
            "no_to",
            "relationships",
            [customers, MODEL],
            kwargs={"field": "id"},
        ),
    ]
    assert scoped_ids(manifest, graph, tests) == {"ref", "braced"}


def test_a_get_test_sql_override_takes_every_scope() -> None:
    """The test materialization wraps every test's query in get_test_sql,
    which writes the count. A project macro of that name, or of its
    dispatched name, decides what each count reads."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "not_null", "not_null", [MODEL])]
    assert scoped_ids(manifest, graph, tests) == {"not_null"}
    for override in ("get_test_sql", "default__get_test_sql", "duckdb__get_test_sql"):
        manifest["macros"][f"macro.project.{override}"] = {
            "name": override,
            "package_name": "project",
        }
        assert scoped_ids(manifest, graph, tests) == set(), override
        del manifest["macros"][f"macro.project.{override}"]


def test_the_installed_adapters_own_macros_are_stock() -> None:
    """dbt_<adapter_type> is pinned code from dbt Labs or the adapter's
    maintainers, like package dbt, so its dispatched macros keep a built-in
    test's scope. The same macro in the project, in another adapter's
    package or with no adapter named still takes it."""
    manifest, graph, _ = read_set_case()
    manifest["metadata"]["adapter_type"] = "bigquery"
    manifest["nodes"][MODEL]["relation_name"] = "`mart`.`orders`"
    tests = [generic_test(manifest, "not_null", "not_null", [MODEL])]
    for package, scoped in (
        ("dbt_bigquery", {"not_null"}),
        ("my_project", set()),
        ("dbt_snowflake", set()),
    ):
        key = f"macro.{package}.bigquery__get_test_sql"
        manifest["macros"][key] = {
            "name": "bigquery__get_test_sql",
            "package_name": package,
        }
        assert scoped_ids(manifest, graph, tests) == scoped, package
        del manifest["macros"][key]
    # The test may depend on the adapter's own macros too.
    node = manifest["nodes"]["test.project.not_null"]
    node["depends_on"]["macros"].append("macro.dbt_bigquery.bigquery__get_test_sql")
    manifest["macros"]["macro.dbt_bigquery.bigquery__get_test_sql"] = {
        "name": "bigquery__get_test_sql",
        "package_name": "dbt_bigquery",
    }
    assert scoped_ids(manifest, graph, tests) == {"not_null"}
    del manifest["metadata"]["adapter_type"]
    manifest["nodes"][MODEL]["relation_name"] = "mart.orders"
    assert scoped_ids(manifest, graph, tests) == set()


def test_a_test_materialization_override_takes_every_scope() -> None:
    """A project's own test materialization runs every test instead of
    dbt's, so nothing proves what any of them reads."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "unique", "unique", [MODEL])]
    assert scoped_ids(manifest, graph, tests) == {"unique"}
    for override in ("materialization_test_default", "materialization_test_duckdb"):
        manifest["macros"][f"macro.project.{override}"] = {
            "name": override,
            "package_name": "project",
        }
        assert scoped_ids(manifest, graph, tests) == set(), override
        del manifest["macros"][f"macro.project.{override}"]


def test_any_other_macro_of_the_stock_chain_takes_every_scope() -> None:
    """Every other macro the test materialization reaches by name, and its
    dispatched names, overridden by a package as by the project."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "not_null", "not_null", [MODEL])]
    for macro in (
        "get_limit_subquery_sql",
        "get_limit_sql",
        "should_store_failures",
        "statement",
        "get_create_sql",
    ):
        for override in (macro, f"default__{macro}", f"postgres__{macro}"):
            manifest["macros"][f"macro.some_package.{override}"] = {
                "name": override,
                "package_name": "some_package",
            }
            assert scoped_ids(manifest, graph, tests) == set(), override
            del manifest["macros"][f"macro.some_package.{override}"]
    assert scoped_ids(manifest, graph, tests) == {"not_null"}


def test_warn_if_and_error_if_are_trusted_only_as_a_count_comparison() -> None:
    """Pinned dbt renders warn_if and error_if as SQL in the test
    materialization, so only dbt's default or a comparison with a number
    keeps the result traceable to the fields the test reads."""
    manifest, graph, _ = read_set_case()
    configs: dict[str, dict[str, object]] = {
        "default": {"warn_if": "!= 0", "error_if": "!= 0"},
        "warn_over_ten": {"warn_if": ">10"},
        "spaced": {"error_if": " >= 5 ", "warn_if": "<>  0"},
        "subquery": {"error_if": "!= (select count(*) from x)"},
        "injected": {"warn_if": "> 1 or (select 1 from private)"},
        "too_long": {"warn_if": "> 1234567890123456789"},
        "not_text": {"warn_if": 10},
        # Python's \d and \s match other scripts' digits and spaces.
        "arabic_indic_digit": {"warn_if": "> \u0661"},
        "no_break_space": {"error_if": "\u00a0!= 0"},
        # Pinned dbt renders an explicit null as the text None, not as the
        # default, so it is not the field left out.
        "explicit_null": {"warn_if": None},
    }
    tests = [generic_test(manifest, "absent", "not_null", [MODEL])]
    for key, config in configs.items():
        tests.append(generic_test(manifest, key, "not_null", [MODEL]))
        manifest["nodes"][f"test.project.{key}"]["config"].update(config)
    assert scoped_ids(manifest, graph, tests) == {
        "absent",
        "default",
        "warn_over_ten",
        "spaced",
    }


def test_a_sql_header_or_another_test_config_takes_the_scope() -> None:
    """sql_header runs any statement before the test's query. A test
    materialized otherwise, a limit that is not a number (written into the
    query as it is) or stored failures (a table built by adapter macros)
    reads what nothing proves either."""
    manifest, graph, _ = read_set_case()
    configs: dict[str, dict[str, object]] = {
        "plain": {},
        "blank_header": {"sql_header": ""},
        "header": {"sql_header": "create temp table x as select email from orders"},
        "limited": {"limit": 10},
        "spelled_limit": {"limit": "10) union all (select 1"},
        "as_table": {"materialized": "table"},
        "unstored": {"store_failures": False},
        "stored": {"store_failures": True},
    }
    tests = []
    for key, config in configs.items():
        tests.append(generic_test(manifest, key, "not_null", [MODEL]))
        manifest["nodes"][f"test.project.{key}"]["config"].update(config)
    assert scoped_ids(manifest, graph, tests) == {
        "plain",
        "blank_header",
        "limited",
        "unstored",
    }


def test_a_column_name_argument_is_the_effective_column() -> None:
    """A test declared under its model names its column only in the
    column_name kwarg, with a null top-level column_name. That kwarg is the
    column dbt's macro reads, so it must be a visible catalog column of the
    model, and the scope carries it as the test's attested column."""
    manifest, graph, _ = read_set_case()

    def on(key: str, argument: str, column: str | None = None) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "not_null",
            [MODEL],
            kwargs={"column_name": argument},
            column=column,
        )

    tests = [
        on("visible", "status"),
        on("capitals", "STATUS"),
        on("top_level", "status", "Status"),
        on("pii", "email"),
        on("hidden", "secret"),
        on("not_in_catalog", "discount"),
        on("expression", "lower(status)"),
        on("disagrees", "email", "status"),
    ]
    found = scopes_of_tests(
        manifest, graph, model_dataset_scope(manifest, graph), tests, target=DATABASE
    )
    assert {key.removeprefix("test.project.") for key in found} == {
        "visible",
        "capitals",
        "top_level",
    }
    assert {trusted.column for trusted in found.values()} == {"status"}


def test_a_relationship_field_must_be_a_catalog_column() -> None:
    """A relationships `field` is written into the query as it is, so it
    must name a column the catalog holds on the target, not just one the
    manifest declares, and a visible one."""
    manifest, graph, customers = read_set_case()
    manifest["nodes"][customers]["columns"]["email"] = {"name": "email"}

    def to(key: str, field: str) -> DbtTest:
        return generic_test(
            manifest,
            key,
            "relationships",
            [customers, MODEL],
            kwargs={"to": "ref('customers')", "field": field},
        )

    tests = [
        to("id", "id"),
        to("declared_only", "email"),
        to("pii", "phone"),
        to("expression", "Id or true"),
    ]
    assert scoped_ids(manifest, graph, tests) == {"id"}


def versions_case() -> tuple[dict[str, Any], Graph, list[DbtTest]]:
    """orders in two versions under one catalog id, dbt_model:orders: v1
    reads a source in dataset hr, v2 the public one, and summary reads v2.
    A not_null test on each version."""
    manifest, graph, _ = read_set_case()
    secret = "source.project.raw.secret"
    v1, v2 = "model.project.orders.v1", "model.project.orders.v2"
    base = dict(manifest["nodes"].pop(MODEL))
    manifest["nodes"][v1] = base | {
        "version": 1,
        "relation_name": '"mart"."orders_v1"',
        "depends_on": {"nodes": [secret]},
        "raw_code": "select id from {{ source('raw', 'secret') }}",
        "compiled_code": 'select id from "raw"."secret"',
    }
    manifest["nodes"][v2] = base | {
        "version": 2,
        "relation_name": '"mart"."orders_v2"',
    }
    manifest["nodes"]["model.project.summary"] = base | {
        "name": "summary",
        "relation_name": '"mart"."summary"',
        "depends_on": {"nodes": [v2]},
        "raw_code": "select id from {{ ref('orders') }}",
        "compiled_code": 'select id from "mart"."orders_v2"',
    }
    manifest["sources"][secret] = manifest["sources"][SOURCE] | {
        "identifier": "secret",
        "name": "secret",
        "relation_name": '"raw"."secret"',
    }
    hidden = "raw_table:raw.secret"
    graph = Graph(
        [
            *graph.nodes.values(),
            Node(hidden, "raw_table", "raw", "secret", datasets=("hr",)),
            Node("dbt_model:summary", "dbt_model", "mart", "summary", datasets=("s",)),
        ],
        [
            *graph.edges,
            Edge(NODE, hidden, "table", "depends_on"),
            Edge("dbt_model:summary", NODE, "table", "depends_on"),
        ],
    )
    tests = [
        generic_test(
            manifest,
            f"v{version}",
            "not_null",
            [key],
            kwargs={
                "model": "{{ get_where_subquery(ref('orders', version='"
                + str(version)
                + "')) }}"
            },
        )
        for version, key in ((1, v1), (2, v2))
    ]
    return manifest, graph, tests


def test_the_versions_of_one_model_share_no_scope() -> None:
    """The catalog keys a model by its name, so orders.v1 and orders.v2 are
    both dbt_model:orders. One scope cannot stand for both when they read
    different datasets: neither version, nor anything downstream of them,
    gets a model scope, and the test on either version stays opaque, in
    whichever order the manifest lists them."""
    manifest, graph, tests = versions_case()
    for nodes in (manifest["nodes"], dict(reversed(manifest["nodes"].items()))):
        ordered = manifest | {"nodes": nodes}
        scopes = model_dataset_scope(ordered, graph)
        assert NODE not in scopes
        assert "dbt_model:summary" not in scopes
        assert scopes_of_tested_models(scopes, tests) == {}
        physical = physical_model_dataset_scope(ordered, graph, "postgres")
        assert NODE not in physical
        assert "dbt_model:summary" not in physical
        assert scoped_ids(ordered, graph, tests) == set()
    # One version alone keeps its scope and its test.
    del manifest["nodes"]["model.project.orders.v1"]
    assert model_dataset_scope(manifest, graph)[NODE] == ("r", "sales")
    assert scoped_ids(manifest, graph, tests[1:]) == {"v2"}


def test_a_model_name_two_packages_share_has_no_scope() -> None:
    """A same-named model of another package is another node under the one
    catalog id, so the project's model gets no scope either."""
    manifest, graph, _ = read_set_case()
    tests = [generic_test(manifest, "own", "not_null", [MODEL])]
    assert scoped_ids(manifest, graph, tests) == {"own"}
    manifest["nodes"]["model.other.orders"] = manifest["nodes"][MODEL] | {
        "package_name": "other"
    }
    assert NODE not in model_dataset_scope(manifest, graph)
    assert scoped_ids(manifest, graph, tests) == set()


@pytest.mark.parametrize(
    ("target", "database"),
    [
        ({"type": "snowflake", "database": "ANALYTICS"}, "ANALYTICS"),
        ({"type": "bigquery", "project": "shop-1", "dataset": "public"}, "shop-1"),
        ({"type": "postgres", "dbname": "warehouse", "schema": "public"}, "warehouse"),
        ({"type": "duckdb", "path": "/data/build/build.duckdb"}, "build"),
        ({"type": "duckdb", "path": ":memory:"}, "memory"),
        ({"type": "duckdb", "path": "x.duckdb", "database": "main"}, "main"),
        ({"type": "postgres"}, None),
    ],
)
def test_the_target_database_is_the_one_dbt_names(
    target: dict[str, object], database: str | None
) -> None:
    """The catalog passes the warehouse's own database, as dbt names it in
    each node's database field, to scopes_of_tests."""
    assert dbt_target_database(target) == database


# test_sql_publication is reached through its module: pytest would collect a
# test_ function or a Test class imported into this one.
SINGULAR = "test.project.assert_orders_positive"
SINGULAR_RAW = "select id from {{ ref('orders') }} where id < 0"
SINGULAR_COMPILED = 'select id from "mart"."orders" where id < 0'
GENERIC_RAW = "{{ test_not_null(**_dbt_generic_test_kwargs) }}"
GENERIC_COMPILED = 'select id from "mart"."orders" where id is null'


def sql_case() -> tuple[dict[str, Any], Graph]:
    """orders over a visible raw table, both in sales, with a singular test
    of orders."""
    manifest = artifact()
    manifest["nodes"][SINGULAR] = {
        "resource_type": "test",
        "package_name": "project",
        "name": "assert_orders_positive",
        "config": {"severity": "ERROR", "meta": {}},
        "depends_on": {"nodes": [MODEL]},
        "raw_code": SINGULAR_RAW,
        "compiled_code": SINGULAR_COMPILED,
    }
    base = "raw_table:raw.orders"
    graph = Graph(
        [
            Node(NODE, "dbt_model", "mart", "orders", datasets=("sales",)),
            Node(base, "raw_table", "raw", "orders", datasets=("sales",)),
        ],
        [Edge(NODE, base, "table", "depends_on")],
    )
    return manifest, graph


def singular_test() -> DbtTest:
    return DbtTest(
        id=SINGULAR,
        model_id=NODE,
        column_name=None,
        test_name="assert_orders_positive",
        namespace=None,
        kind="singular",
        severity="error",
        arguments={},
    )


def published(
    manifest: dict[str, Any],
    graph: Graph,
    tests: list[DbtTest],
    *,
    enabled: bool = True,
    public_demo: bool = False,
    private_compiled: bool = False,
    redact: Any = str,
    dialect: str = "postgres",
) -> dict[str, Any]:
    return model_sql.test_sql_publication(
        manifest,
        tests,
        graph,
        model_dataset_scope(manifest, graph),
        physical_model_dataset_scope(manifest, graph, dialect) if enabled else {},
        dialect,
        redact,
        enabled=enabled,
        public_demo=public_demo,
        private_compiled=private_compiled,
    )


def test_test_sql_is_published_only_when_enabled_or_in_the_demo() -> None:
    manifest, graph = sql_case()
    assert published(manifest, graph, [singular_test()], enabled=False) == {}


def test_a_proved_singular_test_publishes_its_raw_sql_under_its_scope() -> None:
    manifest, graph = sql_case()
    found = published(manifest, graph, [singular_test()], private_compiled=True)
    assert found == {
        SINGULAR: model_sql.TestSql(SINGULAR_RAW, None, ("sales",), False, False)
    }


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
def test_a_singular_test_that_opens_with_its_description_is_published(
    dialect: str,
) -> None:
    """The leading comment renders to nothing, so the proof reads the SQL
    after it, and the published dbt code keeps it. Any other Jinja, such as
    a config() call, still fails the proof."""
    manifest, graph = sql_case()
    node = manifest["nodes"][SINGULAR]
    commented = "{# No order is negative. #}\n" + SINGULAR_RAW
    node["raw_code"] = commented
    node["compiled_code"] = "\n" + SINGULAR_COMPILED
    found = published(manifest, graph, [singular_test()], dialect=dialect)
    assert found[SINGULAR].raw_code == commented
    node["raw_code"] = "{{ config(severity='warn') }}\n" + SINGULAR_RAW
    assert published(manifest, graph, [singular_test()], dialect=dialect) == {}
    node["raw_code"] = "{# a #}{# b #}\n" + SINGULAR_RAW
    assert published(manifest, graph, [singular_test()], dialect=dialect) == {}


def test_a_test_over_a_source_marked_pii_has_no_sql() -> None:
    manifest, graph = sql_case()
    manifest["nodes"][SINGULAR]["depends_on"]["nodes"] = [SOURCE]
    assert published(manifest, graph, [singular_test()], public_demo=True)
    marked = Graph(
        [graph.nodes[NODE], replace_attrs(graph.nodes[BASE], pii=True)], graph.edges
    )
    assert published(manifest, marked, [singular_test()], public_demo=True) == {}


@pytest.mark.parametrize("place", ["meta", "config"])
def test_compiled_test_sql_needs_its_meta_and_the_project_opt_in(place: str) -> None:
    manifest, graph = sql_case()
    node = manifest["nodes"][SINGULAR]
    if place == "meta":
        node["meta"] = {"publish_compiled_sql": True}
    else:
        node["config"]["meta"] = {"publish_compiled_sql": True}
    found = published(manifest, graph, [singular_test()], private_compiled=True)
    assert found[SINGULAR].compiled_code == SINGULAR_COMPILED
    assert found[SINGULAR].compiled_reviewed
    # Without the project's opt-in the meta alone publishes no compiled SQL.
    found = published(manifest, graph, [singular_test()])
    assert found[SINGULAR].compiled_code is None
    assert not found[SINGULAR].compiled_reviewed
    # A meta value other than true is no review.
    node["config"]["meta"] = {"publish_compiled_sql": "true"}
    node.pop("meta", None)
    found = published(manifest, graph, [singular_test()], private_compiled=True)
    assert found[SINGULAR].compiled_code is None


def test_a_test_sql_the_proof_cannot_bind_is_not_published() -> None:
    """A generic test's raw SQL is a macro call, and a singular test whose
    compiled SQL is not its raw SQL with ref() bound reads what the proof
    cannot see: neither is published outside the demo."""
    manifest, graph = sql_case()
    generic = generic_test(manifest, "not_null", "not_null", [MODEL])
    manifest["nodes"][generic.id] |= {
        "package_name": "project",
        "raw_code": GENERIC_RAW,
        "compiled_code": GENERIC_COMPILED,
    }
    manifest["nodes"][SINGULAR]["compiled_code"] = "select id from other where 1=1"
    assert published(manifest, graph, [singular_test(), generic]) == {}


def test_a_test_sql_needs_a_scope_for_every_node_it_reads() -> None:
    manifest, graph = sql_case()
    customers = "model.project.customers"
    manifest["nodes"][customers] = manifest["nodes"][MODEL] | {"name": "customers"}
    node = manifest["nodes"][SINGULAR]
    node["depends_on"]["nodes"].append(customers)
    node["raw_code"] += " union all select id from {{ ref('customers') }}"
    node["compiled_code"] += ' union all select id from "mart"."orders"'
    # customers is in no dataset, so it has no scope.
    assert published(manifest, graph, [singular_test()]) == {}
    # Nor does an unknown node, or another package's model.
    manifest["nodes"]["model.other.customers"] = manifest["nodes"][customers] | {
        "package_name": "other"
    }
    del manifest["nodes"][customers]
    for missing in ("model.project.gone", "model.other.customers"):
        node["depends_on"]["nodes"][-1] = missing
        assert published(manifest, graph, [singular_test()], public_demo=True) == {}
    # The tested model needs a scope of its own, beside a visible source.
    node["depends_on"]["nodes"] = [SOURCE]
    hidden = Graph(
        [replace_attrs(graph.nodes[NODE], hidden=True), graph.nodes[BASE]],
        graph.edges,
    )
    assert published(manifest, hidden, [singular_test()], public_demo=True) == {}


BASE = "raw_table:raw.orders"


def replace_attrs(node: Node, **attrs: object) -> Node:
    return Node(
        node.id, node.kind, node.layer, node.name, attrs=attrs, datasets=node.datasets
    )


def test_a_test_scope_is_the_union_of_its_model_and_dependencies() -> None:
    """In the demo a relationships test to a source takes the source's
    datasets beside its model's; a hidden source, or one in no dataset,
    leaves it unpublished."""
    manifest, graph = sql_case()
    people_key = "source.project.raw.people"
    manifest["sources"][people_key] = manifest["sources"][SOURCE] | {
        "identifier": "people",
        "name": "people",
    }
    relationships = generic_test(
        manifest,
        "to_people",
        "relationships",
        [MODEL, people_key],
        kwargs={"to": "source('raw', 'people')", "field": "id"},
    )
    manifest["nodes"][relationships.id] |= {
        "package_name": "project",
        "raw_code": GENERIC_RAW,
        "compiled_code": GENERIC_COMPILED,
    }

    def with_people(attrs: dict[str, object], datasets: tuple[str, ...]) -> Graph:
        people = Node(
            "raw_table:raw.people",
            "raw_table",
            "raw",
            "people",
            attrs=attrs,
            datasets=datasets,
        )
        return Graph([*graph.nodes.values(), people], graph.edges)

    found = published(
        manifest, with_people({}, ("hr",)), [relationships], public_demo=True
    )
    assert found == {
        relationships.id: model_sql.TestSql(
            GENERIC_RAW, GENERIC_COMPILED, ("hr", "sales"), True, False
        )
    }
    hidden = with_people({"hidden": True}, ("hr",))
    assert published(manifest, hidden, [relationships], public_demo=True) == {}
    assert (
        published(manifest, with_people({}, ()), [relationships], public_demo=True)
        == {}
    )
    # A scope past the datasets columns' size bound publishes nothing.
    wide = tuple(f"d{index:03}" for index in range(128))
    assert (
        published(manifest, with_people({}, wide), [relationships], public_demo=True)
        == {}
    )


def test_the_demo_publishes_a_generic_test_without_the_proof() -> None:
    manifest, graph = sql_case()
    generic = generic_test(manifest, "not_null", "not_null", [MODEL])
    manifest["nodes"][generic.id] |= {
        "package_name": "project",
        "raw_code": GENERIC_RAW,
        "compiled_code": GENERIC_COMPILED,
    }
    found = published(manifest, graph, [generic], enabled=False, public_demo=True)
    assert found == {
        generic.id: model_sql.TestSql(
            GENERIC_RAW, GENERIC_COMPILED, ("sales",), True, False
        )
    }
    # Text redaction would change is refused, as for a model.
    redacting = published(
        manifest,
        graph,
        [generic],
        enabled=False,
        public_demo=True,
        redact=lambda text: text.replace("is null", "[redacted]"),
    )
    assert redacting[generic.id].compiled_code is None
