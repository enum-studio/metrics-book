import subprocess
from pathlib import Path

import pytest

from metrics_book.dev.answers import (
    MAX_QUESTIONS,
    answered_questions,
    parse_answers_questions,
)
from metrics_book.dev.process import SubprocessExecutor

FIRST = "6a1d3c52-0000-4000-8000-000000000001"
SECOND = "7b2e4d63-0000-4000-8000-000000000002"


def test_parsing_keeps_uuids_once_lower_cased_and_ignores_the_rest() -> None:
    values = [FIRST, FIRST.upper(), f"{SECOND}, not-an-id", "12345", "", "drop table"]

    assert parse_answers_questions(values) == [FIRST, SECOND]


def test_parsing_stops_at_a_thousand_questions() -> None:
    values = [f"{number:08x}-0000-4000-8000-000000000000" for number in range(1200)]

    assert len(parse_answers_questions(values)) == MAX_QUESTIONS


def git(root: Path, *arguments: str) -> None:
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            *arguments,
        ],
        cwd=root,
        check=True,
        capture_output=True,
    )


def commit(root: Path, message: str) -> None:
    git(root, "commit", "--allow-empty", "-m", message)


@pytest.fixture
def repository(tmp_path: Path) -> Path:
    git(tmp_path, "init", "--initial-branch", "main")
    commit(tmp_path, "Start")
    return tmp_path


def test_a_commit_names_the_questions_in_its_own_trailers(repository: Path) -> None:
    commit(
        repository,
        f"Explain returns\n\nBody text.\n\nAnswers-question: {FIRST}\n"
        f"Answers-question: {SECOND}",
    )

    assert answered_questions(SubprocessExecutor(), repository) == [FIRST, SECOND]


def test_a_trailer_in_an_earlier_commit_is_not_named_again(repository: Path) -> None:
    commit(repository, f"Explain returns\n\nAnswers-question: {FIRST}")
    commit(repository, "Unrelated change")

    assert answered_questions(SubprocessExecutor(), repository) == []


def test_text_that_only_looks_like_a_trailer_names_nothing(repository: Path) -> None:
    commit(repository, f"Answers-question: {FIRST} in the subject\n\nNo trailer.")

    assert answered_questions(SubprocessExecutor(), repository) == []


def test_a_merge_commit_names_the_commits_it_merged(repository: Path) -> None:
    git(repository, "switch", "-c", "docs")
    commit(repository, f"Explain returns\n\nAnswers-question: {FIRST}")
    git(repository, "switch", "main")
    commit(repository, "Other work on main")
    git(repository, "merge", "--no-ff", "docs", "-m", "Merge docs")

    assert answered_questions(SubprocessExecutor(), repository) == [FIRST]


def test_a_folder_without_a_repository_names_nothing_and_says_why(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert answered_questions(SubprocessExecutor(), tmp_path) == []

    lines = capsys.readouterr().err.strip().splitlines()
    assert len(lines) == 1
    assert lines[0].startswith("No Answers-question trailers were read")
    assert "full-history" in lines[0]


def test_a_repository_that_answers_prints_nothing(
    repository: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    answered_questions(SubprocessExecutor(), repository)

    assert capsys.readouterr().err == ""
