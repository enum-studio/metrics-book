import json
import sys
from collections.abc import Collection
from dataclasses import replace
from difflib import get_close_matches
from enum import StrEnum
from pathlib import Path
from time import monotonic, sleep
from typing import Annotated, Any
from uuid import uuid4

import typer

from metrics_book.action_choices import (
    check_choices,
    fetch,
    list_fields,
    sources,
)
from metrics_book.commands import project_unusable
from metrics_book.commands.access import answer
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project, validate
from metrics_book.project.action_kinds import action_facts
from metrics_book.project.action_questions import Asker, Door
from metrics_book.project.action_tests import run_action_tests
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import WireReply, json_value
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.requests import answered, asked, stands_text
from metrics_book.remote.results import remote_result

app = typer.Typer(
    help="List declared actions, ask who may run them, and run them as yourself."
)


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
    codes.SCENARIOS_FAILED,
    codes.SCENARIOS_UNKNOWN_NAME,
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
    """Run what an action sends against the answers in its test.

    Reads tests/actions/NAME.yml, runs handlers/<handler>.py, where the action has
    one, in a process of its own and answers each call from the file. It compares the
    calls and the ending with `expect`. It sends nothing and reads no secret.
    `status` says how the run would end for the person: `done`, `failed`, which gives
    back what it held of a running total, or `unknown`, which keeps it. `steps` lists
    each step the handler named, for `expect: {steps: [...]}`, and `waits` the seconds
    of each action.again. `wakes` in the test says what comes back after each, and
    nobody sleeps. `continues` says the same of each time the person presses Continue
    after `action.fail(..., resume=True)`: every such run is listed as a test of its
    own, `can_continue` under `ended` says that there could be one, and
    `not_continued` why there could not. Who may run the action is asked by `mb check`.
    `mb help actions` has the format.

    On Linux the kernel keeps the handler from files and the network. Elsewhere only
    the interpreter does, which hostile code gets past: run only code you have read.

    Example: mb actions test create_product --json

    Refusal codes: actions.test_missing, actions.test_invalid, actions.test_failed,
    actions.unknown, scenarios.failed, scenarios.unknown_name.
    """
    if sys.platform != "linux":
        typer.echo(
            "A handler runs on this computer without the wall a server puts around "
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
                        # Null for a refused press: mb check asks that one.
                        "passed": not test.refusals if test.ran else None,
                        "requests": list(test.requests),
                        "ended": test.ended,
                        "status": test.status,
                        **({"steps": list(test.steps)} if test.steps else {}),
                        **({"waits": list(test.waits)} if test.waits else {}),
                    }
                    for test in tests
                ],
            },
        ),
        json_output=json_output,
        text="\n".join(
            f"{'passed' if test.ran else 'not run'}  {test.name}\n"
            + json.dumps(
                {
                    "requests": test.requests,
                    "ended": test.ended,
                    "status": test.status,
                    **({"steps": test.steps} if test.steps else {}),
                    **({"waits": test.waits} if test.waits else {}),
                },
                indent=2,
                ensure_ascii=False,
            )
            for test in tests
        ),
    )


CAN_CODES = (
    codes.ACTIONS_CERBOS_UNAVAILABLE,
    codes.ACTIONS_EVERYONE_INVALID,
    codes.ACTIONS_OUTSIDE_WITHIN,
    codes.ACTIONS_POLICY_INVALID,
    codes.ACTIONS_POLICY_MISSING,
    codes.ACTIONS_REFUSED,
    codes.ACTIONS_UNKNOWN,
    codes.ACTIONS_VALUE_MISSING,
    codes.USAGE,
    *codes.SHARED,
)


def _named_values(
    option: str, entries: list[str] | None, lists: Collection[str] = ()
) -> dict[str, str]:
    """Each name once, but a list's once for each choice, joined as a JSON array."""
    found: dict[str, str] = {}
    chosen: dict[str, list[str]] = {}
    for entry in entries or []:
        name, separator, value = entry.partition("=")
        if separator and name in lists:
            chosen.setdefault(name, []).extend([value] if value else [])
            found[name] = json.dumps(chosen[name])
            continue
        if not separator or not name or name in found:
            raise refuse(
                codes.USAGE,
                f"{option} takes name=value, each name once",
                field=option,
                value=entry,
                suggestion=f"Write {option} {name or 'name'}=<value> once.",
                exit_code=2,
            )
        found[name] = value
    return found


class Via(StrEnum):
    browser = "browser"
    cli = "cli"
    assistant = "assistant"
    api = "api"


class RecordDoes(StrEnum):
    create = "create"
    update = "update"
    delete = "delete"


@app.command("can")
@refusing("actions can", CAN_CODES)
def can(
    name: Annotated[str, typer.Argument(help="The action: the file stem in actions/.")],
    role: Annotated[
        list[str], typer.Option("--role", help="A role they hold; repeat for each.")
    ],
    attr: Annotated[
        list[str] | None,
        typer.Option(
            "--attr",
            help="name=a,b: an assigned value, as a list of text; name= for none, "
            "name=[] for an empty list; repeat.",
        ),
    ] = None,
    number: Annotated[
        list[str] | None,
        typer.Option(
            "--number",
            help="name=1000: an assigned value that is a number; name= for none; "
            "repeat.",
        ),
    ] = None,
    field: Annotated[
        list[str] | None,
        typer.Option(
            "--field", help="name=value: what they type; name= for none; repeat."
        ),
    ] = None,
    row: Annotated[
        list[str] | None,
        typer.Option(
            "--row",
            help="name=value: a column of the row under decide_on; name= for one that "
            "is empty or masked; repeat.",
        ),
    ] = None,
    total: Annotated[
        list[str] | None,
        typer.Option(
            "--total",
            help="name=4200: what counts in a total before this press, in the unit of "
            "this row; its own amount is added; repeat.",
        ),
    ] = None,
    email: Annotated[
        str | None,
        typer.Option(help="The address their sign-in verified; '' for none."),
    ] = None,
    person_id: Annotated[
        str | None, typer.Option("--id", help="Their id, for a policy that reads it.")
    ] = None,
    via: Annotated[
        Via | None,
        typer.Option(
            help="The door they come through. Default: browser, or api for a service "
            "account."
        ),
    ] = None,
    service_account: Annotated[
        bool, typer.Option("--service-account", help="Ask for a service account.")
    ] = False,
    does: Annotated[
        RecordDoes | None,
        typer.Option(
            help="What the request does, for an action on a record. Default: a new one."
        ),
    ] = None,
    project: Annotated[
        Path | None,
        typer.Option(
            "--project", help="A folder in the project. Default: the working directory."
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Say whether someone may run an action with these values, and which rule says so.

    Asks the pinned Cerbos what the api asks, from the project's files: `run` of
    the policy all actions share, then `submit` of the action's own policy. For an
    action on an app it asks `hold` on the operation's permission, not `run`, and
    then `submit` of the permission's own policy where it has one. No stack runs,
    nothing is sent and nothing is written. Exits 0 for yes and 1 for no.

    A value the policy reads and you left out is named (actions.value_missing), and
    `allowed` is null, whatever Cerbos said without it. So is a required field. Say
    that there is none with nothing after the =, as in --row country=: Cerbos is then
    asked without it, as the api asks where there is none. The rule is named when
    it has a `name` and an `output`. `questions` holds what Cerbos was asked, and
    `not_asked` what the api checks besides, such as whether they may see the row.

    It says yes or no, never how much: the policy is tested here, and a test takes
    values. `mb actions show` prints the limit of whoever is signed in.

    Example: mb actions can refund --role support --attr markets=DK
    --field amount=800 --row status=open --row country=DK --json

    Refusal codes: actions.refused, actions.outside_within, actions.value_missing,
    actions.cerbos_unavailable, actions.policy_missing, actions.policy_invalid,
    actions.everyone_invalid, actions.unknown.
    """
    from metrics_book import action_answers

    if service_account and email is not None:
        raise refuse(
            codes.USAGE,
            "A service account has no address",
            field="--email",
            value=email,
            suggestion="Leave out --email, or --service-account.",
            exit_code=2,
        )
    if service_account and via is Via.browser:
        raise refuse(
            codes.USAGE,
            "A service account signs in to no browser",
            field="--via",
            value=via.value,
            suggestion="Leave out --via: a service account comes through the api.",
            exit_code=2,
        )
    door: Door = via.value if via else ("api" if service_account else "browser")
    try:
        root = load_project(project).root
        action, kind = action_answers.load_action(root, name)
        if kind is not None and does is not None:
            raise refuse(
                codes.USAGE,
                f"{name} does {kind}, as its file says",
                field="--does",
                value=does,
                suggestion="Leave out --does: it is for an action on a record.",
                exit_code=2,
            )
        found = action_answers.answer(
            root,
            action,
            kind or (does.value if does else action_answers.record_does(root, action)),
            Asker(
                person_id or action_answers.UNNAMED,
                "service_account" if service_account else "person",
                list(dict.fromkeys(role)),
                action_answers.assigned_values(
                    root,
                    action,
                    _named_values("--attr", attr),
                    _named_values("--number", number),
                ),
                email,
                door,
                door,
            ),
            action_answers.typed_fields(
                action,
                _named_values(
                    "--field",
                    field,
                    {
                        each["name"]
                        for each in action["fields"]
                        if each["type"] == "list"
                    },
                ),
            ),
            action_answers.row_values(root, action, _named_values("--row", row)),
            action_answers.totals_before(action, _named_values("--total", total)),
        )
    except ProjectError as error:
        raise project_unusable(error) from error
    by = f"the policy {found.policy}" if found.policy else found.decided_by
    named = ", ".join(rule.name for rule in found.rules)
    by += f", rule {named}" if named else ""
    if found.allowed is None:
        text = "missing: " + ", ".join(found.missing)
        text += ". The answer rests on it. Give each one. Nothing after the = says "
        text += "that there is none, but a required field needs a value."
    elif found.allowed:
        text = f"yes: {by}"
    else:
        text = f"no: {by}. " + " ".join(each.rule for each in found.refusals)
    emit(
        "actions can",
        Result(
            refusals=found.refusals,
            details={
                "action": name,
                "allowed": found.allowed,
                "decided_by": found.decided_by,
                "policy": found.policy,
                "rules": [
                    {"name": rule.name, "says": rule.says} for rule in found.rules
                ],
                "says": found.says,
                "missing": list(found.missing),
                "not_asked": list(action_answers.NOT_ASKED),
                "questions": list(found.questions),
            },
        ),
        json_output=json_output,
        text=text,
        complaint=text,
    )


@app.command("show")
@refusing("actions show", (codes.USAGE, *codes.REMOTE_CODES, *codes.ACTIONS_CODES))
def show(
    name: Annotated[str, typer.Argument(help="The action: the file stem in actions/.")],
    entity_key: Annotated[
        str | None,
        typer.Option(help="The key of one row: the limits then hold for that row."),
    ] = None,
    metric: Annotated[
        str | None,
        typer.Option(help="Bare METRIC name, for an action on a metric."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Say what you may do with an action, before you try: "Amount at most 1,000 EUR.".

    The action's `summary`, where it has one, is printed above the limits, and its
    `done` line, the heading a person reads after a press, below them.

    Asks the running stack with your own sign-in, and answers for you, through the
    command line: a policy may allow more or less in the browser. It runs nothing
    and is audited. `limits` are conditions that must all hold. `more_rules` says
    that others apply which cannot be said exactly, so a press may still be
    refused. `allowed: false` says that no value would pass, and exits 0: it is an
    answer. A number has its unit. Where each row says the unit, name one with
    --entity-key to see the number. What is left of a running total is printed too,
    such as "800 of 5,000 EUR left in 1 day" or "2 of 3 times left in 7 days":
    `left` and `presses_left` in the answer. It is as of now, and nothing is held
    for you. A total that everyone shares needs --entity-key where the action
    starts from a row.

    --entity-key also gives `row`, where something names these rows: the `name` of the
    row as you see it, which the project's pages declare with `label:`, or `hidden`
    where it is masked for you. A row you may not see answers like a missing action.
    A key that no row has yet, such as of a thing made in an app a moment ago, is
    `not_in_data: true` and "Not in our data yet, so check the number", where no row
    rule is on that data and the action needs nothing of the row.

    For an action with `from_row`, `row` also holds every value of the
    row that a press would send to the service, when it was read, and the `digest`
    that confirms them. One you see masked is refused (actions.row_held).

    An action you may not run answers like one that does not exist. `mb actions
    can` asks about somebody else from the project's files, with values.

    Example: mb actions show refund --entity-key 1001 --json
    """
    reply = remote_client(url).call(
        "get_action_limits",
        path_parameters={"name": name},
        parameters={
            key: value
            for key, value in (("entity_key", entity_key), ("metric", metric))
            if value is not None
        },
    )
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    shown = reply.data if isinstance(reply.data, dict) else {}
    done_text = "" if json_output else row_to_confirm(shown.get("row"), entity_key)
    # A unit or a value of a list may come from the warehouse.
    summary, text, done = (
        "".join(each for each in str(shown.get(key) or "") if each.isprintable())
        for key in ("summary", "text", "done")
    )
    lines = (summary, text, f"When done: {done}" if done else "", done_text)
    emit(
        "actions show",
        result,
        json_output=json_output,
        text="\n".join(line for line in lines if line),
    )


def printed(text: str) -> str:
    """A value with nothing hidden in it: what no terminal shows is written out."""
    return "".join(
        each if each.isprintable() else each.encode("unicode_escape").decode()
        for each in text
    )


def row_called(row: object, key: str | None) -> str:
    """The row by its name and its key, as a person reads it before a press; "" where
    nothing names it."""
    name = row.get("name") if isinstance(row, dict) else None
    if not isinstance(name, dict):
        return ""
    at = printed(key or "")
    if name.get("hidden") is True:
        return f"For {at}, name hidden from you"
    if name.get("not_in_data") is True:
        return f"For {at}\nNot in our data yet, so check the number"
    if not isinstance(text := name.get("text"), str):
        return ""
    return f"For {printed(json.dumps(text, ensure_ascii=False))} ({at})"


def not_in_data(row: object) -> bool:
    """No row has the key in our data yet, so there is only the key to check."""
    name = row.get("name") if isinstance(row, dict) else None
    return isinstance(name, dict) and name.get("not_in_data") is True


def row_lines(row: object) -> str:
    """The values a press sends of its row, a line each, and when they were read. Text
    stands in quotes, so an empty one and a space at its end are seen."""
    if not isinstance(row, dict) or not isinstance(columns := row.get("columns"), list):
        return ""
    if not columns:
        return ""
    lines = [
        f"  {printed(str(each.get('name')))}: "
        + printed(json.dumps(each.get("value"), ensure_ascii=False))
        for each in columns
        if isinstance(each, dict)
    ]
    return "\n".join([*lines, f"  read at {printed(str(row.get('read_at')))}"])


def row_to_confirm(row: object, key: str | None) -> str:
    """What the row is called, the values a press would send of it, and what confirms
    both."""
    if not isinstance(row, dict):
        return ""
    named = row_called(row, key)
    if not (lines := row_lines(row)):
        if not named or not isinstance(row.get("digest"), str):
            return named
        while_ = "is not in our data" if not_in_data(row) else "is called that"
        return (
            f"{named}\nTo run it for this row only while it {while_}, add "
            f"--confirm-row {printed(row['digest'])}"
        )
    return (f"{named}\n" if named else "") + (
        f"What a press sends of this row:\n{lines}\n"
        "Only when the person says these may leave, run the action with "
        f"--confirm-row {printed(str(row.get('digest')))}"
    )


def confirm_the_row(error: RefusalError, key: str | None, json_output: bool) -> None:
    """Show what the row is called and what would leave of it, and say how to send it
    once somebody agrees."""
    row = error.details.get("row")
    digest = row.get("digest") if isinstance(row, dict) else None
    if not isinstance(digest, str):
        return
    called, lines = row_called(row, key), row_lines(row)
    if not json_output:
        if called:
            typer.echo(called, err=True)
        if lines:
            typer.echo("This would be sent of the row:\n" + lines, err=True)
    # A delete asks for its own confirmation too, and takes both at once.
    delete = (
        f"--confirm {error.refusals[0].value} "
        if error.details.get("api_error") == codes.ACTIONS_UNCONFIRMED
        else ""
    )
    row_said = (
        "the key, and that it is not in our data yet so they check the number"
        if not_in_data(row)
        else "what the row is called and its key"
    )
    what = " and ".join(
        [
            *([] if lines and not called else [row_said]),
            *(["every value under row"] if lines else []),
            *(["what goes"] if delete else []),
        ]
    )
    agreed = "that these may leave" if lines else "that it is the one they mean"
    error.refusals[:] = [
        replace(
            item,
            suggestion=f"Nothing was sent. Show the person {what}. Only "
            f"when they say {agreed}, run the same command with "
            f"{delete}--confirm-row {digest}",
        )
        for item in error.refusals
    ]


def fields_from_options(
    field: list[str], json_field: list[str], lists: Collection[str] = ()
) -> JsonObject:
    """Each name once, but one of `lists`, the list fields of the local project,
    once for each choice of its --field."""
    fields: JsonObject = {}
    chosen: dict[str, list[str]] = {}
    for option, entries in (("field", field), ("json_field", json_field)):
        for entry in entries:
            key, separator, value = entry.partition("=")
            again = option == "field" and key in chosen
            if not separator or not key or (key in fields and not again):
                raise refuse(
                    codes.USAGE,
                    "Fields need distinct names and name=value syntax.",
                    field=option,
                    suggestion="Supply each field once with --field or --json-field; "
                    "in the project, a list's --field once for each choice.",
                    exit_code=2,
                )
            if option == "field":
                if key in lists:
                    chosen.setdefault(key, []).extend([value] if value else [])
                    fields[key] = list(chosen[key])
                else:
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
        typer.Option(
            help="The row's key, for a new record or an action on a row, or the "
            "object's key in an app."
        ),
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
    confirm_row: Annotated[
        str | None,
        typer.Option(
            help="The digest of the row's name and values that a refused or dry run, "
            "or `mb actions show`, printed."
        ),
    ] = None,
    wait: Annotated[
        bool,
        typer.Option(
            "--wait/--no-wait",
            help="Wait until the person answers in their browser, or say how it "
            "stands now.",
        ),
    ] = True,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Run an action with your own sign-in, if its roles and its policy let you.

    Agents run it against a production project only when a person tells them to.

    An action that changes something asks first. The command prints a link and waits:
    you see what would change on that page, and approve or decline it in your own
    browser, for a day. Give the person the link; nobody approves it from here. The
    link goes to stderr, and stdout has the outcome: `request.state` is `approved`,
    and `sent` how far it came. Declined, run out or ended with its sign-in is
    refused (actions.not_approved), and nothing was changed. --no-wait prints the
    link and how it stands now; the same command with --press-id comes back to it.
    A service account, and a development stack of `mb dev up`, change at once.

    No access:write grant is needed. Dry-run calls the server and is audited.
    Never retries a write. An action on a connection, a handler or an app is one
    press: the output carries its press_id, and the same command with --press-id
    answers with the first send and sends nothing more. After a lost reply to any
    other action, read the records and the audit first.

    An action that starts from nothing takes neither --entity-key nor --record-id.
    A delete is refused with the text of what goes and a confirm value: show the
    person the text, and send it back with --confirm only when they say yes.

    An action with `confirm: true` on a row that has a name is refused without
    --confirm-row (actions.row_unconfirmed), and prints the name: show the person what
    the row is called, and run it again with the digest only when they say that it is
    the one they mean. Any other action on a row runs without it. A digest from before
    the row was renamed is refused (actions.row_changed) and the new name printed.

    A key that no row has in our data yet is printed alone with "Not in our data yet, so
    check the number", and needs --confirm-row in the same way. Where the row arrives
    with a name before the press, nothing is sent and the name is printed. Where a row
    rule is on that data it answers like a missing action, as a row of somebody else.

    An action with `from_row` sends values of the row to an outside service. The first
    run prints them and is refused (actions.row_unconfirmed), as --dry-run prints them
    under `row`: show the person every value, and run it again with --confirm-row and
    the digest only when they say yes. Where the row changed meanwhile nothing is sent
    and the new values are printed (actions.row_changed).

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
        or (
            not sends
            and any(item is not None for item in (press_id, confirm, confirm_row))
        )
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
    fields = fields_from_options(field or [], json_field or [], local_lists(name))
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
        if confirm_row is not None:
            payload["row_digest"] = confirm_row
    client = remote_client(url)
    # A repeat answers with the first send, so it asks for no choices again.
    if press_id is None and fields and local_choices(name):
        check_choices(client, name, fields, entity_key)
    try:
        reply = client.call(
            "run_action",
            path_parameters={"name": name},
            parameters={"dry_run": str(dry_run).lower()},
            body=payload,
        )
    except RefusalError as error:
        if press is not None and not dry_run:
            name_the_press(error, press)
        confirm_the_row(error, entity_key, json_output)
        raise
    if (request := asked(reply.data)) is not None:
        again = (
            "The same command comes back to it while it waits."
            if press is None
            else f"The same command with --press-id {press} comes back to it."
        )
        try:
            stands = answered(client, request, wait=wait, again=again)
        except RefusalError as error:
            if press is not None:
                error.details["press_id"] = press
            raise
        data = {"status": stands["state"], "record": None, "request": stands}
        result = remote_result(
            data, status_code=reply.status_code, request_id=reply.request_id
        )
        if press is not None:
            result = replace(result, details={**result.details, "press_id": press})
        emit("actions run", result, json_output=json_output, text=stands_text(stands))
    answer_the_press("actions run", reply, press, entity_key, json_output)


def answer_the_press(
    command: str,
    reply: WireReply,
    press: str | None,
    key: str | None,
    json_output: bool,
) -> None:
    """What was queued, or what a dry run says a press would send."""
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if press is not None:
        result = replace(result, details={**result.details, "press_id": press})
    data = result.details.get("data")
    if not json_output and isinstance(data, dict) and (row := data.get("row")):
        # A dry run's values are read by a person: each on its line, not as JSON.
        rest = {key: value for key, value in data.items() if key != "row"}
        told = json.dumps({**result.details, "data": rest}, indent=2)
        emit(
            command,
            result,
            json_output=False,
            text=f"{told}\n{row_to_confirm(row, key)}",
        )
    answer(command, result, json_output)


def local_lists(name: str) -> set[str]:
    """The action's list fields, as the project here says. Outside a project a
    --field given once is text, which the api refuses where it wants a list."""
    try:
        return list_fields(name)
    except ProjectError:
        return set()


def local_choices(name: str) -> bool:
    """Whether the project here says that a field of the action takes options_from.
    Outside a project the api alone checks the value."""
    try:
        return bool(sources(name))
    except ProjectError:
        return False


@app.command("options")
@refusing(
    "actions options",
    (
        codes.PROJECT_UNUSABLE,
        codes.FILESYSTEM,
        codes.USAGE,
        *codes.REMOTE_CODES,
        *codes.ACTIONS_CODES,
    ),
)
def options(
    name: str,
    field: str,
    entity_key: Annotated[
        str | None,
        typer.Option(help="The row's key, where the read starts from a row."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Print the choices of a field with options_from.

    It runs the field's read action with your own sign-in, as `mb actions run`
    does: its roles, limits, pauses and audit are the read's own. Agents run it
    against a production project only when a person tells them to.

    Example: mb actions options add_member list --json
    """
    try:
        found = sources(name)
    except ProjectError as error:
        raise project_unusable(error) from error
    if field not in found:
        near = get_close_matches(field, found, n=1, cutoff=0)
        raise refuse(
            codes.USAGE,
            "This field takes no choices from a read.",
            field="field",
            suggestion=(
                f"Use {near[0]}." if near else "Name a field with options_from."
            ),
            exit_code=2,
        )
    choices = fetch(remote_client(url), found[field], entity_key)
    answer("actions options", Result(details={"options": choices}), json_output)


@app.command("continue")
@refusing("actions continue", (codes.USAGE, *codes.REMOTE_CODES, *codes.ACTIONS_CODES))
def continue_send(
    send_id: Annotated[str, typer.Argument(help="Your own send that stopped.")],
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
    confirm_row: Annotated[
        str | None,
        typer.Option(
            help="The digest of the row's name and values that a refused or dry run "
            "printed."
        ),
    ] = None,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Go on with your own send that stopped halfway, from where it stopped.

    Agents run it against a production project only when a person tells them to.
    Outside a development stack the person presses Continue under Sent in their own
    browser, and here it is refused (assistants.press_required); --dry-run still says
    what would go.
    `mb actions status` and `mb actions sent` say with `continue_until` that a send can
    be continued, and until when: 24 hours after it stopped. What is done is not done
    again. The action, the row and the values are those of the first send, and cannot
    be changed here. It is a new send with an id of its own, under the same roles,
    policy and limits as any press, and each send can be continued once.

    Run it with --dry-run first. Under `continues` it prints the steps that are
    `finished`, the `fields` that go again, the `services` they go to, and each value of
    the row that `changed` since, with what it `was`. Show the person all of it and
    every value under `row`, and run it with --confirm-row and the digest only when they
    say yes. A delete needs --confirm as well, as for `mb actions run`.

    Refused with actions.not_continued, whose `value` says why: `again` (it was
    continued already), `nothing` (it did not stop where it can go on, or what it kept
    for that is gone), `untold` (nobody can tell how far it came: check the service),
    `often` (continued 5 times), `late` (over 24 hours), `access` (your access or your
    sign-in has changed since) or `changed` (the action is another one now). Somebody
    else's send answers like a missing one.

    Example: mb actions continue <send_id> --dry-run --json
    """
    press = press_id
    if press is None and not dry_run:
        press = str(uuid4())
    payload: JsonObject = {
        name: value
        for name, value in (
            ("press_id", press),
            ("confirm", confirm),
            ("row_digest", confirm_row),
        )
        if value is not None
    }
    try:
        reply = remote_client(url).call(
            "continue_action_send",
            path_parameters={"id": send_id},
            parameters={"dry_run": str(dry_run).lower()},
            body=payload,
        )
    except RefusalError as error:
        if press is not None and not dry_run:
            name_the_press(error, press)
        # The send's own row, so the key is what `mb actions sent` calls it.
        confirm_the_row(error, None, json_output)
        raise
    answer_the_press("actions continue", reply, press, None, json_output)


def name_the_press(error: RefusalError, press: str) -> None:
    """Where the send may have happened, say how to ask again without a second."""
    # A record write, which has no press: the api's own advice is to look first.
    if error.details.get("api_error") == codes.ACTIONS_OUTCOME_UNKNOWN:
        return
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

    Wait polls pending, sending or waiting writes for up to 60 seconds. It never
    retries the write. A final pending answer means the write is still queued or
    sending. `waiting` means its handler looks again at `wakes_at`, by itself: ask
    after that time, and do not send it again. `waits` counts how often it has. One
    that ends while it waits says why in `reason` and `advice`: `connection_changed`,
    `paused`, `access_changed` or `wait_over`.
    `unknown` means it may have gone through: check the service before doing it
    again. `effect` says what was done at the service: `none`, `part`, `all` or
    `unknown`. After `part` a repeat does the done part twice. Who sent it is also
    given the result, for 24 hours, and each call of a handler, with `write`. Where a
    handler said done and the calls do not bear it out, what it said is in
    `run.result`, never in `result`. Where the action's file names `steps`, those the
    run came to are there in its words, each `finished`, `running` or `stopped`, and
    `last_finished` names the last that finished of a run that did not do all of it.
    `continue_until` on your own send means that it stopped where it can go on: see
    `mb actions continue`. `continues` and `continued_by` name the sends before and
    after it.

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
            or data.get("status") not in {"pending", "sending", "waiting"}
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


@app.command("sent")
@refusing("actions sent", (codes.USAGE, *codes.REMOTE_CODES, *codes.ACTIONS_CODES))
def sent(
    everyone: Annotated[
        bool,
        typer.Option("--everyone", help="What everyone sent. Administrators only."),
    ] = False,
    limit: Annotated[
        int, typer.Option(min=1, max=100, help="How many sends to a page.")
    ] = 25,
    cursor: Annotated[
        str | None, typer.Option(help="Continue from next_cursor.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List what you sent through actions on a connection, a handler or an app.

    Newest first. Sends are never deleted, so the list goes back to the first one.
    Each has the `status`, `effect`, `reason` and `advice` of `mb actions status`.
    `on` names the row it was about while you may see it; otherwise its label says
    "A row you can no longer see", or that the action has changed since, and no
    field holds its key. It is null for an action that starts from no row. Its
    `not_in_data` says that the row was not in our data when it was sent: the key
    stands alone, also after the row has arrived.
    `when_done` holds the action's `done` line, for a send whose `effect` is
    `all`. `steps` and `last_finished` say where a handler's run is or ended, in the
    words of the action's file, and `wakes_at` when one that is `waiting` looks again.
    `message` is the handler's own sentence, for 24
    hours and only on your own sends. `continue_until`, also only there, says that
    `mb actions continue` can go on with it until then. `opens` says whether
    `mb actions status` answers you for that send. What was typed is in no list.

    --everyone adds `who`, and is refused to anybody but an administrator.

    Example: mb actions sent --json
    Everyone's: mb actions sent --everyone --limit 50 --json
    """
    reply = remote_client(url).call(
        "list_action_sends",
        parameters={
            "limit": str(limit),
            **({"everyone": "true"} if everyone else {}),
            **({"cursor": cursor} if cursor is not None else {}),
        },
    )
    answer(
        "actions sent",
        remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        ),
        json_output,
    )
