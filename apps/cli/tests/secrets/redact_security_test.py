"""What keeps a secret value out of a log tail, in any form a log writes it."""

import json
import random
from urllib.parse import quote, quote_plus

import pytest

from metrics_book.secrets import redact, redactor, written_redactor
from metrics_book.secrets.redact import written_forms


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


def marked(text: str, values: list[str]) -> str:
    """What `redact` promises, character by character and without a pattern."""
    spans: list[tuple[int, int]] = []
    for value in values:
        for form in written_forms(value) if len(value) >= 4 else ():
            for start in range(len(text)):
                if text.startswith(form, start):
                    spans.append((start, start + len(form)))
    out, position = "", 0
    for start, end in sorted(spans):
        if start > position or not out:
            out += text[position:start] + "[redacted]"
        position = max(position, end)
    return out + text[position:]


def test_one_redactor_for_many_texts_does_what_redact_does_for_each() -> None:
    draw = random.Random(7)
    values = ["abab", "babcb", "a/b c", 'c"b\\a', "cc", "", "abab"]
    clean = redactor(iter(values))
    texts = ["", "abab", "ababcb"] + [
        "".join(draw.choices('abc/ "\\%', k=draw.randrange(1, 60)))
        + draw.choice([quote(value, safe="") for value in values])
        for _ in range(500)
    ]
    for text in texts:
        assert clean(text) == redact(text, values) == marked(text, values)
    assert redactor(["on"])("port on") == "port on"


SERVICE_SECRET = "ab/cd+ef=gh<ij"


@pytest.mark.parametrize(
    "written",
    [
        "ab%2fcd%2bef%3dgh%3cij",
        "ab/cd&#43;ef&#x3d;gh&lt;ij",
        r"ab\/cd\u{2b}ef\75gh\x3cij",
        "ab/cd+\0ef=gh<ij",
        r"ab/cd+\u0000ef=gh<ij",
        "ab%252525252525252fcd+ef=gh<ij",
    ],
)
def test_a_service_cannot_spell_a_secret_past_the_redaction(written: str) -> None:
    clean = written_redactor([SERVICE_SECRET])

    assert clean(f"echo: {written}.") == "[redacted]"


@pytest.mark.parametrize(
    "text",
    [
        "100% sure &amp; done",
        r"C:\new\users and \d+",
        "a%20b?q=1&x=2",
    ],
)
def test_text_without_a_secret_stays_as_the_service_wrote_it(text: str) -> None:
    assert written_redactor([SERVICE_SECRET])(text) == text


@pytest.mark.parametrize(
    "secret,written",
    [
        ("K&lt9xQ-secret", r"K\u0026lt9xQ-secret"),
        ("pa%41ss-word", r"\u0070\u0061\u0025\u0034\u0031ss-word"),
        ("a%2Fb-secret", r'{"k":"\u0061%2Fb-secret"}' + "\n{}"),
        ("a%2Fb-secret", "a%252fb-secret"),
        ("to-ken-value", r"\u{00000074}o-ken-value"),
        ("RS-secret-value", r"\122S-secret-value"),
    ],
)
def test_a_value_with_escapes_of_its_own_is_found_too(
    secret: str, written: str
) -> None:
    assert written_redactor([secret])(f"echo: {written}.") == "[redacted]"


def test_a_number_too_long_to_read_keeps_nothing_of_the_text() -> None:
    text = "&#" + "9" * 5000 + ";"

    assert written_redactor([SERVICE_SECRET])(text) == "[redacted]"
