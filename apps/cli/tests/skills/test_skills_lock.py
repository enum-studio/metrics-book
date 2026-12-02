from pathlib import Path

import pytest

from metrics_book.skills.errors import LockError
from metrics_book.skills.lock import Skill, Source, load_lock, parse_lock, pin_sha

SHA = "a" * 40
OTHER_SHA = "b" * 40

VALID = f"""
format: 1
sources:
  - repo: duckdb/duckdb-skills
    sha: {SHA}
    licence: MIT
    skills:
      - path: skills/query
        area: root
      - path: skills/duckdb-docs
        area: root
  - repo: honojs/skills
    sha: {OTHER_SHA}
    licence: none published
    skills:
      - path: skills/hono
        area: api
"""


def test_a_lock_parses_into_sources_with_their_skills() -> None:
    lock = parse_lock(VALID)

    assert lock.sources[0] == Source(
        "duckdb/duckdb-skills",
        SHA,
        "MIT",
        (Skill("skills/query", "root"), Skill("skills/duckdb-docs", "root")),
    )
    assert lock.sources[1].licence == "none published"
    assert [skill.name for skill in lock.sources[0].skills] == ["query", "duckdb-docs"]


def test_load_lock_reads_the_file_at_the_repository_root(tmp_path: Path) -> None:
    (tmp_path / "skills.lock.yml").write_text(VALID)

    assert len(load_lock(tmp_path).sources) == 2


def test_a_missing_lock_is_named() -> None:
    with pytest.raises(LockError, match=r"skills\.lock\.yml not found"):
        load_lock(Path("/nonexistent"))


def replace(text: str, old: str, new: str) -> str:
    assert old in text
    return text.replace(old, new, 1)


@pytest.mark.parametrize(
    ("text", "problem"),
    [
        (replace(VALID, "format: 1", "format: 2"), "format must be 1"),
        (replace(VALID, "area: api", "area: apps"), r"sources\[1\]\.skills\[0\]\.area"),
        (replace(VALID, SHA, "abc123"), r"sources\[0\]\.sha"),
        (replace(VALID, "duckdb/duckdb-skills", "duckdb"), r"sources\[0\]\.repo"),
        (replace(VALID, "skills/hono", "../hono"), r"\.skills\[0\]\.path"),
        (replace(VALID, "skills/hono", "/skills/hono"), r"\.skills\[0\]\.path"),
        (replace(VALID, "    licence: MIT\n", ""), r"sources\[0\] must have exactly"),
        (
            replace(VALID, "area: api", "area: api\n        extra: 1"),
            "must have exactly",
        ),
        (replace(VALID, "honojs/skills", "duckdb/duckdb-skills"), "listed twice"),
        (replace(VALID, "skills/duckdb-docs", "docs/query"), "skill query in root"),
        ("sources: [", r"^skills\.lock\.yml: line 1: "),
    ],
    ids=[
        "format",
        "unknown area",
        "short sha",
        "repo without owner",
        "path climbing out",
        "absolute path",
        "missing licence",
        "unknown key",
        "repeated repo",
        "two skills with one name in one area",
        "broken yaml",
    ],
)
def test_a_bad_lock_is_refused_naming_the_problem(text: str, problem: str) -> None:
    with pytest.raises(LockError, match=problem):
        parse_lock(text)


def test_pinning_replaces_one_sha_and_keeps_the_rest_of_the_file() -> None:
    text = "# kept\n" + VALID

    pinned = pin_sha(text, SHA, "c" * 40)

    assert pinned == text.replace(SHA, "c" * 40)
    assert pinned.startswith("# kept\n")


def test_pinning_a_sha_that_is_not_in_the_file_is_refused() -> None:
    with pytest.raises(LockError, match="exactly once"):
        pin_sha(VALID, "c" * 40, "d" * 40)


def test_a_lock_with_a_key_twice_is_refused_naming_the_file() -> None:
    with pytest.raises(LockError, match=r"^skills\.lock\.yml: line \d+: .*written"):
        parse_lock(replace(VALID, "format: 1", "format: 1\nformat: 1"))
