"""`mb quality --questions`: each block's own questions, asked of the project's
own search (docs/specs/2026-12-23-questions-on-blocks.md, T7).

It asks only a stack on this machine (`mb dev`). A deployed stack keeps what
people searched for in vain, which the project's own lines must not enter, and
its search limit is its readers'. The questions are read from each page as that
stack serves it, so they are the ones search holds, at the places its hits
name. It shows that blocks can be told apart, not that people ask that way.
"""

import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import typer

from metrics_book.block_about import blocks_of
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.project.apps import LOCAL_HOSTS
from metrics_book.project.pages import Page, load_pages
from metrics_book.remote.client import execute_read
from metrics_book.remote.config import resolve_origin

# The rank a question's own block has to reach.
TOP = 5
# Waits for the rate limit's window before one request is given up.
MOST_WAITS = 5


def _read(operation: str, **request: Any) -> Any:
    """One read. Search limits each reader, so a long list waits as long as the
    reply says and goes on."""
    for _ in range(MOST_WAITS):
        try:
            return execute_read(operation, **request).details["data"]
        except RefusalError as error:
            wait = error.details.get("retry_after")
            # A 429 carries its wait in seconds; anything else ends the run.
            if not isinstance(wait, str) or not wait.isdigit():
                raise
            time.sleep(float(wait))
    return execute_read(operation, **request).details["data"]


def _this_machine(url: str | None) -> None:
    origin = resolve_origin(url)
    if urlsplit(origin).hostname not in LOCAL_HOSTS:
        raise refuse(
            codes.QUALITY_QUESTIONS_NOT_LOCAL,
            "--questions asks only the stack on this machine: a deployed one "
            "records what its readers searched for in vain and limits their "
            "searches.",
            field="--url",
            value=origin,
            suggestion="Run mb dev up, sign in to the address it gives with mb "
            "login --url <address>, then run mb quality --questions --url "
            "<address>.",
            exit_code=2,
        )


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


def _served(root: Path, url: str | None) -> list[tuple[str, str, str, str]]:
    """Every question of the working tree as the stack serves it: the page, the
    block's place and name, and the text. Refuses where one is not served: a
    block the reader does not get would read as one that search cannot find."""
    found: list[tuple[str, str, str, str]] = []
    unseen: list[str] = []
    for page in load_pages(root):
        if not _searched(page):
            continue
        written = {
            row["question"]
            for block in blocks_of(page)
            for row in block.rows
            if "question" in row
        }
        try:
            answer = _read("get_page", url=url, path_parameters={"path": page.path})
        except RefusalError as error:
            if error.refusals[0].code != codes.REMOTE_NOT_FOUND:
                raise
            unseen.append(page.path)
            continue
        served = _questions(answer)
        if not written <= {question for _, _, question in served}:
            unseen.append(page.path)
        found += [(page.path, *each) for each in served]
    if unseen:
        raise refuse(
            codes.QUALITY_QUESTIONS_NOT_ALL_SERVED,
            "The stack does not serve you every question of these pages: "
            + ", ".join(unseen),
            field="pages",
            value=", ".join(unseen),
            suggestion="Sign in as an admin, who sees every page, and restart mb "
            "dev so that it serves your working tree.",
        )
    return found


def ask_questions(root: Path, url: str | None) -> Result:
    _this_machine(url)
    questions = _served(root, url)
    typer.echo(f"Asking search {len(questions)} questions.", err=True)
    modes: set[str] = set()
    results: list[dict[str, Any]] = []
    for path, place, name, question in questions:
        reply = _read(
            "search",
            url=url,
            parameters={"q": question, "kinds": "block", "limit": str(TOP)},
        )
        modes.add(reply["mode"])
        hits = [anchor["id"] for anchor in reply["anchors"]]
        own = f"block:{path}/{place}-"
        rank = next((n for n, hit in enumerate(hits, 1) if hit.startswith(own)), None)
        result: dict[str, Any] = {
            "page": path,
            "block": place,
            "name": name,
            "question": question,
            "rank": rank,
        }
        if rank is None:
            result["found_instead"] = hits
        results.append(result)
    return Result(
        details={
            "mode": "questions",
            "asked": len(results),
            "found": sum(each["rank"] is not None for each in results),
            # "words", "hybrid" (by meaning too), or both where it changed.
            "searched_by": " and ".join(sorted(modes)),
            "results": results,
        }
    )


def questions_text(result: Result) -> str:
    data: dict[str, Any] = result.details
    how = {
        "": "nothing",
        "words": "words only",
        "hybrid": "meaning and words",
    }.get(data["searched_by"], "meaning for some questions, words only for others")
    lines = [
        f"{data['found']} of {data['asked']} questions bring their own block "
        f"to the top {TOP}. Search matched by {how}."
    ]
    lines += [
        f"  {each['page']} {each['block']} {each['name']}: {each['question']} "
        + (f"{each['rank']}" if each["rank"] else f"not in the top {TOP}")
        for each in data["results"]
    ]
    return "\n".join(lines)
