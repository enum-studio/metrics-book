from typing import Any

import pytest

from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    GraphError,
    Node,
    dataset_id,
    dbt_column_id,
    dbt_model_id,
    dimension_id,
    downstream_datasets,
    input_hash,
    metric_id,
    model_id,
    raw_column_id,
    raw_table_id,
    report_id,
    resource_id,
    source_id,
    template_id,
    term_id,
)


def node(id: str, kind: Any, layer: Any, **fields: Any) -> Node:
    return Node(id=id, kind=kind, layer=layer, name=id.split(":")[-1], **fields)


def edge(child: str, parent: str, level: Any, edge_type: Any) -> Edge:
    return Edge(child, parent, level, edge_type)


def test_id_helpers_follow_the_shared_names() -> None:
    assert source_id("shopify") == "source:shopify"
    assert resource_id("shopify", "orders") == "resource:shopify.orders"
    assert raw_table_id("shop", "orders") == "raw_table:shop.orders"
    assert raw_column_id("shop", "orders", "id") == "raw_column:shop.orders.id"
    assert dbt_model_id("fct_orders") == "dbt_model:fct_orders"
    assert dbt_column_id("fct_orders", "id") == "dbt_column:fct_orders.id"
    assert model_id("orders") == "model:orders"
    assert dimension_id("orders", "status") == "dimension:orders.status"
    assert metric_id("sales", "net") == "metric:sales.net"
    assert dataset_id("sales") == "dataset:sales"
    assert term_id("net_sales") == "term:net_sales"
    assert report_id("sales/overview.html") == "report:sales/overview.html"
    assert (
        template_id("ecommerce", "1.2.0", metric_id("sales", "net"))
        == "template:ecommerce@1.2.0/metric:sales.net"
    )


def test_a_duplicate_node_id_is_refused() -> None:
    graph = Graph()
    graph.add_node(node("dataset:sales", "dataset", "semantic"))
    with pytest.raises(GraphError, match=r"dataset:sales.*twice"):
        graph.add_node(node("dataset:sales", "dataset", "semantic"))


@pytest.mark.parametrize("missing", ["child", "parent"])
def test_an_edge_to_an_unknown_node_is_refused(missing: str) -> None:
    graph = Graph()
    graph.add_node(node("metric:sales.net", "metric", "semantic"))
    ids = {"child": "metric:sales.net", "parent": "dimension:orders.status"}
    ids[missing] = "dimension:nowhere.field"
    with pytest.raises(GraphError, match=r"dimension:nowhere\.field.*not in the graph"):
        graph.add_edge(edge(ids["child"], ids["parent"], "column", "uses"))


def metric_on_dimension(*, connected: bool = True) -> Graph:
    graph = Graph()
    graph.add_node(node("dimension:orders.status", "dimension", "semantic"))
    graph.add_node(node("metric:sales.net", "metric", "semantic"))
    if connected:
        graph.add_edge(
            edge("metric:sales.net", "dimension:orders.status", "column", "uses")
        )
    return graph


@pytest.mark.parametrize(
    ("child", "parent", "level", "edge_type", "message"),
    [
        ("metric:sales.net", "dimension:orders.status", "column", "reads", "uses"),
        ("metric:sales.net", "dimension:orders.status", "table", "uses", "column"),
        ("dimension:orders.status", "metric:sales.net", "column", "uses", "no edge"),
        ("metric:sales.net", "dimension:orders.status", "column", "lineage", "lineage"),
    ],
)
def test_an_edge_the_edge_table_does_not_allow_is_refused(
    child: str, parent: str, level: str, edge_type: str, message: str
) -> None:
    graph = metric_on_dimension(connected=False)
    with pytest.raises(GraphError, match=message):
        graph.add_edge(edge(child, parent, level, edge_type))


def test_a_model_reads_only_a_mart() -> None:
    graph = Graph()
    graph.add_node(node("dbt_model:stg_orders", "dbt_model", "staging"))
    graph.add_node(node("model:orders", "model", "semantic"))
    with pytest.raises(GraphError, match="mart"):
        graph.add_edge(edge("model:orders", "dbt_model:stg_orders", "table", "reads"))


def relationship_graph(joined: int) -> Graph:
    """A sales relationship from orders.customer_id, joined to `joined` fields."""
    graph = Graph()
    graph.add_node(node(dataset_id("sales"), "dataset", "semantic", dataset="sales"))
    for model in ("orders", "customers"):
        graph.add_node(node(model_id(model), "model", "semantic"))
        graph.add_edge(edge(dataset_id("sales"), model_id(model), "table", "contains"))
    graph.add_node(
        node(
            "relationship:sales/orders.customer_id>customers.id",
            "relationship",
            "semantic",
            dataset="sales",
        )
    )
    for field in ("orders.customer_id", "customers.id", "payments.order_id")[:joined]:
        graph.add_node(node(dimension_id(*field.split(".")), "dimension", "semantic"))
        if field.split(".")[0] in ("orders", "customers"):
            graph.add_edge(
                edge(
                    dimension_id(*field.split(".")),
                    model_id(field.split(".")[0]),
                    "column",
                    "contains",
                )
            )
        graph.add_edge(
            edge(
                "relationship:sales/orders.customer_id>customers.id",
                dimension_id(*field.split(".")),
                "column",
                "joins",
            )
        )
    return graph


def test_a_relationship_joins_exactly_two_fields() -> None:
    graph = relationship_graph(2)
    graph.check()
    assert downstream_datasets(graph).nodes["dimension:customers.id"].datasets == (
        "sales",
    )


@pytest.mark.parametrize("joined", [0, 1])
def test_a_relationship_with_fewer_than_two_joins_edges_is_refused(
    joined: int,
) -> None:
    graph = relationship_graph(joined)
    with pytest.raises(GraphError, match=r"exactly two.*has " + str(joined)):
        graph.check()
    with pytest.raises(GraphError, match="exactly two"):
        downstream_datasets(graph)


def test_a_third_joins_edge_on_a_relationship_is_refused() -> None:
    graph = relationship_graph(2)
    graph.add_node(node("dimension:payments.order_id", "dimension", "semantic"))
    with pytest.raises(GraphError, match=r"exactly two.*already joins"):
        graph.add_edge(
            edge(
                "relationship:sales/orders.customer_id>customers.id",
                "dimension:payments.order_id",
                "column",
                "joins",
            )
        )


@pytest.mark.parametrize(
    ("parent", "level", "edge_type"),
    [
        ("model:orders", "column", "joins"),
        ("dimension:orders.customer_id", "table", "joins"),
        ("dimension:orders.customer_id", "column", "uses"),
    ],
)
def test_a_relationship_edge_the_edge_table_does_not_allow_is_refused(
    parent: str, level: str, edge_type: str
) -> None:
    graph = Graph()
    graph.add_node(node("relationship:sales/o>c", "relationship", "semantic"))
    graph.add_node(node("model:orders", "model", "semantic"))
    graph.add_node(node("dimension:orders.customer_id", "dimension", "semantic"))
    with pytest.raises(GraphError):
        graph.add_edge(edge("relationship:sales/o>c", parent, level, edge_type))


def three_dataset_graph() -> Graph:
    """Sales and ops share the orders model, fin has its own, one table is unused."""
    graph = Graph()
    for table in ("orders", "payments", "unused"):
        graph.add_node(node(raw_table_id("shop", table), "raw_table", "raw"))
    graph.add_node(node("dbt_model:stg_orders", "dbt_model", "staging"))
    graph.add_node(node("dbt_model:fct_orders", "dbt_model", "mart"))
    graph.add_node(node("dbt_model:fct_payments", "dbt_model", "mart"))
    graph.add_node(node("model:orders", "model", "semantic"))
    graph.add_node(node("model:payments", "model", "semantic"))
    graph.add_node(node("dimension:orders.status", "dimension", "semantic"))
    graph.add_node(node("metric:sales.net", "metric", "semantic", dataset="sales"))
    graph.add_node(node("metric:ops.late", "metric", "semantic", dataset="ops"))
    graph.add_node(node("metric:fin.revenue", "metric", "semantic", dataset="fin"))
    graph.add_node(node("metric:fin.margin", "metric", "semantic", dataset="fin"))
    graph.add_node(node("term:net_sales", "term", "semantic"))
    graph.add_node(node("report:ops/late.html", "report", "report", dataset="ops"))
    edges = [
        ("dbt_model:stg_orders", "raw_table:shop.orders", "table", "depends_on"),
        ("dbt_model:fct_orders", "dbt_model:stg_orders", "table", "depends_on"),
        ("dbt_model:fct_payments", "raw_table:shop.payments", "table", "depends_on"),
        ("model:orders", "dbt_model:fct_orders", "table", "reads"),
        ("model:payments", "dbt_model:fct_payments", "table", "reads"),
        ("dimension:orders.status", "model:orders", "column", "contains"),
        ("metric:sales.net", "dimension:orders.status", "column", "uses"),
        ("metric:ops.late", "dimension:orders.status", "column", "uses"),
        ("metric:fin.revenue", "model:payments", "table", "uses"),
        ("metric:fin.margin", "metric:fin.revenue", "column", "uses"),
        ("term:net_sales", "metric:sales.net", "column", "related"),
        # A report on ops reading sales' metric: a report is not a dataset's own
        # semantic layer, so it does not make ops a viewer of the metric.
        ("report:ops/late.html", "metric:sales.net", "column", "uses"),
    ]
    for child, parent, level, edge_type in edges:
        graph.add_edge(edge(child, parent, level, edge_type))
    return graph


def test_downstream_datasets_is_the_union_of_the_semantic_datasets_below() -> None:
    graph = downstream_datasets(three_dataset_graph())
    datasets = {id: item.datasets for id, item in graph.nodes.items()}
    assert datasets == {
        "raw_table:shop.orders": ("ops", "sales"),
        "raw_table:shop.payments": ("fin",),
        "raw_table:shop.unused": (),
        "dbt_model:stg_orders": ("ops", "sales"),
        "dbt_model:fct_orders": ("ops", "sales"),
        "dbt_model:fct_payments": ("fin",),
        "model:orders": ("ops", "sales"),
        "model:payments": ("fin",),
        "dimension:orders.status": ("ops", "sales"),
        "metric:sales.net": ("sales",),
        "metric:ops.late": ("ops",),
        "metric:fin.revenue": ("fin",),
        "metric:fin.margin": ("fin",),
        "term:net_sales": (),
        "report:ops/late.html": ("ops",),
    }


def test_downstream_datasets_leaves_its_input_alone_and_keeps_the_edges() -> None:
    original = three_dataset_graph()
    result = downstream_datasets(original)
    assert all(item.datasets == () for item in original.nodes.values())
    assert result.edges == original.edges


def test_downstream_datasets_ends_on_a_cycle() -> None:
    graph = Graph()
    graph.add_node(node("metric:a.one", "metric", "semantic", dataset="a"))
    graph.add_node(node("metric:b.two", "metric", "semantic", dataset="b"))
    graph.add_edge(edge("metric:a.one", "metric:b.two", "column", "uses"))
    graph.add_edge(edge("metric:b.two", "metric:a.one", "column", "uses"))
    result = downstream_datasets(graph)
    assert result.nodes["metric:a.one"].datasets == ("a", "b")
    assert result.nodes["metric:b.two"].datasets == ("a", "b")


def test_input_hash_ignores_the_order_of_the_parts() -> None:
    first = input_hash({"manifest": b"one", "aml": b"two"})
    assert first == input_hash({"aml": b"two", "manifest": b"one"})
    assert len(first) == 64


def test_input_hash_changes_with_a_name_or_a_byte() -> None:
    base = input_hash({"manifest": b"one"})
    assert base != input_hash({"manifest": b"One"})
    assert base != input_hash({"manifests": b"one"})


def test_input_hash_does_not_confuse_where_a_name_ends() -> None:
    assert input_hash({"a": b"bc"}) != input_hash({"ab": b"c"})
    assert input_hash({"a": b"", "b": b"c"}) != input_hash({"a": b"c", "b": b""})


def joined_models_graph(
    second_field: str, listed_by_sales: tuple[str, ...] = ("orders", "returns")
) -> Graph:
    """A sales relationship from orders.customer_id to `second_field`.

    sales and ops list orders, fin lists payments, and sales lists
    `listed_by_sales`; a dataset lists a model by a contains edge to it.
    """
    graph = Graph()
    for model in ("orders", "payments", "returns"):
        graph.add_node(node(model_id(model), "model", "semantic"))
    for model, field_name in (
        ("orders", "customer_id"),
        ("orders", "status"),
        ("payments", "amount"),
        ("returns", "reason"),
    ):
        graph.add_node(node(dimension_id(model, field_name), "dimension", "semantic"))
        graph.add_edge(
            edge(
                dimension_id(model, field_name),
                model_id(model),
                "column",
                "contains",
            )
        )
    graph.add_node(node("dimension:loose.field", "dimension", "semantic"))
    listed = {"sales": listed_by_sales, "ops": ("orders",), "fin": ("payments",)}
    for dataset, models in listed.items():
        graph.add_node(
            node(dataset_id(dataset), "dataset", "semantic", dataset=dataset)
        )
        for model in models:
            graph.add_edge(
                edge(dataset_id(dataset), model_id(model), "table", "contains")
            )
    relationship = "relationship:sales/orders.customer_id>x"
    graph.add_node(node(relationship, "relationship", "semantic", dataset="sales"))
    for field_id in ("dimension:orders.customer_id", second_field):
        graph.add_edge(edge(relationship, field_id, "column", "joins"))
    return graph


def test_a_relationship_joins_fields_of_models_its_dataset_lists() -> None:
    result = downstream_datasets(joined_models_graph("dimension:returns.reason"))
    assert result.nodes["model:orders"].datasets == ("ops", "sales")
    assert result.nodes["model:returns"].datasets == ("sales",)


@pytest.mark.parametrize(
    ("second_field", "listed_by_sales", "reader"),
    [
        # Joining payments would show fin's model and all upstream of it to sales.
        ("dimension:payments.amount", ("orders",), r"\[.fin.\]"),
        # No dataset lists returns: a model is in a dataset's models or it is
        # not joined, so a relationship cannot be what first shows it.
        ("dimension:returns.reason", ("orders",), r"no dataset"),
    ],
)
def test_a_relationship_cannot_join_a_model_its_dataset_does_not_list(
    second_field: str, listed_by_sales: tuple[str, ...], reader: str
) -> None:
    graph = joined_models_graph(second_field, listed_by_sales)
    with pytest.raises(GraphError, match=rf"customer_id>x.*{reader}.*not sales"):
        downstream_datasets(graph)


def test_a_relationship_cannot_join_a_field_that_is_in_no_model() -> None:
    graph = joined_models_graph("dimension:loose.field")
    with pytest.raises(GraphError, match=r"loose\.field.*in no model"):
        downstream_datasets(graph)


@pytest.mark.parametrize("models", [("orders", "payments"), ("payments", "orders")])
def test_a_relationship_refuses_a_field_contained_by_two_models(
    models: tuple[str, str],
) -> None:
    graph = Graph()
    for dataset in ("sales", "finance"):
        graph.add_node(
            node(dataset_id(dataset), "dataset", "semantic", dataset=dataset)
        )
    for model in ("orders", "payments"):
        graph.add_node(node(model_id(model), "model", "semantic"))
    graph.add_node(node("dimension:orders.id", "dimension", "semantic"))
    graph.add_node(node("dimension:payments.order_id", "dimension", "semantic"))
    graph.add_node(
        node(
            "relationship:sales/orders.id>payments.order_id",
            "relationship",
            "semantic",
            dataset="sales",
        )
    )
    graph.add_edge(edge("dataset:sales", "model:orders", "table", "contains"))
    graph.add_edge(edge("dataset:finance", "model:payments", "table", "contains"))
    graph.add_edge(edge("dimension:orders.id", "model:orders", "column", "contains"))
    for model in models:
        graph.add_edge(
            edge("dimension:payments.order_id", model_id(model), "column", "contains")
        )
    for field_id in ("dimension:orders.id", "dimension:payments.order_id"):
        graph.add_edge(
            edge(
                "relationship:sales/orders.id>payments.order_id",
                field_id,
                "column",
                "joins",
            )
        )

    original_datasets = {id: item.datasets for id, item in graph.nodes.items()}
    with pytest.raises(GraphError, match=r"payments\.order_id.*exactly one model"):
        downstream_datasets(graph)
    assert {id: item.datasets for id, item in graph.nodes.items()} == original_datasets


def test_seeded_membership_is_unioned_with_propagated_membership() -> None:
    graph = Graph(
        [
            node("dimension:orders.status", "dimension", "semantic", datasets=("ops",)),
            node("metric:sales.net", "metric", "semantic", dataset="sales"),
        ],
        [edge("metric:sales.net", "dimension:orders.status", "column", "uses")],
    )
    assert downstream_datasets(graph).nodes["dimension:orders.status"].datasets == (
        "ops",
        "sales",
    )


def test_report_seeds_never_reach_upstream_nodes() -> None:
    graph = Graph(
        [
            node("report:ops.html", "report", "report", datasets=("ops",)),
            node("metric:sales.net", "metric", "semantic", dataset="sales"),
        ],
        [edge("report:ops.html", "metric:sales.net", "column", "uses")],
    )
    result = downstream_datasets(graph)
    assert result.nodes["report:ops.html"].datasets == ("ops",)
    assert result.nodes["metric:sales.net"].datasets == ("sales",)


def test_unreferenced_dimension_keeps_aml_membership() -> None:
    graph = Graph(
        [
            node("dataset:sales", "dataset", "semantic", dataset="sales"),
            node("model:orders", "model", "semantic"),
            node(
                "dimension:orders.status", "dimension", "semantic", datasets=("sales",)
            ),
        ],
        [
            edge("dataset:sales", "model:orders", "table", "contains"),
            edge("dimension:orders.status", "model:orders", "column", "contains"),
        ],
    )
    assert downstream_datasets(graph).nodes["dimension:orders.status"].datasets == (
        "sales",
    )
