import pytest

from metrics_book.secrets.hint import hint

TAIL = "3f9a"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("shpat_" + "0" * 28 + TAIL, "shpat_…3f9a (38 characters)"),
        ("sk_live_" + "x" * 20 + TAIL, "sk_live_…3f9a (32 characters)"),
        ("xoxb-" + "7" * 20 + TAIL, "xoxb-…3f9a (29 characters)"),
        # A prefix is lowercase words ending in _ or -, 8 characters at most, and
        # shows only while 16 characters or more stay hidden.
        ("sk_test_live_" + "x" * 12 + TAIL, "sk_test_…3f9a (29 characters)"),
        ("sk_test_live_" + "x" * 8 + TAIL, "…3f9a (25 characters)"),
        ("abcdefg_hijk9876", "…9876 (16 characters)"),
        ("shpat_" + "0" * 10 + TAIL, "…3f9a (20 characters)"),
        ("shpat_" + "0" * 15 + TAIL, "…3f9a (25 characters)"),
        ("shpat_" + "0" * 16 + TAIL, "shpat_…3f9a (26 characters)"),
        ("shpat_test_not_a_real_token_" + TAIL, "shpat_…3f9a (32 characters)"),
        ("Ab_3xY9-" + "Q" * 12 + TAIL, "…3f9a (24 characters)"),
        ("0123456789abcdef", "…cdef (16 characters)"),
        ("0123456789abcde", "15 characters"),
        ("x", "1 character"),
        (
            "postgres://jobs_rw:hunter2hunter2@db:5432/metrics_book",
            "postgres://jobs_rw:••••@db:5432/…",
        ),
        (
            "postgres://jobs_rw:hunter2hunter2@db:5432/metrics_book?password=x",
            "postgres://jobs_rw:••••@db:5432/…",
        ),
        (
            "postgres://jobs_rw:hunter2hunter2@db:5432",
            "postgres://jobs_rw:••••@db:5432",
        ),
        ("https://example.com/hooks/" + TAIL, "…3f9a (30 characters)"),
    ],
)
def test_a_hint_follows_the_three_rules(value: str, expected: str) -> None:
    assert hint(value) == expected


def test_a_name_marked_hint_none_shows_its_length_only() -> None:
    assert hint("shpat_" + "0" * 28 + TAIL, length_only=True) == "38 characters"


def test_a_url_under_16_characters_is_a_length() -> None:
    assert hint("a://u:p@h") == "9 characters"


def test_a_token_carried_as_the_url_username_is_not_shown() -> None:
    token = "ghp_" + "Z" * 36

    url = f"https://{token}:x-oauth-basic@github.com/acme/repo.git"

    shown = hint(url)

    assert token not in shown
    assert "Z" * 4 not in shown
    assert shown == f"….git ({len(url)} characters)"


def test_a_path_that_carries_a_secret_is_left_out_of_a_url_hint() -> None:
    shown = hint("https://u:hunter2hunter2@hooks.example.com/services/T0/B0/SECRETPART")

    assert "SECRETPART" not in shown
