from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.display import cell, folded, literal, quoted_block
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.people_content import (
    body_text,
    read,
    resource,
    table,
    write,
)

QUESTION_CODES = (codes.USAGE, *codes.REMOTE_CODES, *codes.QUESTION_CODES)
ResourceArgument = Annotated[
    str,
    typer.Argument(
        metavar="KIND:KEY",
        help="metric, dataset, page or report, then its bare name: "
        "metric:sales.net_sales or page:sales/overview.",
    ),
]
BodyOption = Annotated[
    str | None, typer.Option("--body", help="The text, as one argument.")
]
BodyFileOption = Annotated[
    typer.FileText | None,
    typer.Option("--body-file", help="Read the text from a file; - is standard input."),
]

app = typer.Typer(
    invoke_without_command=True,
    help=(
        "Ask the owner of a resource, answer questions and verify answers. "
        "Uses your own sign-in; every question goes to the resource's owner."
    ),
)


def _answer(name: str, result: Result, json_output: bool, text: str = "") -> None:
    diff = result.details.get("diff")
    emit(
        name,
        result,
        json_output=json_output,
        text=text or (diff if isinstance(diff, str) else _changes_text(result)),
    )


def _changes_text(result: Result) -> str:
    changes = result.details.get("changes")
    if not isinstance(changes, list):
        return ""
    return "\n".join(
        f"{each['operation']} {each['target']}"
        for each in changes
        if isinstance(each, dict)
    )


def _summary_rows(questions: object) -> list[list[object]]:
    rows: list[list[object]] = []
    for each in questions if isinstance(questions, list) else []:
        if not isinstance(each, dict):
            continue
        place = each.get("resource")
        rows.append(
            [
                each.get("status"),
                f"{place.get('kind')}:{place.get('key')}"
                if isinstance(place, dict)
                else "",
                each.get("title"),
                each.get("answer_count"),
                each.get("id"),
            ]
        )
    return rows


def _question_text(question: object) -> str:
    if not isinstance(question, dict):
        return ""
    place = question.get("resource")
    body = question.get("body")
    reason = question.get("routing_reason")
    # The command's own words come first on a line and typed text after them,
    # quoted, so an answer cannot pass for a verified one.
    lines = [
        folded(f"[{question.get('status')}] {cell(question.get('title'))}"),
        f"on {place.get('kind')}:{place.get('key')}" if isinstance(place, dict) else "",
        folded(cell(reason)) if reason else "",
        "",
        quoted_block(str(body)) if body else "(no details)",
    ]
    for each in question.get("answers", []):
        if isinstance(each, dict):
            mark = "VERIFIED " if each.get("verified") else ""
            lines += [
                "",
                folded(
                    f"{mark}answer {each.get('id')} by {literal(each.get('author'))}"
                ),
                quoted_block(str(each["body"])),
            ]
    return "\n".join(lines)


@app.callback()
@refusing("questions", QUESTION_CODES)
def questions(
    ctx: typer.Context,
    for_me: Annotated[
        bool, typer.Option("--for-me", help="Questions routed to you to answer.")
    ] = False,
    open_only: Annotated[
        bool, typer.Option("--open", help="Questions nobody has answered yet.")
    ] = False,
    asked_by_me: Annotated[
        bool, typer.Option("--asked-by-me", help="Questions you asked.")
    ] = False,
    resource_spec: Annotated[
        str | None,
        typer.Option(
            "--resource", metavar="KIND:KEY", help="Only this resource's questions."
        ),
    ] = None,
    status: Annotated[
        str | None,
        typer.Option(help="Only open, answered or verified questions."),
    ] = None,
    limit: Annotated[int, typer.Option(help="Page size, from 1 to 100.")] = 50,
    cursor: Annotated[
        str | None, typer.Option(help="Read the next page from next_cursor.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List the questions you may see, newest first, 50 at a time.

    Pick at most one of --for-me, --open and --asked-by-me.

    Example: mb questions --for-me --open --json
    """
    if ctx.invoked_subcommand is not None:
        return
    views = [
        name
        for name, chosen in (
            ("for_me", for_me),
            ("open", open_only),
            ("asked_by_me", asked_by_me),
        )
        if chosen
    ]
    if len(views) > 1:
        raise refuse(
            codes.USAGE_CONFLICT,
            "Pick one of --for-me, --open and --asked-by-me.",
            field="view",
            value=", ".join(views),
            suggestion="Keep one flag; add --status to narrow further.",
            exit_code=2,
        )
    parameters = {"limit": str(limit)}
    if views:
        parameters["view"] = views[0]
    if resource_spec is not None:
        parameters["resource_kind"], parameters["resource_key"] = resource(
            resource_spec
        )
    if status is not None:
        parameters["status"] = status
    if cursor is not None:
        parameters["cursor"] = cursor
    result = read(remote_client(url), "list_questions", parameters=parameters)
    data = result.details["data"]
    rows = _summary_rows(data.get("questions") if isinstance(data, dict) else None)
    _answer(
        "questions",
        result,
        json_output,
        table(["STATUS", "ON", "TITLE", "ANSWERS", "ID"], rows)
        if rows
        else "No questions.",
    )


@app.command("show")
@refusing("questions show", QUESTION_CODES)
def show(
    id: Annotated[str, typer.Argument(help="The question id.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one question with its routing, answers and what you may do.

    Example: mb questions show 6a1d3c52-0000-4000-8000-000000000001 --json
    """
    result = read(remote_client(url), "get_question", path_parameters={"id": id})
    _answer(
        "questions show", result, json_output, _question_text(result.details["data"])
    )


@app.command("ask")
@refusing("questions ask", QUESTION_CODES)
def ask(
    target: ResourceArgument,
    title: Annotated[str, typer.Option("--title", help="The question, one line.")],
    body: BodyOption = None,
    body_file: BodyFileOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Ask the owner of a metric, dataset, page or report.

    Look at `mb questions answers KIND:KEY` first: a verified answer may exist.
    The question goes to the business owner, else the owning team, else the admins.

    Example: mb questions ask metric:sales.net_sales --title "Net of returns?" --json
    """
    kind, key = resource(target)
    text = body_text(body, body_file, required=False)
    request: JsonObject = {"resource_kind": kind, "resource_key": key, "title": title}
    if text is not None:
        request["body"] = text
    _answer(
        "questions ask",
        write(
            remote_client(url),
            "ask_question",
            target=f"questions/{kind}:{key}",
            change="create",
            body=request,
            dry_run=dry_run,
            preview=request,
        ),
        json_output,
    )


@app.command("answer")
@refusing("questions answer", QUESTION_CODES)
def answer(
    id: Annotated[str, typer.Argument(help="The question id.")],
    body: BodyOption = None,
    body_file: BodyFileOption = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Post an answer to a question you may see.

    Example: mb questions answer 6a1d3c52-0000-4000-8000-000000000001 --body Yes --json
    """
    text = body_text(body, body_file, required=True)
    request: JsonObject = {"body": text}
    _answer(
        "questions answer",
        write(
            remote_client(url),
            "answer_question",
            target=f"questions/{id}/answers",
            change="create",
            path_parameters={"id": id},
            body=request,
            dry_run=dry_run,
            preview=request,
        ),
        json_output,
    )


def _verification(
    name: str,
    operation: str,
    change: str,
    id: str,
    url: str | None,
    dry_run: bool,
    json_output: bool,
) -> None:
    _answer(
        name,
        write(
            remote_client(url),
            operation,
            target=f"answers/{id}/verify",
            change=change,
            path_parameters={"id": id},
            dry_run=dry_run,
            preview={"answer": id},
        ),
        json_output,
    )


@app.command("verify")
@refusing("questions verify", QUESTION_CODES)
def verify(
    id: Annotated[str, typer.Argument(help="The answer id, not the question id.")],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Mark an answer as the answer: the assignee, the asker or an admin may.

    Not your own answer unless you are the assignee or an admin.

    The question becomes Verified and teaches the next reader.

    Example: mb questions verify 7b2e4d63-0000-4000-8000-000000000002 --json
    """
    _verification(
        "questions verify", "verify_answer", "create", id, url, dry_run, json_output
    )


@app.command("unverify")
@refusing("questions unverify", QUESTION_CODES)
def unverify(
    id: Annotated[str, typer.Argument(help="The answer id, not the question id.")],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Take the verified mark off an answer.

    Example: mb questions unverify 7b2e4d63-0000-4000-8000-000000000002 --json
    """
    _verification(
        "questions unverify", "unverify_answer", "delete", id, url, dry_run, json_output
    )


@app.command("docs")
@refusing("questions docs", QUESTION_CODES)
def docs(
    id: Annotated[str, typer.Argument(help="The question id.")],
    request: Annotated[
        bool,
        typer.Option(
            "--request",
            help="Say a verified answer belongs in the docs: adds a quality gap.",
        ),
    ] = False,
    done: Annotated[
        bool,
        typer.Option("--done", help="Mark the docs gap done by hand."),
    ] = False,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Request, or close by hand, the docs gap of a verified answer.

    A merged build whose commit carries `Answers-question: <id>` closes it too.

    Example: mb questions docs 6a1d3c52-0000-4000-8000-000000000001 --request --json
    """
    if request == done:
        raise refuse(
            codes.USAGE_CONFLICT if request else codes.USAGE,
            "Pass exactly one of --request and --done.",
            field="docs",
            suggestion="Use --request to open the gap, --done to close it.",
            exit_code=2,
        )
    _answer(
        "questions docs",
        write(
            remote_client(url),
            "request_question_docs" if request else "close_question_docs",
            target=f"questions/{id}/docs",
            change="update",
            path_parameters={"id": id},
            dry_run=dry_run,
            preview={"question": id, "docs": "requested" if request else "closed"},
        ),
        json_output,
    )


@app.command("answers")
@refusing("questions answers", QUESTION_CODES)
def answers(
    target: ResourceArgument,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read the verified answers on a resource, before asking again.

    Example: mb questions answers metric:sales.net_sales --json
    """
    kind, key = resource(target)
    data = read(
        remote_client(url),
        "list_resource_answers",
        parameters={"resource_kind": kind, "resource_key": key},
    ).details["data"]
    assert isinstance(data, dict)
    found = data["answers"]
    result = Result(
        details={"data": {"resource": {"kind": kind, "key": key}, "answers": found}}
    )
    text = (
        "\n\n".join(
            f"{folded(cell(each['question']), first='Question: ')}\n"
            f"{quoted_block(str(each['answer']))}\n"
            + folded(
                f"answered by {literal(each['answered_by'])}, "
                f"verified by {literal(each['verified_by'])}"
            )
            for each in found
            if isinstance(each, dict)
        )
        or "No verified answers."
    )
    _answer("questions answers", result, json_output, text)
