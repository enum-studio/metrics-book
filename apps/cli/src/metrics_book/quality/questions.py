"""`mb quality --questions`: each block's own questions, asked of the project's
own search (docs/specs/2026-12-23-questions-on-blocks.md, T7).

The questions are read from each page as the api serves it to the reader, so
they are the ones search holds, at the places its hits name. It shows that
blocks can be told apart, not that people ask that way.
"""

import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from metrics_book.block_about import blocks_of
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result
from metrics_book.project.pages import Page, load_pages
from metrics_book.remote.client import execute_read

# The rank a question's own block has to reach.
TOP = 5
# Waits for the rate limit's window before one request is given up.
MOST_WAITS = 5
# The most a wait lasts, whatever the reply says: the window is one minute.
LONGEST_WAIT = 60.0


def _read(operation: str, **request: Any) -> Any:
    """One read; search shares the reader's query limit, so a long list waits."""
    for _ in range(MOST_WAITS):
        try:
            return execute_read(operation, **request).details["data"]
        except RefusalError as error:
            wait = error.details.get("retry_after")
            # A 429 carries its wait in seconds; anything else ends the run.
            if not isinstance(wait, str) or not wait.isdigit():
                raise
            time.sleep(min(float(wait), LONGEST_WAIT))
    return execute_read(operation, **request).details["data"]


def _searched(page: Page) -> bool:
    """A page whose blocks search looks in and that hold a question locally."""
    return (
        page.kind != "guide"
        and page.document.get("search") is not False
        and page.parameter is None
        and any("question" in row for block in blocks_of(page) for row in block.rows)
    )


def _questions(answer: Mapping[str, Any]) -> list[tuple[str, str, str]]:
    """Each question of a served page: the block's place, its name and the text."""
    found = []
    for s, section in enumerate(answer["sections"]):
        for b, block in enumerate(section["blocks"]):
            for kind, inputs in block.items():
                name = inputs.get("title") or section.get("title") or kind
                found += [
                    (f"{s}.{b}", name, entry["text"])
                    for row in inputs.get("about", [])
                    for entry in row
                    if entry["section"] == "question" and entry["origin"] == "core"
                ]
    return found


def ask_questions(root: Path, url: str | None) -> Result:
    asked = 0
    missed: list[dict[str, Any]] = []
    not_served: list[str] = []
    for page in load_pages(root):
        if not _searched(page):
            continue
        try:
            answer = _read("get_page", url=url, path_parameters={"path": page.path})
        except RefusalError as error:
            # Not deployed there yet, or not this reader's to open.
            if error.refusals[0].code != codes.REMOTE_NOT_FOUND:
                raise
            not_served.append(page.path)
            continue
        for place, name, question in _questions(answer):
            reply = _read(
                "search",
                url=url,
                parameters={"q": question, "kinds": "block", "limit": str(TOP)},
            )
            asked += 1
            hits = [anchor["id"] for anchor in reply["anchors"]]
            own = f"block:{page.path}/{place}-"
            if not any(hit.startswith(own) for hit in hits):
                missed.append(
                    {
                        "page": page.path,
                        "block": place,
                        "name": name,
                        "question": question,
                        "found_instead": hits,
                    }
                )
    return Result(
        details={
            "mode": "questions",
            "asked": asked,
            "found": asked - len(missed),
            "missed": missed,
            "pages_not_served": not_served,
        }
    )


def questions_text(result: Result) -> str:
    data: dict[str, Any] = result.details
    lines = [
        f"{data['found']} of {data['asked']} questions bring their own block "
        f"to the top {TOP}."
    ]
    lines += [
        f"  {each['page']} {each['name']}: {each['question']}"
        for each in data["missed"]
    ]
    if data["pages_not_served"]:
        lines.append(
            "Not served to you, so not asked: " + ", ".join(data["pages_not_served"])
        )
    return "\n".join(lines)
