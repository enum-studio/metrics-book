from datetime import UTC, datetime, timedelta

import pytest

from metrics_book.verify.review import review_check

SHA = "a" * 40


def evidence() -> dict[str, object]:
    return {
        "enabled": True,
        "verified": True,
        "git_sha": SHA,
        "repository": "example/repository",
        "branch": "main",
        "definition_digest": "b" * 64,
        "ownership_digest": "c" * 64,
        "expires_at": (datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
    }


def test_requires_bound_unexpired_evidence() -> None:
    assert review_check(evidence(), SHA).passed


@pytest.mark.parametrize(
    "change",
    [
        {"git_sha": "d" * 40},
        {"expires_at": "2000-01-01T00:00:00+00:00"},
        {"verified": False},
        {"expires_at": None},
        {"definition_digest": ""},
        {"repository": ""},
    ],
)
def test_refuses_assertions_without_proof(change: dict[str, object]) -> None:
    assert not review_check(evidence() | change, SHA).passed


def test_old_projects_need_no_review_gate() -> None:
    assert review_check({"enabled": False, "git_sha": SHA}, SHA).passed
