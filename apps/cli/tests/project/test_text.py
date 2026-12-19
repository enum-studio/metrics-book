"""The one cut every long text goes through."""

import pytest

from metrics_book.text import cut

MEGABYTE = 1_000_000


@pytest.mark.parametrize(
    ("text", "limit", "expected"),
    [
        ("net sales", 9, "net sales"),
        ("net sales", 10, "net sales"),
        ("net sales, per day", 11, "net sales,…"),
        ("net sales per day", 12, "net sales…"),
        ("net sales per day", 11, "net sales…"),
        ("net sales per day", 10, "net sales…"),
        # A word over half of what is kept is cut inside, not dropped.
        ("net sales per day", 9, "net sale…"),
        ("see " + "x" * 20, 12, "see xxxxxxx…"),
    ],
)
def test_a_long_text_ends_at_a_whole_word(text: str, limit: int, expected: str) -> None:
    assert cut(text, limit) == expected


@pytest.mark.parametrize(
    "text",
    ["word " * (MEGABYTE // 5), "x" * MEGABYTE, "كلمة " * MEGABYTE, "😀" * MEGABYTE],
)
@pytest.mark.parametrize("in_bytes", [False, True])
def test_a_megabyte_is_cut_to_the_limit_in_either_measure(
    text: str, in_bytes: bool
) -> None:
    shown = cut(text, 8000, in_bytes=in_bytes)

    assert shown.endswith("…")
    assert len(shown.encode() if in_bytes else shown) <= 8000
    assert text.startswith(shown.removesuffix("…"))


def test_bytes_are_counted_at_the_boundary() -> None:
    assert cut("é" * 4000, 8000, in_bytes=True) == "é" * 4000
    over = cut("é" * 4001, 8000, in_bytes=True)
    assert over == "é" * 3998 + "…"
    assert len(over.encode()) == 7999
