"""The literals the api writes into a shown values query read back as their values.

apps/api/test/aql-literals.json pins what aqlLiteral (apps/api/src/services/
metric-values-data.ts) writes for each value; the api's unit test checks it
writes exactly those. Here AML's own tokenizer reads each literal: one string
token, the whole literal, whose escapes read back as exactly the value.
"""

import json
from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import TOKEN, unescape

PAIRS = json.loads(
    (Path(__file__).parents[4] / "apps/api/test/aql-literals.json").read_text()
)


@pytest.mark.parametrize("pair", PAIRS, ids=[repr(pair["value"]) for pair in PAIRS])
def test_a_shown_literal_is_one_string_that_reads_back_as_its_value(
    pair: dict[str, str],
) -> None:
    literal = pair["literal"]
    tokens = [token for token in TOKEN.finditer(literal) if token.lastgroup != "skip"]
    assert [token.lastgroup for token in tokens] == ["string"]
    assert tokens[0].group() == literal
    assert unescape(literal[1:-1], Path("shown.aql"), 1) == pair["value"]


def test_the_pinned_values_hold_every_escape() -> None:
    held = "".join(pair["value"] for pair in PAIRS)
    assert set("\\'$\n\r\t") <= set(held)
