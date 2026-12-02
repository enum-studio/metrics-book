from pathlib import Path

import pytest

from metrics_book.verify.pr_body import expected_changes

HEAD = "## expected_changes\n"


@pytest.mark.parametrize(
    "body,expected",
    [
        ("<!-- ignore -->\nNONE", frozenset()),
        ("<!--\nmulti\nline -->\n\nnone\n", frozenset()),
        (
            "- `net_sales`: refunds now count\n- orders: new tax rule",
            frozenset({"net_sales", "orders"}),
        ),
        ("- net_sales: reason <!-- hidden -->", frozenset({"net_sales"})),
    ],
)
def test_pr_section(body: str, expected: frozenset[str]) -> None:
    text = HEAD + body + "\n## Next\n- ignored: after the section"
    assert expected_changes(text) == expected


def test_a_fence_cannot_stand_in_for_the_section() -> None:
    forged = (
        "```\n## expected_changes\n- net_sales: forged\n## Other\n```\n"
        + HEAD
        + "none\n"
    )
    assert expected_changes(forged) == frozenset()
    tilde = "~~~~\n## expected_changes\n- net_sales: forged\n~~~~\n" + HEAD + "none"
    assert expected_changes(tilde) == frozenset()


def test_a_comment_cannot_stand_in_for_the_section() -> None:
    assert expected_changes("<!--\n" + HEAD + "- a: b\n-->\n" + HEAD + "none") == (
        frozenset()
    )


@pytest.mark.parametrize(
    "body",
    [
        "none",
        HEAD,
        HEAD + "prose",
        HEAD + "- sales\n",
        HEAD + "- sales:\n",
        HEAD + "* sales: reason",
        HEAD + "1. sales: reason",
        HEAD + "  - sales: reason",
        HEAD + "- Sales: reason",
        HEAD + "- sales: reason\nprose",
        HEAD + "none\n- sales: reason",
        HEAD + "- sales: reason\nnone",
        HEAD + "```\n- sales: reason\n```",
        HEAD + "none\n" + HEAD + "none",
        HEAD + "- a: b\n## Other\n" + HEAD + "- c: d",
        "```\n" + HEAD + "none\n```",
    ],
)
def test_unreadable_pr(body: str) -> None:
    with pytest.raises(ValueError):
        expected_changes(body)


@pytest.mark.parametrize(
    "heading",
    [
        "## expected_changes ##",
        "  ## expected_changes",
        "expected_changes\n----------------",
    ],
)
def test_markdown_heading_variants_cannot_hide_a_duplicate(heading: str) -> None:
    with pytest.raises(ValueError):
        expected_changes(HEAD + "- sales: reason\n## Other\n" + heading + "\nnone")


def test_fences_in_the_section_are_ignored() -> None:
    assert (
        expected_changes(
            HEAD + "none\n```\n## expected_changes\n- sales: forged\n```\n"
        )
        == frozenset()
    )


@pytest.mark.parametrize(
    "body",
    [
        "<style>\n" + HEAD + "- net_sales: hidden\n",
        "<details>\nhidden\n</details>\n\n" + HEAD + "- net_sales: hidden\n",
        HEAD + "- net_sales: <span>hidden</span>\n",
        "Text <span>hidden</span>\n\n" + HEAD + "none\n",
    ],
    ids=["unclosed-style", "details-before", "inline-in-section", "inline-before"],
)
def test_raw_html_before_or_inside_the_section_is_unreadable(body: str) -> None:
    with pytest.raises(
        ValueError,
        match=r"Raw HTML before or inside.*cannot be read reliably",
    ):
        expected_changes(body)


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
def test_the_pull_request_template_allows_its_html_comments(newline: str) -> None:
    template = Path(__file__).resolve().parents[4] / ".github/pull_request_template.md"
    assert expected_changes(template.read_text().replace("\n", newline)) == frozenset()


def test_raw_html_after_the_section_does_not_hide_it() -> None:
    body = HEAD + "- net_sales: visible\n\n## Other\n<details>\nhidden\n"
    assert expected_changes(body) == frozenset({"net_sales"})


@pytest.mark.parametrize(
    "body",
    [
        "<!-- x --><!--\n\n" + HEAD + "- net_sales: forged\n",
        "> <!-- note\n\n" + HEAD + "- net_sales: forged\n",
        "<!--><details><summary>none</summary>-->\n\n" + HEAD + "- net_sales: forged\n",
        "<!---><details>-->\n\n" + HEAD + "- net_sales: forged\n",
        "text <!-- --!><details>--> text\n\n" + HEAD + "- net_sales: forged\n",
        ">" * 20 + " <!-- x\n\n" + HEAD + "- net_sales: forged\n",
        "\ufeff<!-- x\n\n" + HEAD + "- net_sales: forged\n",
        HEAD + "- t<!--\n\n-->otal_net_sales_excl_vat: forged\n",
        "<!-- x -->\f<!--\n\n" + HEAD + "- net_sales: forged\n",
    ],
    ids=[
        "closed-then-open",
        "open-in-blockquote",
        "abrupt-close",
        "abrupt-dash-close",
        "bang-close",
        "twenty-blockquotes",
        "byte-order-mark",
        "split-name",
        "form-feed-then-open",
    ],
)
def test_comments_cannot_hide_a_metric_name(body: str) -> None:
    with pytest.raises(ValueError):
        expected_changes(body)


def test_a_byte_order_mark_refuses_before_parsing_the_section() -> None:
    with pytest.raises(
        ValueError, match=r"^A pull request body cannot start with a byte order mark\.$"
    ):
        expected_changes("\ufeff" + HEAD + "none\n")


@pytest.mark.parametrize(
    "body",
    [
        "<!-- note -->\n\n" + HEAD + "- net_sales: visible\n",
        HEAD + "<!-- note -->\n- net_sales: visible\n",
    ],
    ids=["above", "inside"],
)
def test_ordinary_closed_comments_keep_the_visible_names(body: str) -> None:
    assert expected_changes(body) == frozenset({"net_sales"})
