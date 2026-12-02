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
