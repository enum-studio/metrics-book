"""Labels reach the catalog: `attrs.labels` on each kind of node, report folder
labels merged in, and label names and descriptions in the search text
(docs/decisions/labels.md)."""

from pathlib import Path

import pytest

from metrics_book.project.labels import Label
from metrics_book_runner.catalog.graph import Graph, Node
from metrics_book_runner.catalog.reports import read_reports
from metrics_book_runner.catalog.search_text import search_text
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.catalog.sources import apply_source_docs
from metrics_book_runner.catalog.terms import read_terms

SHOPIFY = Label("shopify", "Data from the Shopify store.", "Shopify work.", None, None)


def write(root: Path, files: dict[str, str]) -> Path:
    for relative, text in files.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    return root


def test_aml_labels_leave_tags_and_reach_attrs_labels(tmp_path: Path) -> None:
    root = write(
        tmp_path,
        {
            "semantic/shop.dataset.aml": (
                "@tag('label:shopify')\n@tag('domain:sales')\n"
                "@tag('label:marketing')\n"
                "Dataset shop {\n  label: 'Shop'\n  models: []\n"
                "  @tag('label:shopify')\n"
                "  metric orders { definition: @aql count(1) ;; }\n}\n"
            )
        },
    )

    graph = read_semantic(root)

    dataset = graph.nodes["dataset:shop"].attrs
    assert dataset["tags"] == ["domain:sales"]
    assert dataset["labels"] == ["shopify", "marketing"]
    metric = graph.nodes["metric:shop.orders"].attrs
    assert (metric["tags"], metric["labels"]) == ([], ["shopify"])


def test_a_report_carries_its_folders_labels_then_its_own(tmp_path: Path) -> None:
    root = write(
        tmp_path,
        {
            "semantic/apps/_meta.yaml": (
                "folders:\n  sales/: {labels: [sales]}\n"
                "  sales/shop/: {labels: [shopify, sales]}\n"
            ),
            "semantic/apps/sales/shop/_meta.yaml": (
                "apps:\n  orders.html:\n    audience: [viewer]\n"
                "    owner: data@example.com\n    labels: [marketing, shopify]\n"
            ),
            "semantic/apps/sales/shop/orders.html": "<!doctype html><head></head>",
        },
    )

    report = read_reports(root).nodes["report:sales/shop/orders.html"]

    assert report.attrs["labels"] == ["sales", "shopify", "marketing"]


def test_term_labels_reach_the_catalog(tmp_path: Path) -> None:
    root = write(
        tmp_path,
        {
            "terms/cohort.md": (
                "---\nname: Cohort\naliases: []\nrelated: []\n"
                "owner: data@example.com\nlabels: [marketing]\n---\nA group.\n"
            )
        },
    )

    assert read_terms(root).nodes["term:cohort"].attrs["labels"] == ["marketing"]


def test_pipeline_labels_reach_the_source_node() -> None:
    graph = Graph([Node("source:shop", "source", "source", "shop")])

    apply_source_docs(graph, "shop", {"labels": ["shopify"]})

    assert graph.nodes["source:shop"].attrs["labels"] == ["shopify"]


@pytest.mark.parametrize("labels", ["shopify", ["Shopify"], [1], ["a"] * 21])
def test_malformed_pipeline_labels_are_left_out_and_named(labels: object) -> None:
    graph = Graph([Node("source:shop", "source", "source", "shop")])

    refused = apply_source_docs(graph, "shop", {"labels": labels})

    assert refused[0].startswith("pipelines/shop/catalog.json: labels")
    assert not graph.nodes["source:shop"].attrs.get("labels")


def test_search_text_holds_each_label_and_its_description() -> None:
    node = Node(
        "dataset:shop",
        "dataset",
        "semantic",
        "shop",
        label="Shop",
        attrs={"labels": ["shopify", "unknown"]},
    )
    graph = Graph([node])

    text = search_text(graph, node, declared={"shopify": SHOPIFY})

    assert "Labels: shopify (Data from the Shopify store.), unknown" in text
    assert "Labels" not in search_text(
        graph, Node("dataset:x", "dataset", "semantic", "x")
    )
