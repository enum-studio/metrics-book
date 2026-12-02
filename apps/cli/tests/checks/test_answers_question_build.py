from pathlib import Path

from metrics_book.dev.images import CoreImages, project_build_commands
from metrics_book.dev.workspace import locate

QUESTION = "6a1d3c52-0000-4000-8000-000000000001"
PINNED = {"anfra": "anfra", "cerbos": "cerbos"}


def test_named_questions_reach_only_the_jobs_build(sample_project: Path) -> None:
    commands = project_build_commands(
        locate(sample_project),
        "test",
        CoreImages("api", "jobs"),
        PINNED,
        answered=[QUESTION],
    )

    carrying = [
        command for command in commands if f"ANSWERS_QUESTIONS={QUESTION}" in command
    ]
    assert len(carrying) == 1
    assert any(item.endswith("jobs.Dockerfile") for item in carrying[0])


def test_a_build_naming_no_question_adds_no_argument(sample_project: Path) -> None:
    commands = project_build_commands(
        locate(sample_project), "test", CoreImages("api", "jobs"), PINNED
    )

    assert not any(
        item.startswith("ANSWERS_QUESTIONS") for command in commands for item in command
    )
