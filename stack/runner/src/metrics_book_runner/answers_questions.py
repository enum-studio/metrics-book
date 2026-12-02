"""Close the docs gaps a published commit names with `Answers-question: <id>`.

`mb build` reads the trailers of the commit it builds and writes the question ids
into the jobs image as `answers_questions` beside the project's files; this
container has no repository to read. After a publish passes, the runner asks the
database to close the requested gaps of those questions with `commit:<sha>`,
once per commit. `jobs/publish.py` runs the close through `record_cleanup`, so
it never fails the publish: a failure is recorded in the step and logged without
the database's message.
"""

import re
from pathlib import Path

from metrics_book.dev.answers import parse_answers_questions
from metrics_book_runner.context import JobContext

FILE = "answers_questions"
STEP = "docs_close"
# The database's own rule for a commit (question_docs_closed_by_check).
_COMMIT = re.compile(r"[0-9a-f]{7,64}")


def read_question_ids(project_root: Path) -> list[str]:
    """The UUIDs in the project's answers_questions file, once each, at most
    1000. Anything else is ignored; a missing file means none."""
    try:
        text = (project_root / FILE).read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return []
    return parse_answers_questions(text.splitlines())


def close_docs_gaps(context: JobContext) -> dict[str, object]:
    """Close the named questions' requested gaps once for this run's commit.

    Returns the step's detail; raises when the close fails."""
    ids = read_question_ids(context.project.root)
    commit = context.git_sha
    detail: dict[str, object] = {"commit": commit, "named": len(ids)}
    if not _COMMIT.fullmatch(commit):
        raise ValueError("the commit is not 7 to 64 lowercase hex characters")
    done = context.connection.execute(
        "select 1 from run_step s join run r on r.id = s.run_id "
        "where s.name = %s and s.status = 'passed' and r.git_sha = %s limit 1",
        (STEP, commit),
    ).fetchone()
    if done is not None:
        detail["skipped"] = "this commit already closed its gaps"
        return detail
    closed = context.connection.execute(
        "select public.question_docs_close_by_commit(%s::uuid[], %s)",
        (ids, commit),
    ).fetchone()
    assert closed is not None
    detail["closed"] = closed[0]
    return detail
