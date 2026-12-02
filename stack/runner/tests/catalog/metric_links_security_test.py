from pathlib import Path

import pytest

from metrics_book_runner.catalog.graph import Edge, Graph, GraphError, Node
from metrics_book_runner.catalog.search_text import search_text
from metrics_book_runner.catalog.semantic import read_semantic


def test_search_text_names_only_same_dataset_links() -> None:
    sales = Node(
        "metric:sales.a",
        "metric",
        "semantic",
        "a",
        dataset="sales",
        description="Use [[b]] or [[c]].",
    )
    graph = Graph(
        [
            sales,
            Node(
                "metric:finance.b",
                "metric",
                "semantic",
                "b",
                label="Private finance label",
                dataset="finance",
            ),
            Node(
                "metric:sales.c",
                "metric",
                "semantic",
                "c",
                label="Public sales label",
                dataset="sales",
            ),
        ],
        [
            Edge(sales.id, "metric:finance.b", "column", "mentions"),
            Edge(sales.id, "metric:sales.c", "column", "mentions"),
        ],
    )
    text = search_text(graph, sales)
    assert "Private finance label" not in text and "[[b]]" not in text
    assert "another metric" in text and "Public sales label" in text


def test_built_from_cannot_cross_datasets() -> None:
    graph = Graph(
        [
            Node("metric:sales.a", "metric", "semantic", "a", dataset="sales"),
            Node("metric:finance.b", "metric", "semantic", "b", dataset="finance"),
        ]
    )
    with pytest.raises(GraphError, match="own dataset"):
        graph.add_edge(
            Edge("metric:sales.a", "metric:finance.b", "column", "built_from")
        )


def test_parser_ignores_code_and_self_links_and_refuses_duplicate_keys(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text("""Dataset sales {
      metric a { description: '[[a]] and `[[missing]]`' definition: @aql 1 ;; }
    }""")
    assert read_semantic(tmp_path).edges == []
    (folder / "finance.dataset.aml").write_text("Dataset finance { metric a {} }")
    with pytest.raises(GraphError, match="unique"):
        read_semantic(tmp_path)


@pytest.mark.parametrize(
    "link",
    [
        r"\[\[secret_margin\]\]",
        "&#91;&#91;secret_margin&#93;&#93;",
        "&lbrack;&lbrack;secret_margin&rbrack;&rbrack;",
        r"[[secret\_margin]]",
        "<https://x.test/%5B%5Bsecret_margin%5D%5D>",
        "<mailto:%5B%5Bsecret_margin%5D%5D@x.test>",
        "[[secret&#95;margin]]",
        "Also called <https://x.test/%5B%5Bsecret_margin%5D%5D>.",
        *[
            f"{literal}\n<https://x.test/%5B%5Bsecret_margin%5D%5D>"
            for literal in (
                "[[secret_margin]]",
                "`[[secret_margin]]`",
                "```\n[[secret_margin]]\n```",
            )
        ],
        "[[secret_margin]]\n<https://x.test/%5b%5bsecret_margin%5d%5d>",
        "[[secret_margin]]\n[[secret_margin%5D%5D>",
    ],
)
def test_parser_refuses_encoded_links_before_publishing(
    tmp_path: Path, link: str
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text(
        "Dataset sales { metric a { description: '"
        + link.replace("\\", "\\\\")
        + "' } }"
    )
    (folder / "finance.dataset.aml").write_text(
        "Dataset finance { metric secret_margin { label: 'Private margin' } }"
    )
    # Reject the whole catalog before any edge or search text can be published.
    with pytest.raises(GraphError, match="literally"):
        read_semantic(tmp_path)


@pytest.mark.parametrize(
    "description",
    [
        "**Definition:** Sales. Also called AOV, basket size or [[secret_margin]].",
        (
            "**Definition:** Sales. Also called obsolete alias.\n\n"
            "**Also called:** AOV, basket size, [[secret_margin]]"
        ),
    ],
    ids=["legacy_sentence", "explicit_section"],
)
def test_aliases_never_hold_links(description: str) -> None:
    from metrics_book_runner.catalog.semantic import description_attrs

    assert description_attrs(description, metric=True)["aliases"] == [
        "AOV",
        "basket size",
    ]
