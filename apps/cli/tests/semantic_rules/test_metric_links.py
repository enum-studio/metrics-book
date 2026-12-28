"""A link to a metric has one spelling, and it names a metric where it is
(docs/specs/2026-12-28-markdown-metric-links.md)."""

from pathlib import Path

import pytest

from metrics_book.conventions.model import Conventions
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.links import METRIC_LINK, metric_link
from metrics_book.semantic_rules.rules import (
    Problem,
    check_aml,
    hint_metrics,
    linked_metrics,
    metric_aliases,
    metric_link_spelling,
    metric_links,
)
from metrics_book.semantic_rules.terms import check_terms

ADDRESS = "/catalog/metrics/sales/net_sales"
LINK = f"[net sales]({ADDRESS})"
OTHER_SPELLINGS = [
    f'[net sales]({ADDRESS} "Sales")',
    f"[net sales](<{ADDRESS}>)",
    f"[net sales]( {ADDRESS} )",
    f"[net sales][n]\n\n[n]: {ADDRESS}",
    f"[n]\n\n[n]: {ADDRESS}",
    f"[net [sales]]({ADDRESS})",
    rf"[net \[sales\]]({ADDRESS})",
    f"[net\nsales]({ADDRESS})",
    f"[]({ADDRESS})",
    f"[ ]({ADDRESS})",
    f"![net sales]({ADDRESS})",
    f"`{LINK}`",
    f"```\n{LINK}\n```",
    rf"\{LINK}",
    rf"\\{LINK}",
    rf"[net sales\\]({ADDRESS})",
    rf"[net sales]\({ADDRESS})",
    "[net sales](/catalog/metrics/sales/net%5Fsales)",
    "[net sales](/catalog/metrics%2Fsales/net_sales)",
    r"[net sales](/catalog/metrics/sales/net\_sales)",
    "[net sales](/catalog/metrics/sales/net&#95;sales)",
    "[net sales](&#47;catalog/metrics/sales/net_sales)",
    "[net sales](/catalog/metrics&#37;2Fsales/net_sales)",
    "[net sales](/cata\u200blog/metrics/sales/net_sales)",
    r"[net sales](/catalog\metrics/sales/net_sales)",
    "[net sales](catalog/metrics/sales/net_sales)",
    "[net sales](/Catalog/Metrics/sales/net_sales)",
    "[net sales](/catalog//metrics/sales/net_sales)",
    "[net sales](/catalog/./metrics/sales/net_sales)",
    "[net sales](/catalog/terms/../metrics/sales/net_sales)",
    "[net sales](/catalog/metrics/sales/net_sales/)",
    "[net sales](/catalog/metrics/sales/net_sales#aql)",
    "[net sales](/catalog/metrics/sales/net_sales?tab=aql)",
    "[net sales](/catalog/metrics/net_sales)",
    "[net sales](https://metrics.example.com/catalog/metrics/sales/net_sales)",
    "[net sales](//metrics.example.com/catalog/metrics/sales/net_sales)",
    "<https://metrics.example.com/catalog/metrics/sales/net_sales>",
    f'<a href="{ADDRESS}">net sales</a>',
    f"Read {ADDRESS} first.",
    f"{LINK} and [the same]({ADDRESS} 'again')",
]


LIST = (
    "`[[1, 2]]` in code marks, or a link in the form "
    "[words](/catalog/metrics/<dataset>/<metric>)"
)


def aml(text: str, *, field: str = "metric other") -> str:
    """sales.net_sales, stock.units_left and one more field with the text."""
    return (
        "Dataset sales { models: [orders]\n"
        "metric net_sales { label: 'Net sales' }\n"
        f"{field} {{ label: 'Other' description: '''\n{text}\n''' }} }}\n"
        "Dataset stock { metric units_left { label: 'Units left (now) [all]'\n"
        "description: '''**Short name:** Stock''' } }"
    )


def link_problems(tmp_path: Path, text: str) -> list[Problem]:
    (tmp_path / "terms").mkdir(exist_ok=True)
    (tmp_path / "terms/churn.md").write_text("")
    root = tmp_path / "semantic"
    root.mkdir(exist_ok=True)
    (root / "all.aml").write_text(text)
    codes = {"semantic.metric_link_spelling", "unknown_metric_link"}
    return [p for p in check_aml(root, read_repo(root)) if p.code in codes]


@pytest.mark.parametrize("text", OTHER_SPELLINGS)
def test_every_other_spelling_is_refused_with_the_link_to_write(
    tmp_path: Path, text: str
) -> None:
    assert metric_link_spelling(text) is not None
    assert metric_links(text) == set()
    (found,) = link_problems(tmp_path, aml(text.replace("\\", "\\\\")))
    assert (found.code, found.field) == ("semantic.metric_link_spelling", "description")
    assert METRIC_LINK.search(found.suggestion) or "<dataset>" in found.suggestion


@pytest.mark.parametrize(
    "text",
    [
        LINK,
        f"**{LINK}**, {LINK}: and more",
        f"[Net sales (excl VAT) & more]({ADDRESS}).",
        f"[**net** sales]({ADDRESS})",
        f"| a | b |\n|---|---|\n| {LINK} | x |",
        f"See [{LINK}].",
        "No link, /catalog/terms/term:churn and [a](https://example.com/metrics/).",
        "`[[net_sales]]` was the old form.",
    ],
)
def test_the_one_spelling_and_other_texts_pass(tmp_path: Path, text: str) -> None:
    assert metric_link_spelling(text) is None
    assert link_problems(tmp_path, aml(text.replace("\\", "\\\\"))) == []


@pytest.mark.parametrize(
    ("text", "code", "suggestion"),
    [
        (
            "[our stock](/catalog/metrics/sales/units_left)",
            "unknown_metric_link",
            "[our stock](/catalog/metrics/stock/units_left)",
        ),
        ("[x](/catalog/metrics/sales/net_sale)", "unknown_metric_link", "Net sales"),
        ("[x](/catalog/metrics/stok/units_lef)", "unknown_metric_link", "Stock"),
        ("[[net_sales]]", "semantic.metric_link_spelling", "Net sales"),
        ("[[stock.units_left]]", "semantic.metric_link_spelling", "Stock"),
        ("[[Net sales]]", "semantic.metric_link_spelling", "Net sales"),
        ("[[net_sale]]", "semantic.metric_link_spelling", "Net sales"),
        ("Rows like [[1, 2]].", "semantic.metric_link_spelling", LIST),
        (
            "[[churn]]",
            "semantic.metric_link_spelling",
            "[churn](/catalog/terms/term:churn)",
        ),
    ],
)
def test_the_suggestion_is_the_link_to_write(
    tmp_path: Path, text: str, code: str, suggestion: str
) -> None:
    links = {
        "Net sales": "[Net sales](/catalog/metrics/sales/net_sales)",
        "Stock": "[Stock](/catalog/metrics/stock/units_left)",
    }
    (found,) = link_problems(tmp_path, aml(text))
    assert found.code == code
    assert found.suggestion == links.get(suggestion, suggestion)
    assert found.suggestion in str(found)


def test_a_projects_own_short_name_section_names_no_metric(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "all.aml").write_text(aml("[[units_left]]"))
    own = Conventions(metric_labels=("Short name",))
    found = check_aml(root, read_repo(root), conventions=own)
    (link,) = [p for p in found if p.code == "semantic.metric_link_spelling"]
    # A bracket in a label would end the words.
    assert link.suggestion == (
        "[Units left (now) (all)](/catalog/metrics/stock/units_left)"
    )


@pytest.mark.parametrize("field", ["dimension other", "measure other"])
def test_a_fields_description_follows_the_same_rule(tmp_path: Path, field: str) -> None:
    assert link_problems(tmp_path, aml(LINK, field=field)) == []
    (old,) = link_problems(tmp_path, aml("[[net_sales]]", field=field))
    assert old.what.startswith(f"{field}: ")


def test_a_datasets_description_follows_the_same_rule(tmp_path: Path) -> None:
    text = "Dataset sales { description: 'See [[net_sales]].' metric net_sales {} }"
    (old,) = link_problems(tmp_path, text)
    assert old.what.startswith("dataset sales: ")


@pytest.mark.parametrize(
    ("text", "code"),
    [
        (LINK, None),
        ("[[net_sales]]", "semantic.metric_link_spelling"),
        (f"`{LINK}`", "semantic.metric_link_spelling"),
        ("[a](/catalog/metrics/stock/net_sales)", "unknown_metric_link"),
    ],
)
def test_a_terms_text_follows_the_same_rule(
    tmp_path: Path, text: str, code: str | None
) -> None:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "all.aml").write_text(aml("Text."))
    (tmp_path / "terms").mkdir()
    (tmp_path / "terms/churn.md").write_text(
        "---\nname: Churn\naliases: []\nrelated: []\nowner: data@example.com\n---\n"
        f"Members who left.\n\nRead {text}.\n"
    )
    found = check_terms(root, read_repo(root))
    if code is None:
        assert found == []
        return
    (problem,) = found
    assert (problem.code, problem.line, problem.field) == (code, 9, "body")
    assert problem.suggestion.endswith(f"({ADDRESS})")


@pytest.mark.parametrize(
    ("text", "left"),
    [
        ("Paid in [start, end), then [2026-01-01, 2026-02-01).", None),
        ("In [0, 30) days, [day 1, day 30) and [a] or [[b]].", None),
        (f"{LINK} and \\\\[ alone.", None),
        ("Ages [18 to 25) are young.", "[18 to 25) are young."),
        ("One.\n\nSee [the rest", "[the rest"),
    ],
)
def test_an_open_bracket_is_warned_about(
    tmp_path: Path, text: str, left: str | None
) -> None:
    link_problems(tmp_path, aml(text))
    root = tmp_path / "semantic"
    found = [
        (p.value, p.severity)
        for p in check_aml(root, read_repo(root))
        if p.code == "semantic.bracket_open"
    ]
    assert found == ([(left, "warning")] if left else [])


@pytest.mark.parametrize(
    ("words", "written"),
    [
        ("Net sales", "Net sales"),
        ("Net sales [all] (EUR)", "Net sales (all) (EUR)"),
        ("P&L", "P&L"),
        ("P&amp;L", "P and amp;L"),
        ("a *b* `c` e_f | g \\ h", "a b c e f g h"),
        ("two\nlines", "two lines"),
        ("", "Net sales"),
        ("**", "Net sales"),
        ("Share <1%", "Net sales"),
    ],
)
def test_a_name_is_written_as_plain_words(words: str, written: str) -> None:
    link = metric_link(words, "sales", "net_sales")
    assert link == f"[{written}]({ADDRESS})"
    assert METRIC_LINK.fullmatch(link) and metric_link_spelling(link) is None


@pytest.mark.parametrize(
    "aliases",
    [
        "**Also called:** AOV, [secret, margin](/catalog/metrics/finance/m), Basket",
        "**Definition:** A. Also called AOV, "
        "[secret or margin](/catalog/metrics/finance/margin) or Basket.",
        "**Also called:** AOV, [[margin]], Basket",
    ],
)
def test_no_part_of_a_link_is_another_name(aliases: str) -> None:
    assert metric_aliases(aliases) == ["AOV", "Basket"]


def test_a_page_text_names_every_metric_it_links_by_any_spelling() -> None:
    for text in (LINK, f"`{LINK}`", f'[a]({ADDRESS} "t")', f"[a]\n\n[a]: {ADDRESS}"):
        assert linked_metrics(text) == {"sales.net_sales"}
    # A name keeps its capitals: the project may hold a dataset called Sales.
    assert linked_metrics("[a](/catalog/metrics/Sales/net)") == {"Sales.net"}
    assert linked_metrics("[[a]] and `[[b]]`") == {"a"}
    assert hint_metrics("[[a]] and `[[b]]`") == {"a", "b"}
