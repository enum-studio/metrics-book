"""A published commit closes the docs gaps its Answers-question trailers name."""

import logging
from collections.abc import Iterator
from uuid import uuid4

import psycopg
import pytest
from jobs_support import Runs, steps
from runner_support import GIT_SHA
from runner_support import steps as context_steps
from testkit.postgres import Database

from metrics_book.dev.answers import MAX_QUESTIONS
from metrics_book.project import Project
from metrics_book_runner.answers_questions import (
    FILE,
    STEP,
    close_docs_gaps,
    read_question_ids,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import publish, transform


@pytest.fixture
def questions(database: Database) -> Iterator[dict[str, str]]:
    """Three questions with a given docs state: two requested gaps, one none."""
    ids = {"requested": str(uuid4()), "none": str(uuid4()), "other": str(uuid4())}
    states = {"requested": "requested", "none": "none", "other": "requested"}
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        for name, identifier in ids.items():
            connection.execute(
                "insert into question(id, resource_kind, resource_key, title, "
                "asked_via, assignee_kind, status, docs_state) values "
                "(%s, 'dataset', 'sales', %s, 'cli', 'admins', 'verified', %s)",
                (identifier, name, states[name]),
            )
        yield ids
        connection.execute(
            "delete from question where id = any(%s)", (list(ids.values()),)
        )


def gaps(database: Database, ids: dict[str, str]) -> dict[str, tuple[str, str | None]]:
    with psycopg.connect(database.url("migrator")) as connection:
        rows = connection.execute(
            "select id::text, docs_state, docs_closed_by from question "
            "where id = any(%s)",
            (list(ids.values()),),
        ).fetchall()
    by_id = {row[0]: (row[1], row[2]) for row in rows}
    return {name: by_id[identifier] for name, identifier in ids.items()}


def name_questions(project: Project, *lines: str) -> None:
    (project.root / FILE).write_text("\n".join(lines) + "\n")


def close(context: JobContext) -> None:
    """The close as the publish job runs it: a recorded step that never raises."""
    if read_question_ids(context.project.root):
        publish.record_cleanup(
            context, STEP, context.run_id, lambda: close_docs_gaps(context)
        )


def test_a_requested_gap_closes_with_the_commit_and_the_rest_stay(
    database: Database,
    project: Project,
    context: JobContext,
    questions: dict[str, str],
) -> None:
    name_questions(
        project, questions["requested"], questions["none"], "not-a-uuid; drop table"
    )

    close(context)

    assert gaps(database, questions) == {
        "requested": ("closed", f"commit:{GIT_SHA}"),
        "none": ("none", None),
        "other": ("requested", None),
    }
    step = next(step for step in context_steps(context) if step["name"] == "docs_close")
    assert step["status"] == "passed"
    assert step["detail"] == {
        "run_id": context.run_id,
        "commit": GIT_SHA,
        "named": 2,
        "closed": 1,
    }
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select reason, decision from audit_event "
            "where action = 'docs_close' and resource_id = %s",
            (questions["requested"],),
        ).fetchone() == (f"commit:{GIT_SHA}", "allow")


def test_a_commit_closes_its_gaps_once(
    database: Database,
    project: Project,
    context: JobContext,
    questions: dict[str, str],
) -> None:
    name_questions(project, questions["requested"])
    close(context)
    # The same question asked for docs again after that commit was published.
    with psycopg.connect(database.url("migrator"), autocommit=True) as connection:
        connection.execute(
            "update question set docs_state = 'requested', docs_closed_by = null "
            "where id = %s",
            (questions["requested"],),
        )

    close(context)

    assert gaps(database, questions)["requested"] == ("requested", None)
    recorded = [s for s in context_steps(context) if s["name"] == "docs_close"]
    assert [s["detail"].get("skipped") for s in recorded] == [
        None,
        "this commit already closed its gaps",
    ]


def test_a_failed_close_is_recorded_and_never_raised(
    project: Project,
    context: JobContext,
    questions: dict[str, str],
    caplog: pytest.LogCaptureFixture,
) -> None:
    name_questions(project, questions["requested"])
    context.git_sha = "not hex"

    with caplog.at_level(logging.WARNING):
        close(context)

    step = next(step for step in context_steps(context) if step["name"] == "docs_close")
    assert step["status"] == "failed"
    assert step["detail"] == {"run_id": context.run_id, "error_class": "ValueError"}


def test_a_project_without_the_file_or_with_no_ids_records_nothing(
    project: Project, context: JobContext
) -> None:
    close(context)
    name_questions(project, "nothing here")
    close(context)

    assert not [s for s in context_steps(context) if s["name"] == "docs_close"]


def test_the_file_is_read_as_uuids_once_each_up_to_a_thousand(project: Project) -> None:
    first = str(uuid4())
    name_questions(
        project, first, first.upper(), "x", *(str(uuid4()) for _ in range(1200))
    )

    ids = read_question_ids(project.root)

    assert ids[0] == first
    assert len(ids) == MAX_QUESTIONS
    assert len(set(ids)) == MAX_QUESTIONS


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_publish_closes_the_gaps_after_the_marts_are_served(
    runs: Runs, database: Database, questions: dict[str, str]
) -> None:
    name_questions(runs.project, questions["requested"])
    context = runs.start("chain")
    transform.run(context)

    publish.run(context)

    assert gaps(database, questions)["requested"] == ("closed", f"commit:{GIT_SHA}")
    recorded = [(step.name, step.status) for step in steps(context.run_id)]
    assert recorded.index(("publish", "passed")) < recorded.index(
        ("docs_close", "passed")
    )
