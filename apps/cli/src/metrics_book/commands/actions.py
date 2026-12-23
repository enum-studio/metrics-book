import json
import sys
from dataclasses import replace
from pathlib import Path
from time import monotonic, sleep
from typing import Annotated, Any
from uuid import uuid4

import typer

from metrics_book.commands import project_unusable
from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project, validate
from metrics_book.project.action_kinds import action_facts
from metrics_book.project.action_tests import run_action_tests
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import json_value
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(help="List declared actions and run them as your signed-in identity.")


@app.command("list")
@refusing("actions list", (codes.PROJECT_UNUSABLE, codes.FILESYSTEM))
def list_actions(json_output: JsonOption = False) -> None:
    """List actions from the local project's files, with what each does.

    An action on a connection has `does` (create, read, update or delete),
    `starts_from` (row or nothing) and `uses`, every operation it may call, worked
    out where the file leaves them out. An action on a record has none of them:
    each request creates, changes or hides. One with a handler also has `limits`,
    written out. `mb help actions` explains the file.

    Example: mb actions list --json
    """
    try:
        project = load_project()
        declared: dict[str, dict[str, Any]] = {"actions": {}, "connections": {}}
        for folder, documents in declared.items():
            for each in read_writes(project.root, folder):
                validate(str(each.path), each.document, SCHEMAS[folder])
                documents[each.name] = each.document
        actions = [
            {
                "name": name,
                **document,
                **action_facts(document, declared["connections"]),
            }
            for name, document in declared["actions"].items()
        ]
    except ProjectError as error:
        raise project_unusable(error) from error
    answer("actions list", Result(details={"actions": actions}), json_output)


TEST_CODES = (
    codes.ACTIONS_TEST_FAILED,
    codes.ACTIONS_TEST_INVALID,
    codes.ACTIONS_TEST_MISSING,
    codes.ACTIONS_UNKNOWN,
    *codes.SHARED,
)


@app.command("test")
@refusing("actions test", TEST_CODES)
def test_action(
    name: Annotated[str, typer.Argument(help="The action: the file stem in actions/.")],
    project: Annotated[
        Path | None,
        typer.Option(
            "--project", help="A folder in the project. Default: the working directory."
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Run an action's handler against the answers in its test.

    Reads tests/actions/NAME.yml, runs handlers/<handler>.py in a process of its own
    and answers each call from the file. It compares the calls and the ending with
    `expect`. It sends nothing and reads no secret. `mb help actions` has the format.

    On Linux the kernel keeps the handler from files and the network. Elsewhere only
    the interpreter does, which hostile code gets past: run only code you have read.

    Example: mb actions test create_product --json

    Refusal codes: actions.test_missing, actions.test_invalid, actions.test_failed,
    actions.unknown.
    """
    if sys.platform != "linux":
        typer.echo(
            "The handler runs on this computer without the wall a server puts around "
            "it: run only code you have read.",
            err=True,
        )
    try:
        tests = run_action_tests(load_project(project).root, name)
    except ProjectError as error:
        raise project_unusable(error) from error
    emit(
        "actions test",
        Result(
            refusals=tuple(refusal for test in tests for refusal in test.refusals),
            details={
                "action": name,
                "tests": [
                    {
                        "name": test.name,
                        "passed": not test.refusals,
                        "requests": list(test.requests),
                        "ended": test.ended,
                    }
                    for test in tests
                ],
            },
        ),
        json_output=json_output,
        text="\n".join(
            f"passed  {test.name}\n"
            + json.dumps(
                {"requests": test.requests, "ended": test.ended},
                indent=2,
                ensure_ascii=False,
            )
            for test in tests
        ),
    )


def fields_from_options(field: list[str], json_field: list[str]) -> JsonObject:
    fields: JsonObject = {}
    for option, entries in (("field", field), ("json_field", json_field)):
        for entry in entries:
            key, separator, value = entry.partition("=")
            if not separator or not key or key in fields:
                raise refuse(
                    codes.USAGE,
                    "Fields need distinct names and name=value syntax.",
                    field=option,
                    suggestion="Supply each field once with --field or --json-field.",
                    exit_code=2,
                )
            if option == "field":
                fields[key] = value
                continue
            try:
                fields[key] = json_value(json.loads(value))
            except (ValueError, RecursionError, RefusalError):
                raise refuse(
                    codes.USAGE,
                    "A JSON field needs a valid, finite JSON value.",
                    field=option,
                    suggestion=(
                        "Use --field for text or --json-field name=<json> "
                        "for typed values."
                    ),
                    exit_code=2,
                ) from None
    return fields


@app.command("run")
@refusing("actions run", (codes.USAGE, *codes.REMOTE_CODES, *codes.ACTIONS_CODES))
def run(
    name: str,
    entity_key: Annotated[
        str | None,
        typer.Option(help="The row's key, for a new record or an action on a row."),
    ] = None,
    metric: Annotated[
        str | None,
        typer.Option(
            help="Bare METRIC name for a new annotation, without its dataset."
        ),
    ] = None,
    from_date: Annotated[
        str | None, typer.Option("--from", help="First date (YYYY-MM-DD).")
    ] = None,
    to_date: Annotated[
        str | None, typer.Option("--to", help="Last date of a range.")
    ] = None,
    narrow: Annotated[
        list[str] | None, typer.Option(help="dimension=value; repeat as needed.")
    ] = None,
    field: Annotated[
        list[str] | None,
        typer.Option(
            "--field",
            help="name=value as text; repeat for each field.",
        ),
    ] = None,
    json_field: Annotated[
        list[str] | None,
        typer.Option(
            "--json-field",
            help="name=<json> for numbers, booleans and other JSON values; repeat.",
        ),
    ] = None,
    record_id: Annotated[
        str | None, typer.Option(help="Existing record to version or hide.")
    ] = None,
    hide: Annotated[bool, typer.Option(help="Hide the existing record.")] = False,
    press_id: Annotated[
        str | None,
        typer.Option(
            help="The UUID of an earlier run whose answer was lost, to repeat it "
            "safely. A new one is made when left out."
        ),
    ] = None,
    confirm: Annotated[
        str | None,
        typer.Option(help="What a refused or dry-run delete asked to be sent back."),
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Run an action with your own sign-in and the roles it declares.

    Agents run it against a production project only when a person tells them to.
    No access:write grant is needed. Dry-run calls the server and is audited.
    Never retries a write. An action on a connection or a handler is one press:
    the output carries its press_id, and the same command with --press-id answers
    with the first send and sends nothing more. After a lost reply to any other
    action, read the records and the audit first.

    An action that starts from nothing takes neither --entity-key nor --record-id.
    A delete is refused with the text of what goes and a confirm value: show the
    person the text, and send it back with --confirm only when they say yes.

    Example: mb actions run add_note --entity-key P1 --field text=Called --json
    From nothing: mb actions run create_product --field name=Lamp
    Annotation: mb actions run add_annotation --metric revenue --from 2026-11-01
    --field text=Launch (the bare metric name; records.metric_qualified refuses
    dataset.metric). A trend's Add note on a page sends this same request.
    """
    # One on a connection or a handler sends; --record-id and --metric write records.
    sends = record_id is None and metric is None
    if (
        sum(item is not None for item in (entity_key, record_id, metric)) > 1
        or (metric is None and any((from_date, to_date, narrow)))
        or (metric is not None and not from_date)
        or (not sends and any(item is not None for item in (press_id, confirm)))
    ) or (hide and (record_id is None or field or json_field)):
        raise refuse(
            codes.USAGE,
            "Choose a create, version or hide operation.",
            field="body",
            suggestion=(
                "Use --metric with --from, --entity-key and --field, "
                "--record-id and --field, --record-id and --hide, or --field "
                "alone for an action that starts from nothing."
            ),
            exit_code=2,
        )
    fields = fields_from_options(field or [], json_field or [])
    payload: JsonObject = {}
    if entity_key is not None:
        payload["entity_key"] = entity_key
    if record_id is not None:
        payload["record_id"] = record_id
    if metric is not None:
        payload = {"attach_metric": metric, "attach_from": from_date}
        if to_date is not None:
            payload["attach_to"] = to_date
        if narrow:
            payload["narrow"] = fields_from_options(narrow, [])
    payload.update({"hide": True} if hide else {"fields": fields})
    press = press_id
    if sends:
        if press is None and not dry_run:
            press = str(uuid4())
        if press is not None:
            payload["press_id"] = press
        if confirm is not None:
            payload["confirm"] = confirm
    try:
        reply = remote_client(url).call(
            "run_action",
            path_parameters={"name": name},
            parameters={"dry_run": str(dry_run).lower()},
            body=payload,
        )
    except RefusalError as error:
        if press is not None and not dry_run:
            name_the_press(error, press)
        raise
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if press is not None:
        result = replace(result, details={**result.details, "press_id": press})
    answer("actions run", result, json_output)


def name_the_press(error: RefusalError, press: str) -> None:
    """Where the send may have happened, say how to ask again without a second."""
    status = error.details.get("http_status")
    # No answer to a request that left, a server's error, or a success that
    # could not be read. What never left this machine keeps its own advice.
    if not (
        error.details.get("request_may_have_reached_server") is True
        or (isinstance(status, int) and (status >= 500 or 200 <= status < 300))
    ):
        return
    error.details["press_id"] = press
    error.refusals[:] = [
        replace(
            item,
            suggestion="It may have been sent. For an action on a connection or a "
            f"handler, run the same command with --press-id {press}: it answers "
            "with the first send and sends nothing more. For one on records, read "
            "the records first.",
        )
        for item in error.refusals
    ]


@app.command("status")
@refusing("actions status", (codes.USAGE, *codes.REMOTE_CODES, *codes.ACTIONS_CODES))
def status(
    send_id: str,
    wait: Annotated[
        bool, typer.Option("--wait", help="Poll with backoff for up to 60 seconds.")
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read a connection action's status as its requester or an admin.

    Wait polls pending or sending writes for up to 60 seconds. It never retries
    the write. A final pending answer means the write is still queued or sending.
    `unknown` means it may have gone through: check the service before doing it
    again. Who sent it is also given the result, for 24 hours.

    Example: mb actions status <send_id> --wait --json
    """
    client = remote_client(url)
    deadline = monotonic() + 60
    delay = 0.5
    while True:
        reply = client.call("get_action_send", path_parameters={"id": send_id})
        data = reply.data
        if (
            not wait
            or not isinstance(data, dict)
            or data.get("status") not in {"pending", "sending"}
        ):
            break
        remaining = deadline - monotonic()
        if remaining <= 0:
            break
        sleep(min(delay, remaining))
        if monotonic() >= deadline:
            break
        delay = min(delay * 2, 5)
    answer(
        "actions status",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )
