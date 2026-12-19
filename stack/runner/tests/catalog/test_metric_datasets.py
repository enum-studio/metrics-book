"""A metric of the catalog names its own dataset alone."""

from pathlib import Path

from metrics_book_runner.catalog.graph import downstream_datasets
from metrics_book_runner.catalog.semantic import read_semantic

EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"


def test_a_metric_names_no_second_dataset() -> None:
    """`mb check` asks the policy about the metric's own dataset alone for an alert
    that names a Slack channel (checks/cerbos.py). When this fails it has to ask
    about the others too, as the api does."""
    graph = downstream_datasets(read_semantic(EXAMPLE))
    metrics = [node for node in graph.nodes.values() if node.kind == "metric"]

    assert len({node.dataset for node in metrics}) > 1
    assert [node.id for node in metrics if node.datasets != (node.dataset,)] == []
