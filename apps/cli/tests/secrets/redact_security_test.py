"""What keeps a secret value out of a log tail, in any form a log writes it."""

import json
from urllib.parse import quote, quote_plus

from metrics_book.secrets import redact


def test_redact_replaces_every_occurrence_of_every_value() -> None:
    text = "token=abcd1234 retry token=abcd1234 key=wxyz9876"

    assert (
        redact(text, ["abcd1234", "wxyz9876"])
        == "token=[redacted] retry token=[redacted] key=[redacted]"
    )


def test_redact_leaves_values_shorter_than_four_characters_alone() -> None:
    assert redact("port 543 on a%20b", ["543", "on", "", "a b"]) == "port 543 on a%20b"


def test_redact_replaces_a_value_that_contains_another_whole() -> None:
    assert redact("secret-and-more", ["secret", "secret-and-more"]) == "[redacted]"


def test_redact_replaces_a_value_written_into_a_url() -> None:
    value = "p@ss word/+&=1"
    text = f"GET /a?{quote(value)} POST token={quote_plus(value)}"

    assert redact(text, [value]) == "GET /a?[redacted] POST token=[redacted]"


def test_redact_replaces_a_value_percent_encoded_whole_into_a_dsn() -> None:
    value = "pass word/with+slash"
    text = f"postgres://app:{quote(value, safe='')}@db:5432/metrics refused"

    assert redact(text, [value]) == "postgres://app:[redacted]@db:5432/metrics refused"


def test_redact_replaces_a_value_written_into_json() -> None:
    value = 'ab"cd\\ef\nnaïve'
    text = f"{json.dumps({'token': value})} {json.dumps(value, ensure_ascii=False)}"

    assert redact(text, [value]) == '{"token": "[redacted]"} "[redacted]"'


def test_redact_replaces_overlapping_and_adjacent_values_as_one() -> None:
    assert redact("abcdefghij", ["abcdef", "cdefghij"]) == "[redacted]"
    assert redact("[abcdwxyz]", ["abcd", "wxyz"]) == "[[redacted]]"
    assert redact("aaaaa", ["aaaa"]) == "[redacted]"
