"""The `Answers-question: <id>` trailer: a merged build's commit says which
verified answers its documentation now carries, so their docs gaps close.

`mb build` reads the trailers of the commit it builds, since the build has git
and the jobs container has no repository. It writes the ids into the jobs image;
the runner calls the database once per published commit.

The build needs the full history: a shallow checkout (`git clone --depth 1`) or
a directory without git cannot say what a merge commit merged, so the build
reads no trailers, says so on standard error, and any docs gap its commit would
have closed stays open until a person marks it done.
"""

import re
import sys
from collections.abc import Iterable
from pathlib import Path

from metrics_book.dev import DevError
from metrics_book.dev.process import Executor

TRAILER = "Answers-question"
MAX_QUESTIONS = 1000
_UUID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE
)


def parse_answers_questions(values: Iterable[str]) -> list[str]:
    """The UUIDs in trailer values, lower-cased, once each, at most 1000.

    A value may name several ids separated by spaces or commas. Anything that is
    not a UUID is ignored, so a mistyped trailer closes nothing."""
    found: dict[str, None] = {}
    for value in values:
        for token in re.split(r"[\s,]+", value.strip()):
            if _UUID.fullmatch(token):
                found.setdefault(token.lower())
    return list(found)[:MAX_QUESTIONS]


def answered_questions(executor: Executor, root: Path) -> list[str]:
    """The question ids the build's commit names.

    A merge commit names the commits it merged too (`HEAD^1..HEAD`); any other
    commit names itself. A repository that cannot say names none: a docs gap
    left open is closed by a person, so the build never stops for it."""
    try:
        parents = executor.capture(
            ["git", "rev-list", "--parents", "-n", "1", "HEAD"], root
        ).split()
        selection = ["HEAD^1..HEAD"] if len(parents) > 2 else ["-n", "1", "HEAD"]
        output = executor.capture(
            [
                "git",
                "log",
                *selection,
                f"--format=%(trailers:key={TRAILER},valueonly,unfold)",
            ],
            root,
        )
    except DevError as error:
        reason = (str(error).strip().splitlines() or ["git failed"])[0]
        print(
            f"No {TRAILER} trailers were read: git could not read the commit "
            f"history ({reason}). Build from a full-history checkout, not a "
            "shallow clone, to close docs gaps.",
            file=sys.stderr,
        )
        return []
    return parse_answers_questions(output.splitlines())
