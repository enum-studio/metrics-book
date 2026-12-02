"""What the anfra check reads out of a report's HTML, with no Docker."""

import pytest
from anfra_check_support import REPORT

from metrics_book.anfra_check.reports import declarations


def test_the_example_report_declares_a_query_and_a_filter_but_not_a_manual_filter() -> (
    None
):
    found, problems = declarations(REPORT)

    assert problems == []
    assert [(d.kind, d.name, d.dataset, d.line) for d in found] == [
        ("query", "trend", "sales", 6),
        ("filter", "country", "sales", 15),
    ]
    assert "measures { total_net_sales }" in found[0].text
    assert found[1].text == "fct_orders.country_code"


def test_quotes_comments_and_other_key_order_are_read() -> None:
    html = """
    app.createQuery("a", {
      // the owner's note, with an apostrophe and a `backtick
      aql: 'explore { measures { m } }', /* don't */
      dataset: "d",
      pageSize: 10,
    });
    """

    found, problems = declarations(html)

    assert problems == []
    assert [(d.name, d.dataset, d.text) for d in found] == [
        ("a", "d", "explore { measures { m } }")
    ]


@pytest.mark.parametrize(
    "call",
    [
        "createQuery(name, { dataset: 'd', aql: `x` })",
        "createQuery('q', { dataset: d, aql: `x` })",
        "createQuery('q', { dataset: 'd', aql: `x ${y}` })",
        "createQuery('q', { dataset: 'd' })",
        "createQuery('q', options)",
        "createFilter('f', { dataset: d, field: 'a.b' })",
        "createFilter('f', { dataset: 'd', field: field })",
        "createFilter('f', { field: 'a.b' })",
    ],
)
def test_anything_but_literals_is_a_problem_on_the_line_of_its_call(call: str) -> None:
    found, problems = declarations(f"\n\napp.{call};\n")

    assert found == []
    assert [problem.line for problem in problems] == [3]


def test_a_declarations_line_is_where_its_text_starts() -> None:
    html = "x\napp.createQuery('q', {\n  dataset: 'd',\n  aql: `\n    a\n  `,\n});"

    ((query,), _) = declarations(html)

    assert query.line == 4
