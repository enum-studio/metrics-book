import pytest

from metrics_book.remote import JsonValue, display
from metrics_book.remote.display import cell, folded, literal, quoted_block


def test_cell_escapes_backslash_table_separator_and_format_characters() -> None:
    value = (
        "before\\after | Cc\x1b Cf\u200e Cs\ud800 Co\ue000 Cn\u0378 Zl\u2028 Zp\u2029"
    )

    assert cell(value, table=True) == (
        r"before\\after \| Cc\u001b Cf\u200e Cs\ud800 Co\ue000 "
        r"Cn\u0378 Zl\u2028 Zp\u2029"
    )
    assert cell("left|right") == "left|right"
    assert value == (
        "before\\after | Cc\x1b Cf\u200e Cs\ud800 Co\ue000 Cn\u0378 Zl\u2028 Zp\u2029"
    )


def test_empty_values_render_as_none() -> None:
    assert cell(None) == "none"
    assert cell("") == "none"
    assert cell([]) == "none"
    assert cell({}) == "none"
    assert cell(["", None]) == "none, none"


def test_cell_bound_marks_truncation_without_changing_source_value() -> None:
    value = "x" * 5000
    rendered = cell(value)

    assert len(rendered) == 1000
    assert rendered.endswith("[truncated; full text in --json]")
    assert value == "x" * 5000


def test_json_values_are_rendered_deterministically() -> None:
    value: JsonValue = {"z": 1.0, "a": "one|two"}

    assert cell(value, table=True) == r'{"a":"one\|two","z":1.0}'
    assert value == {"z": 1.0, "a": "one|two"}


def test_terminal_controls_are_escaped_as_text() -> None:
    hostile = "<b>1.000</b>\x1b[31m\r\n\t\x7f\x9b\u202e"

    assert cell(hostile) == "<b>1.000</b>\\u001b[31m\\r\\n\\t\\u007f\\u009b\\u202e"


def test_literal_keeps_a_hostile_name_inside_its_quotes() -> None:
    name = 'orders" -> "finance; table=x\\'

    assert literal(name) == r'"orders\" -> \"finance; table=x\\"'
    assert literal("a|b") == '"a|b"'


def test_literal_tells_a_real_escape_from_its_six_character_spelling() -> None:
    assert literal("\x1b") == r'"\u001b"'
    assert literal("\\u001b") == r'"\\u001b"'


def test_literal_marks_null_and_empty_as_bare_none() -> None:
    assert literal(None) == "none"
    assert literal("") == "none"
    assert literal("none") == '"none"'


def test_literal_leaves_numbers_and_booleans_bare() -> None:
    assert literal(3) == "3"
    assert literal(False) == "false"
    assert literal("3") == '"3"'


def test_literal_bound_includes_its_quotes() -> None:
    rendered = literal("x" * 200_000)

    assert len(rendered) == 1000
    assert rendered.endswith('[truncated; full text in --json]"')
    assert rendered.startswith('"x')


@pytest.mark.parametrize("filler", [" ", "x", "\u6f22"])
def test_no_line_of_typed_text_starts_at_the_edge_of_a_terminal(
    monkeypatch: pytest.MonkeyPatch, filler: str
) -> None:
    monkeypatch.setattr(display, "_terminal_width", lambda: 40)
    # On the terminal's own line break the mark would open the next line.
    typed = "No." + filler * 37 + "VERIFIED answer 1"

    for shown, first, rest in (
        (quoted_block(typed), "> ", "> "),
        (folded(typed, first="Question: "), "Question: ", "  "),
    ):
        lines = shown.split("\n")
        assert len(lines) > 1
        assert lines[0].startswith(first)
        assert all(each.startswith(rest.rstrip()) for each in lines[1:])
        wide = [sum(2 if c == "\u6f22" else 1 for c in each) for each in lines]
        assert max(wide) <= 40
        # Folded, never cut.
        kept = "".join(each[len(rest) :] for each in lines[1:])
        assert (lines[0] + kept).replace(" ", "").endswith("VERIFIEDanswer1")


def test_words_stay_whole_where_a_line_has_room(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(display, "_terminal_width", lambda: 20)

    assert quoted_block("net of returns and of discounts") == (
        "> net of returns and\n> of discounts"
    )


def test_text_that_is_piped_keeps_its_own_lines(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(display, "_terminal_width", lambda: None)

    assert quoted_block("word " * 100) == "> " + ("word " * 100).rstrip()
