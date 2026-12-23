from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import read_repo
from metrics_book_runner.catalog.graph import Edge, GraphError, downstream_datasets
from metrics_book_runner.catalog.semantic import read_semantic

EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"


def test_every_example_relationship_has_both_join_fields() -> None:
    graph = downstream_datasets(read_semantic(EXAMPLE))
    count = 0
    for dataset in read_repo(EXAMPLE / "semantic"):
        for (
            left,
            field,
            right,
            key,
            active,
            direction,
            operator,
        ) in dataset.relationships:
            count += 1
            node = graph.nodes[
                f"relationship:{dataset.name}/{left}.{field}>{right}.{key}"
            ]
            assert node.dataset == dataset.name
            assert node.attrs == {
                "from": {"model": left, "field": field},
                "to": {"model": right, "field": key},
                "active": active,
                "direction": direction,
                "cardinality": "many_to_one" if operator == ">" else "one_to_one",
            }
            assert (
                Edge(node.id, f"dimension:{left}.{field}", "column", "joins")
                in graph.edges
            )
            assert (
                Edge(node.id, f"dimension:{right}.{key}", "column", "joins")
                in graph.edges
            )
    assert (
        count == len([n for n in graph.nodes.values() if n.kind == "relationship"]) > 0
    )
    assert any(
        n.dataset == "ecommerce_returns" and n.attrs.get("direction") == "one_way"
        for n in graph.nodes.values()
    )


@pytest.mark.parametrize("target", ["absent.id", "b.absent"])
def test_unknown_relationship_end_is_refused(tmp_path: Path, target: str) -> None:
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/test.dataset.aml").write_text(
        "Model a { dimension id {} } Model b { dimension id {} } "
        "Dataset sales { models: [a, b] relationships: ["
        f"relationship(a.id > {target}, true)] }}"
    )
    with pytest.raises(GraphError, match=f"sales.*{target}"):
        read_semantic(tmp_path)


@pytest.mark.parametrize("operator", ["<", "=", "==", ">=", "<=", "!="])
@pytest.mark.parametrize(
    "arguments", ["true, 'one_way'", "active: true, direction: 'one_way'"]
)
def test_a_one_to_one_inline_join_is_no_catalog_relationship(
    tmp_path: Path, operator: str, arguments: str
) -> None:
    # anfra 0.24.0 accepts relationship(a.x < b.y, ...) and the other operators
    # here, and shows each as one_to_one whatever its condition compiles to, so
    # the catalog writes no relationship and names the join's models for the
    # API to leave undecided.
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/test.dataset.aml").write_text(
        "Model a { dimension id {} } Model b { dimension id {} } "
        "Dataset sales { models: [a, b] relationships: ["
        f"relationship(b . id {operator} a. id, {arguments})] }}"
    )
    (dataset,) = [b for b in read_repo(tmp_path / "semantic") if b.kind == "dataset"]
    assert dataset.relationships == (("b", "id", "a", "id", True, "one_way", operator),)
    assert dataset.equality_joins() == ()
    graph = downstream_datasets(read_semantic(tmp_path))
    assert [n for n in graph.nodes.values() if n.kind == "relationship"] == []
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_joins"] == [["a", "b"]]
    assert graph.nodes["dataset:sales"].attrs["interval_joins"] == []
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_join_states"] == [
        {"name": None, "models": ["a", "b"], "active": True}
    ]


def test_one_to_one_inactive_relationship(tmp_path: Path) -> None:
    (tmp_path / "semantic").mkdir()
    (tmp_path / "semantic/test.dataset.aml").write_text(
        "Model a { dimension id {} } Model b { dimension id {} } "
        "Dataset sales { models: [a, b] relationships: ["
        "relationship(a.id - b.id, false, 'one_way')] }"
    )
    graph = downstream_datasets(read_semantic(tmp_path))
    assert graph.nodes["relationship:sales/a.id>b.id"].attrs == {
        "from": {"model": "a", "field": "id"},
        "to": {"model": "b", "field": "id"},
        "active": False,
        "direction": "one_way",
        "cardinality": "one_to_one",
    }


def test_every_example_relationship_matches_the_api_attrs_contract() -> None:
    relationships = [
        node
        for node in read_semantic(EXAMPLE).nodes.values()
        if node.kind == "relationship"
    ]
    assert relationships
    for node in relationships:
        attrs = node.attrs
        assert set(attrs) == {"from", "to", "cardinality", "active", "direction"}
        for name in ("from", "to"):
            end = attrs[name]
            assert isinstance(end, dict)
            assert set(end) == {"model", "field"}
            assert all(isinstance(value, str) and value for value in end.values())
        assert attrs["cardinality"] in {"many_to_one", "one_to_one"}
        assert isinstance(attrs["active"], bool)
        assert attrs["direction"] in {"two_way", "one_way"}


MODELS = (
    "Model orders { dimension order_id {} dimension warehouse_id {} "
    "dimension order_date {} } "
    "Model rates { dimension rate_id {} dimension valid_from {} "
    "dimension valid_to {} } "
    "Model shipments { dimension order_id {} dimension warehouse_id {} } "
)
OVERLAP = (
    "Relationship order_rate { type: 'many_to_many' from: r(orders.order_id) "
    "to: r(rates.rate_id) match: @aql orders.order_date >= rates.valid_from "
    "and orders.order_date < rates.valid_to ;; } "
)
COMPOSITE = (
    "Relationship order_shipment { type: 'many_to_one' from: r(orders.order_id) "
    "to: r(shipments.order_id) "
    "on { from: r(orders.warehouse_id) to: r(shipments.warehouse_id) } } "
)
BOTH = "relationship(order_rate, true), relationship(order_shipment, true)"


def standalone(tmp_path: Path, use: str) -> Path:
    (tmp_path / "semantic").mkdir()
    path = tmp_path / "semantic/test.dataset.aml"
    path.write_text(
        MODELS
        + OVERLAP
        + COMPOSITE
        + "Dataset sales { models: [orders, rates, shipments] relationships: ["
        + use
        + "] }"
    )
    return path


def test_a_composite_key_join_is_one_relationship_on_its_first_pair(
    tmp_path: Path,
) -> None:
    standalone(tmp_path, "relationship(order_shipment, true, 'one_way')")
    graph = downstream_datasets(read_semantic(tmp_path))
    node = graph.nodes["relationship:sales/order_shipment"]
    assert node.attrs == {
        "from": {"model": "orders", "field": "order_id"},
        "to": {"model": "shipments", "field": "order_id"},
        "active": True,
        "direction": "one_way",
        "cardinality": "many_to_one",
    }
    # The graph joins two fields per relationship: the first pair; the extra
    # pair's columns are checked (below) but carry no edge.
    for key in ("orders.order_id", "shipments.order_id"):
        assert Edge(node.id, f"dimension:{key}", "column", "joins") in graph.edges


@pytest.mark.parametrize("active", [True, False])
def test_an_interval_join_is_checked_but_is_no_catalog_relationship(
    tmp_path: Path, active: bool
) -> None:
    """The API's relationship contract has no many_to_many cardinality, so the
    join's columns are checked and the join is left out of the catalog."""
    standalone(tmp_path, f"relationship(order_rate, {str(active).lower()})")
    graph = downstream_datasets(read_semantic(tmp_path))
    assert [n for n in graph.nodes.values() if n.kind == "relationship"] == []
    # The dataset names the join's models, so the API's filter reach, which
    # walks catalog relationships, leaves a field near them unchecked.
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_joins"] == [
        ["orders", "rates"]
    ]
    assert graph.nodes["dataset:sales"].attrs["interval_joins"] == [
        ["orders", "rates", active]
    ]
    # And by the name a metric switches it with.
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_join_states"] == [
        {"name": "order_rate", "models": ["orders", "rates"], "active": active}
    ]


def test_a_pair_joined_by_more_than_an_interval_is_no_interval_join(
    tmp_path: Path,
) -> None:
    standalone(
        tmp_path,
        "relationship(order_rate, true), "
        "relationship(rates.rate_id = orders.order_id, false)",
    )
    attrs = downstream_datasets(read_semantic(tmp_path)).nodes["dataset:sales"].attrs
    assert attrs["uncatalogued_joins"] == [["orders", "rates"]]
    assert attrs["interval_joins"] == []
    # Each join keeps its own state, though they join the same two models.
    assert attrs["uncatalogued_join_states"] == [
        {"name": "order_rate", "models": ["orders", "rates"], "active": True},
        {"name": None, "models": ["orders", "rates"], "active": False},
    ]


def test_a_dataset_whose_joins_are_all_catalogued_names_none(
    tmp_path: Path,
) -> None:
    standalone(tmp_path, "relationship(order_shipment, true)")
    graph = downstream_datasets(read_semantic(tmp_path))
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_joins"] == []
    assert graph.nodes["dataset:sales"].attrs["uncatalogued_join_states"] == []


@pytest.mark.parametrize(
    ("old", "new", "unknown"),
    [
        ("to: r(rates.rate_id)", "to: r(rates.absent)", "rates.absent"),
        (
            "from: r(orders.order_id) to: r(rates",
            "from: r(gone.id) to: r(rates",
            "gone",
        ),
        ("< rates.valid_to", "< rates.nope", "rates.nope"),
        (
            "rates.valid_from and",
            "rates.valid_from and orders.nope = 1 and",
            "orders.nope",
        ),
        ("to: r(shipments.warehouse_id)", "to: r(shipments.nope)", "shipments.nope"),
    ],
)
def test_a_join_naming_a_column_that_is_not_there_is_refused(
    tmp_path: Path, old: str, new: str, unknown: str
) -> None:
    path = standalone(tmp_path, BOTH)
    assert old in path.read_text()
    path.write_text(path.read_text().replace(old, new, 1))
    with pytest.raises(GraphError, match=f"sales.*{unknown}"):
        read_semantic(tmp_path)


def test_a_join_to_a_model_the_dataset_does_not_list_is_refused(
    tmp_path: Path,
) -> None:
    path = standalone(tmp_path, "relationship(order_shipment, true)")
    text = path.read_text()
    path.write_text(
        text.replace("models: [orders, rates, shipments]", "models: [orders]")
    )
    with pytest.raises(GraphError, match=r"sales.*shipments"):
        read_semantic(tmp_path)
