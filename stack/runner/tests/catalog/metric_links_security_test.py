from collections.abc import Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    GraphError,
    Node,
    input_hash,
)
from metrics_book_runner.catalog.search_text import search_text
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import catalog as catalog_job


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


def _linking(description: str, kind: str = "metric") -> str:
    """The search text of sales.a, or of a term, that links finance.b and sales.c."""
    linking = Node(
        "metric:sales.a" if kind == "metric" else "term:a",
        kind,
        "semantic",
        "a",
        dataset="sales" if kind == "metric" else None,
        description=description,
    )
    targets = [
        Node("metric:finance.b", "metric", "semantic", "b", dataset="finance"),
        Node("metric:sales.c", "metric", "semantic", "c", dataset="sales"),
        Node("metric:sales.d", "metric", "semantic", "d", dataset="sales"),
    ]
    edges = [
        Edge(linking.id, target.id, "column", "mentions")
        for target in targets[:2]
        if kind == "metric"
    ]
    return search_text(Graph([linking, *targets], edges), linking)


B, C = "/catalog/metrics/finance/b", "/catalog/metrics/sales/c"


def test_search_text_shows_the_words_of_same_dataset_links_alone() -> None:
    text = _linking(f"Use [secret words]({B}), or [open words]({C}).")
    assert text == "a\nUse another metric, or open words.\nAliases: none"


@pytest.mark.parametrize(
    "link",
    [
        # No such metric, a metric under another dataset's address, and one of the
        # same dataset that the text does not link in the graph.
        "[secret words](/catalog/metrics/finance/gone)",
        "[secret words](/catalog/metrics/sales/b)",
        "[secret words](/catalog/metrics/sales/d)",
    ],
)
def test_search_text_hides_a_link_the_graph_does_not_hold(link: str) -> None:
    assert _linking(f"Use {link}.") == "a\nUse another metric.\nAliases: none"


def test_search_text_of_a_term_shows_no_metric_link() -> None:
    text = _linking(f"Use [secret words]({B}) or [open words]({C}).", "term")
    assert text == "a\nUse another metric or another metric.\nAliases: none"


OTHER_SPELLINGS = [
    f'[secret words]({B} "title")',
    f"[secret words](<{B}>)",
    f"[secret words][b]\n\n[b]: {B}",
    f"[secret [words]]({B})",
    f"[secret\nwords]({B})",
    f"![secret words]({B})",
    f"`[secret words]({B})`",
    rf"\[secret words]({B})",
    "[secret words](/catalog/metrics/finance/%62)",
    "[secret words](/catalog%2Fmetrics/finance/b)",
    "[secret words](/catalog/metrics/finance/&#98;)",
    r"[secret words](/catalog\/metrics/finance/b)",
    "[secret words](/Catalog/Metrics/finance/b)",
    "[secret words](/catalog//metrics/finance/b)",
    "[secret words](/catalog/terms/../metrics/finance/b)",
    f"[secret words]({B}#aql)",
    f"[secret words](https://metrics.example.com{B})",
    f"<a href='{B}'>secret words</a>",
]


@pytest.mark.parametrize("link", OTHER_SPELLINGS)
def test_search_text_gives_nothing_of_a_link_spelled_another_way(link: str) -> None:
    """What the build refuses can still stand in a text nobody checked, such as a dbt
    description."""
    for kind in ("metric", "term"):
        text = _linking(f"Use {link}.", kind)
        assert text == "a\nanother metric\nAliases: none"


@pytest.mark.parametrize("link", OTHER_SPELLINGS)
@pytest.mark.parametrize("owner", ["metric a", "dimension a", "dataset"])
def test_parser_refuses_another_spelling_before_publishing(
    tmp_path: Path, link: str, owner: str
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    written = link.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n")
    text = f"description: '{written}'"
    fields = text if owner == "dataset" else f"{owner} {{ {text} }}"
    (folder / "sales.dataset.aml").write_text(f"Dataset sales {{ {fields} }}")
    (folder / "finance.dataset.aml").write_text("Dataset finance { metric b {} }")
    with pytest.raises(GraphError, match="literally"):
        read_semantic(tmp_path)


def test_parser_refuses_an_address_with_the_wrong_dataset(tmp_path: Path) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text(
        "Dataset sales { metric a { description: '[x](/catalog/metrics/sales/b)' } }"
    )
    (folder / "finance.dataset.aml").write_text("Dataset finance { metric b {} }")
    with pytest.raises(GraphError, match="unknown metric link sales/b"):
        read_semantic(tmp_path)


def test_a_summary_never_ends_inside_a_link(tmp_path: Path) -> None:
    from metrics_book_runner.catalog.semantic import description_attrs

    link = f"[Secret vs. plan]({B})"
    attrs = description_attrs(f"Compare {link} first. Then more.")
    assert attrs["summary"] == f"Compare {link} first."
    attrs = description_attrs(f"A band.\n**Aliases:** Tier, [Secret, band]({B}), Level")
    assert attrs["aliases"] == ["Tier", "Level"]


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
        (
            "**Definition:** Sales. Also called AOV, basket size or "
            "[secret or margin](/catalog/metrics/finance/secret_margin)."
        ),
        (
            "**Definition:** Sales. Also called obsolete alias.\n\n**Also called:** "
            "AOV, basket size, [secret, margin](/catalog/metrics/finance/secret_margin)"
        ),
    ],
    ids=["legacy_sentence", "explicit_section", "sentence_link", "section_link"],
)
def test_aliases_never_hold_links(description: str) -> None:
    from metrics_book_runner.catalog.semantic import description_attrs

    assert description_attrs(description, metric=True)["aliases"] == [
        "AOV",
        "basket size",
    ]


@pytest.mark.parametrize(
    "link", ["[[secret_margin]]", "[margin](/catalog/metrics/finance/secret_margin)"]
)
def test_a_short_name_never_holds_a_link(link: str) -> None:
    from metrics_book_runner.catalog.semantic import description_attrs

    attrs = description_attrs(
        f"**Definition:** Sales.\n**Short name:** {link}", metric=True
    )
    assert (attrs["short_name"], attrs["aliases"]) == (None, [])


ONE_DATASETS_TEXT = """
      A band of orders.
      Cut at 12 percent.
      **Aliases:** Tier
      **Not the same as:** The band cut at 12 percent.
      **Group:** Cut at 12 percent.
      **Hidden:** Cut at 12 percent.
      **Policy tags:** Cut at 12 percent.
    """


def _described(tmp_path: Path) -> Graph:
    """Two datasets list one model; the model declares `day`, and the file of
    sales declares `band` on it with the same text."""
    folder = tmp_path / "semantic"
    folder.mkdir()
    text = f"description: '''{ONE_DATASETS_TEXT}'''"
    (folder / "orders.model.aml").write_text(
        f"Model orders {{ dimension day {{ label: 'Day' {text} "
        "definition: @sql {{ #SOURCE.day }} ;; } }"
    )
    (folder / "sales.dataset.aml").write_text(
        f"Dataset sales {{ models: [orders] dimension band {{ model: orders "
        f"label: 'Band' {text} definition: @aql orders.day | month() ;; }} }}"
    )
    (folder / "finance.dataset.aml").write_text("Dataset finance { models: [orders] }")
    return read_semantic(tmp_path)


def test_search_indexes_one_datasets_dimension_by_names_and_summary_alone(
    tmp_path: Path,
) -> None:
    graph = _described(tmp_path)
    own = search_text(graph, graph.nodes["dimension:orders.band"])
    assert own == "Band\nA band of orders.\nAliases: Tier"
    # The model's own dimension is every reader's, so its text is found.
    assert "12 percent" in search_text(graph, graph.nodes["dimension:orders.day"])


@pytest.mark.parametrize("declared", [True, None, "false", 0])
def test_search_text_needs_an_explicit_false_to_index_a_description(
    declared: object,
) -> None:
    def indexed(attrs: dict[str, object]) -> str:
        node = Node(
            "dimension:orders.band",
            "dimension",
            "semantic",
            "band",
            description="Cut at 12 percent.",
            attrs=attrs,
        )
        return search_text(Graph([node]), node)

    assert indexed({"defined_in_dataset": declared}) == "band\nAliases: none"
    assert indexed({}) == "band\nAliases: none"
    long = indexed({"summary": "x" * 300, "defined_in_dataset": declared})
    assert long == f"band\n{'x' * 240}\nAliases: none"
    assert "12 percent" in indexed({"defined_in_dataset": False})


def test_a_section_of_a_description_never_becomes_another_attribute(
    tmp_path: Path,
) -> None:
    graph = _described(tmp_path)
    for name in ("day", "band"):
        attrs = graph.nodes[f"dimension:orders.{name}"].attrs
        assert attrs["not_the_same_as"] == "The band cut at 12 percent."
        assert attrs["hidden"] is False
        assert not {"group", "policy_tags"} & attrs.keys()


def test_a_change_of_the_text_rules_alone_is_no_skipped_sync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A sync is skipped when its input hash is the last one's, so the rules that
    build the search text are an input: without them an upgrade under the same
    project commit would keep the old index."""
    hashed: dict[str, bytes] = {}

    def recorded(parts: Mapping[str, bytes]) -> str:
        hashed.update(parts)
        return input_hash(parts)

    monkeypatch.setattr(catalog_job, "input_hash", recorded)
    stack = SimpleNamespace(
        publish_model_sql=False,
        publish_compiled_model_sql=False,
        search_provider=None,
        search_model=None,
    )
    project = SimpleNamespace(root=tmp_path, stack=stack)
    digest = catalog_job.hash_inputs(
        cast(JobContext, SimpleNamespace(project=project)),
        Graph(),
        {"metadata": {"project_name": "shop"}, "nodes": {}, "sources": {}},
        {"nodes": {}, "sources": {}},
        Graph(),
        words_only=True,
    )
    assert input_hash({**hashed, "description_text_rule": b"0"}) != digest
    hashed.pop("description_text_rule")
    assert input_hash(hashed) != digest
