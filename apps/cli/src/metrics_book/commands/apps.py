"""mb apps: the project's apps with their own backend, as apps/<name>.yml
declares them. list, show and new read and write the checkout alone. verify asks
a running app (metrics_book.app_backends.verify), try sends one of its
operations to it on this machine (metrics_book.app_backends.try_operation), and
preview takes pictures of it there (metrics_book.app_backends.preview)."""

import difflib
import json
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, NoReturn

import typer

from metrics_book.app_backends.starter import (
    PACKAGE_FILE,
    feed_secret,
    new_app,
    signing_secret,
    write_app,
)
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Check, Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.project.app_files import (
    FOLDER,
    GOALS,
    AppFile,
    compiled_app,
    load_app_files,
)
from metrics_book.project.codeowners import CODEOWNERS_PATHS, codeowners_files
from metrics_book.project.pages import load_shell, menu_entries
from metrics_book.project.ui import default_ui

app = typer.Typer(
    help=(
        "Declare an app with its own backend, start one from a working example, "
        "show who can do what in it, and check a running one. An app opens in the "
        "web app's sidebar, shows governed numbers, puts live columns on pages, and "
        "gives its tables to the warehouse and says what waits for its people. "
        "An action may call one of its operations."
    )
)
CODES = (
    codes.APPS_INVALID,
    codes.APPS_NOT_FOUND,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.FILESYSTEM,
)
NOT_SERVED = "not served yet"
OFF = "off in shell.yml"
# Every contract of the file but its permissions, and what each one is.
CONTRACTS = {
    "screens": "Screens",
    "opens": "Opened from a page or another app",
    "operations": "Accepts from an action",
    "actions": "Actions it may ask for",
    "records": "Record types it may read",
    "links": "Pages and apps' entries it may open",
    "reads": "Governed numbers it may read",
    "provides": "Live values for pages",
    "views": "Views for pages",
    "feeds": "Gives the warehouse",
    "work": "Work it tells people about",
}
# The contracts this version runs. A step that serves another one adds it here.
SERVED = (
    "screens",
    "opens",
    "operations",
    "actions",
    "records",
    "links",
    "reads",
    "provides",
    "views",
    "feeds",
    "work",
)


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _apps(root: Path) -> tuple[AppFile, ...]:
    try:
        return load_app_files(root)
    except ProjectError as error:
        raise refuse(
            codes.APPS_INVALID,
            str(error),
            field=error.field or FOLDER,
            value=error.value,
            suggestion=error.suggestion or "Fix the file, then run mb check.",
        ) from error


def _places(root: Path, name: str) -> list[dict[str, object]]:
    """Where shell.yml lists the app: the group, the folder of it where it is in
    one, and the screen, None for its first."""
    try:
        groups = load_shell(root).get("groups", [])
    except ProjectError as error:
        raise project_unusable(error, field="shell.yml") from error
    return [
        {
            "group": group["name"],
            **({"folder": folder["folder"]} if folder else {}),
            "screen": entry.get("screen"),
        }
        for group in groups
        for _, entry, folder in menu_entries(group)
        if isinstance(entry, dict) and entry.get("app") == name != GOALS
    ]


def _served(root: Path) -> bool:
    """Whether the web app opens apps; ui in shell.yml can turn that off."""
    try:
        ui = default_ui(load_shell(root).get("ui"))
    except ProjectError as error:
        raise project_unusable(error, field="shell.yml") from error
    return bool(ui["enabled"]) and "apps" not in ui["sections"]["off"]


def _permission_line(name: str, permission: dict[str, Any]) -> str:
    marks = [
        word
        for key, word in (
            ("writes", "changes something"),
            ("sensitive", "sensitive"),
            ("guests", "open to visitors of the demo"),
        )
        if permission.get(key) is True
    ]
    holders = ", ".join(permission["roles"]) or "nobody"
    noted = f" ({', '.join(marks)})" if marks else ""
    policy = permission.get("policy")
    narrowed = f", as the policy {policy} narrows it" if policy else ""
    return f"  {permission['label']}{noted}: {holders}{narrowed}  [{name}]"


def _contract_lines(key: str, entries: Any) -> list[str]:
    lines = [CONTRACTS[key] + ("" if key in SERVED else f" ({NOT_SERVED})") + ":"]
    if isinstance(entries, list):
        return [
            *lines,
            *(
                f"  {name}"
                if isinstance(name, str)
                else f"  {name['opens']} in the app {name['app']}"
                for name in entries
            ),
        ]
    for name, entry in entries.items():
        parts = [
            str(entry[part])
            for part in ("label", "path", "object", "rows", "by", "entity")
            if part in entry
        ]
        if "metrics" in entry:
            parts.append("metrics " + ", ".join(entry["metrics"]))
        if "columns" in entry:
            parts.append("columns " + ", ".join(entry["columns"]))
        if "permission" in entry:
            parts.append(f"needs {entry['permission']}")
        lines.append(f"  {name}: {'; '.join(parts)}")
    return lines


def _text(shown: dict[str, Any], places: list[dict[str, object]], opens: bool) -> str:
    listed = ", ".join(
        str(place["group"])
        + (f", folder {place['folder']}" if "folder" in place else "")
        + f" ({place['screen'] or 'its first screen'})"
        for place in places
    )
    lines = [
        f"{shown['label']}  {shown['name']}",
        *([shown["description"]] if "description" in shown else []),
        "",
        f"Owner: {shown['owner']}",
        f"Origin: {shown['origin']}",
        f"Contract: {shown['contract']}",
        *(
            [f"Service account: {shown['service_account']}"]
            if "service_account" in shown
            else []
        ),
        *(
            [f"Receives about the person: {', '.join(shown['attributes'])}"]
            if shown.get("attributes")
            else []
        ),
        f"In the sidebar{'' if opens else f' ({OFF})'}: "
        f"{listed or 'not listed in shell.yml'}",
        "",
        "Who can do what:",
        *(
            _permission_line(name, entry)
            for name, entry in shown["permissions"].items()
        ),
    ]
    for key in CONTRACTS:
        if shown.get(key):
            lines += ["", *_contract_lines(key, shown[key])]
    return "\n".join(lines)


@app.command("list")
@refusing("apps list", CODES)
def list_apps(json_output: JsonOption = False) -> None:
    """List the apps in apps/ with their screens and the roles that may open them.

    The project's own frontends in access/apps.yml are not listed here.

    Example: mb apps list --json
    """
    root = _root()
    opens = _served(root)
    rows: list[dict[str, object]] = []
    lines: list[str] = []
    for each in _apps(root):
        shown = compiled_app(each)
        roles = sorted(
            {role for entry in shown["permissions"].values() for role in entry["roles"]}
        )
        rows.append(
            {
                "name": each.name,
                "label": shown["label"],
                "description": shown.get("description"),
                "owner": shown["owner"],
                "origin": shown["origin"],
                "contract": shown["contract"],
                "screens": list(shown["screens"]),
                "opened_by": roles,
                "served": opens,
                "file": f"{FOLDER}/{each.name}.yml",
            }
        )
        lines.append(
            f"{each.name}  {shown['label']}  {shown['origin']}  "
            f"opened by {', '.join(roles) or 'nobody'}"
        )
    text = "\n".join(lines)
    emit(
        "apps list",
        Result(details={"apps": rows}),
        json_output=json_output,
        text=text
        + (
            ""
            if opens
            else "\n\nThe web app opens none of them: ui in shell.yml turns apps off."
        )
        if rows
        else f"No apps. Declare one in {FOLDER}/<name>.yml; see mb help apps.",
    )


def _named(root: Path, name: str) -> AppFile:
    apps = {each.name: each for each in _apps(root)}
    if name in apps:
        return apps[name]
    near = difflib.get_close_matches(name, sorted(apps), n=1, cutoff=0)
    raise refuse(
        codes.APPS_NOT_FOUND,
        f"{FOLDER}/ declares no app called {name}",
        field="name",
        value=name,
        suggestion=f"Use {near[0]}, or run mb apps list."
        if near
        else f"Declare it with mb apps new {name}; see mb help apps.",
    )


@app.command()
@refusing("apps show", CODES)
def show(name: str, json_output: JsonOption = False) -> None:
    """Show who can do what in an app, and what it reads, feeds and accepts.

    `served` says whether the web app opens apps, which ui in shell.yml can turn
    off. `not_served` lists the contracts this version checks and does not run.

    Example: mb apps show purchasing --json
    """
    root = _root()
    shown = compiled_app(_named(root, name))
    places = _places(root, name)
    opens = _served(root)
    emit(
        "apps show",
        Result(
            details={
                "app": shown,
                "sidebar": places,
                "served": opens,
                "not_served": [
                    k for k in CONTRACTS if k not in SERVED and shown.get(k)
                ],
                "file": f"{FOLDER}/{name}.yml",
            }
        ),
        json_output=json_output,
        text=_text(shown, places, opens),
    )


@app.command()
@refusing(
    "apps new",
    (
        *CODES,
        codes.APPS_EXISTS,
        codes.APPS_NAME_TAKEN,
        codes.APPS_ORIGIN_INVALID,
        codes.APPS_ORIGIN_NOT_BARE,
        codes.APPS_ORIGIN_NOT_HTTPS,
        codes.APPS_ORIGIN_SHARED,
        codes.APPS_STARTER_FOLDER,
    ),
)
def new(
    name: str,
    starter: Annotated[
        Path | None,
        typer.Option(
            "--starter",
            help=(
                "Also copy a working app to this new or empty folder outside the "
                "project's own: an order app with a server that checks the person, a "
                "pretend supplier and its tests, in TypeScript."
            ),
        ),
    ] = None,
    origin: Annotated[
        str | None,
        typer.Option(
            help="Where the app will run, such as https://purchasing.example.com."
        ),
    ] = None,
    owner: Annotated[
        str | None,
        typer.Option(help="The email address of who answers for the app."),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Declare an app with its own backend in apps/NAME.yml, and start its code.

    The file holds a screen, two permissions and a feed to change into your own,
    with each key explained. Without --origin and --owner it holds example values.
    secrets.yml gets the name of the secret the feed is read with, never a value.
    compose.yml gets what the jobs service sends actions with, where mb wrote that file.
    --starter writes the app itself to a folder of its own, usually beside the
    project and in a repository of its own. All of it is written, or nothing.

    `next` in the answer lists what is left to do, in order: the app's owner in
    CODEOWNERS, its place in shell.yml, and how to run it. @metrics-book/app is not
    on npm yet, so the app takes it from a file that its README says how to make.

    Example: mb apps new purchasing --starter ../purchasing --json
    """
    root = _root()
    made = new_app(name, origin=origin, owner=owner)
    changed, diff = write_app(root, made, starter, dry_run=dry_run)
    owners_file = (codeowners_files(root) or CODEOWNERS_PATHS)[0]
    steps = [
        f"Give the folder an owner in {owners_file}, in a change of its own that "
        "is merged first: "
        + " and ".join(" ".join(line.split()) for line in made.owner_lines),
        f"Set label, owner, origin and the roles in {FOLDER}/{name}.yml, and what "
        "its actions say and do in " + " and ".join(made.actions),
        f"List it in a group of shell.yml: - {{app: {name}}}",
        "Run mb check",
        f"Have a person set {feed_secret(name)} with mb secrets set, and give the app "
        "the same value as METRICS_BOOK_FEED_TOKEN, before it runs on its https "
        f"address; or take feeds out of {FOLDER}/{name}.yml",
        f"Have a person set {signing_secret(name)} with mb secrets set, and give the "
        "app the same value as METRICS_BOOK_SIGNING_KEY: it signs what "
        "the app's actions send to it",
        f"Deliver what you press on a development stack with mb apps try {name} "
        f"--queued --watch --app {_local_app(name)}: the stack itself never reaches "
        "an app on this machine. "
        f"mb apps try {name} lists the command that tries an operation with no press",
        *(
            []
            if starter is None
            else [
                f"Put {PACKAGE_FILE} in {starter}, as Get the package in its README.md "
                "says: npm does not have @metrics-book/app yet",
                f"Follow {starter / 'README.md'} to run it beside mb dev up",
            ]
        ),
    ]
    emit(
        "apps new",
        Result(
            changed=() if dry_run else changed,
            details={
                "app": name,
                "file": f"{FOLDER}/{name}.yml",
                "starter": None if starter is None else str(starter),
                "dry_run": dry_run,
                "diff": diff,
                "next": steps,
            },
        ),
        json_output=json_output,
        text=diff
        if dry_run
        else "\n".join(
            [
                *(f"wrote {each}" for each in changed),
                "",
                "Next:",
                *(f"{number}. {step}" for number, step in enumerate(steps, 1)),
            ]
        ),
    )


@app.command()
@refusing(
    "apps feed",
    (
        *CODES,
        codes.APPS_EXISTS,
        codes.APPS_FEED_UNTAGGED_PERSONAL,
        codes.APPS_SECRET_MISSING,
        codes.APPS_UNKNOWN_COLUMN,
        codes.APPS_UNKNOWN_POLICY_TAG,
        codes.DOMAINS_INVALID,
        codes.DOMAINS_UNDECLARED,
    ),
)
def feed(
    name: str,
    domain: Annotated[
        str | None,
        typer.Option(
            help="The domain of access/domains.yml the datasets are in. It decides who "
            "reads them, so it is asked for and not guessed."
        ),
    ] = None,
    feeds: Annotated[
        list[str] | None,
        typer.Option("--feed", help="A feed to write. Repeat it. Left out: every one."),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Write the models and the dataset that make metrics of an app's feeds.

    From what apps/NAME.yml declares under feeds it writes the dbt source, a staging
    model, a mart with a contract, the semantic model and a dataset, with the
    descriptions and policy tags of the columns. The dataset has one metric, the
    number of rows: what else is worth counting or adding up is yours to say. A
    true or false column gets is_ in front, a day ends in _date and a moment in
    _timestamp, in UTC. The key becomes text.

    All of it is written, or nothing, and never over a file that is there. For a feed
    declared later, name it with --feed. A feed or column named after a word of SQL,
    such as order or user, is refused: rename it in the app.

    Example: mb apps feed purchasing --domain supply --dry-run --json
    """
    from metrics_book.app_backends.feed_models import feed_files, write_feed

    root = _root()
    files = feed_files(root, _named(root, name), names=feeds or [], domain=domain)
    changed, diff = write_feed(root, files, dry_run=dry_run)
    steps = [
        "Read the mart's descriptions, and add the columns, joins and metrics the "
        "business asks for",
        "Run mb check. It may ask an older metric to name a new one it is easily "
        "taken for",
        "The feeds job reads the app each hour, and the next build after it has the "
        "rows. Until then the tables are there and empty",
    ]
    emit(
        "apps feed",
        Result(
            changed=() if dry_run else changed,
            details={
                "app": name,
                "domain": domain,
                "files": list(changed),
                "dry_run": dry_run,
                "diff": diff,
                "next": steps,
            },
        ),
        json_output=json_output,
        text=diff
        if dry_run
        else "\n".join(
            [
                *(f"wrote {each}" for each in changed),
                "",
                "Next:",
                *(f"{number}. {step}" for number, step in enumerate(steps, 1)),
            ]
        ),
    )


@app.command()
@refusing(
    "apps verify",
    (
        *CODES,
        codes.APPS_FRAME_ANCESTORS,
        codes.APPS_MANIFEST_DIFFERS,
        codes.APPS_MANIFEST_INVALID,
        codes.APPS_NOT_ANSWERING,
        codes.APPS_ORIGIN_INVALID,
        codes.APPS_TOKEN_ACCEPTED,
        codes.REMOTE_NETWORK,
    ),
)
def verify(
    name: str,
    url: Annotated[
        str | None,
        typer.Option(
            help=(
                "Where the app runs, when that is not the origin in its file: a "
                "staging address, or http://NAME.localhost:PORT on this machine."
            )
        ),
    ] = None,
    stack: Annotated[
        str | None,
        typer.Option(
            help=(
                "The address of the Metrics Book the app opens in. With it, "
                "frame-ancestors must name that address and no other."
            )
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Check a running app against its file, changing nothing and holding no secret.

    It calls the app from this machine and checks:

    1. /.well-known/metrics-book.json names the contract, permissions, operations
    and feeds of apps/NAME.yml, no more and no fewer.
    2. The first screen names your Metrics Book in frame-ancestors, exactly, and
    with --stack nobody else.
    3. The address the manifest calls `protected` answers 401 without a token, to
    one signed with another key, to an unsigned one, to one for another app and to
    an expired one.
    4. Each part under `provides` answers a browser's preflight for your Metrics
    Book alone, with no credentials, and 401 to a POST with no token.
    5. Each view's path, with {key} written as verify, names your Metrics Book in
    frame-ancestors as the first screen does.
    6. Each feed's path answers 401 to a GET with no credential and with a wrong one.

    Its calls are GET, but for that preflight and that POST. The app has one
    minute for all of its answers.

    None of these tokens is signed by your Metrics Book, so a pass shows that the
    app checks the signature. That it also checks the audience and the time of a
    well signed token is proven by the app's own tests, on the vectors.json of
    @metrics-book/app.

    Example: mb apps verify purchasing --stack https://metrics.example.com --json
    """
    from metrics_book.app_backends.verify import checked_origin, verify_app

    declared = _named(_root(), name)
    origin = (
        checked_origin("origin", str(declared.document["origin"]))
        if url is None
        else checked_origin("--url", url)
    )
    checks = verify_app(
        declared, origin, None if stack is None else checked_origin("--stack", stack)
    )
    emit(
        "apps verify",
        Result(
            checks=tuple(checks),
            refusals=tuple(check.refusal() for check in checks if not check.passed),
            details={"app": name, "origin": origin, "stack": stack},
        ),
        json_output=json_output,
        text="\n".join(f"pass  {check.field}: {check.rule}" for check in checks),
    )


def _local_app(name: str) -> str:
    """--app for an app where it runs on this machine: its file names a deployed one."""
    return f"{name}=http://{name.replace('_', '-')}.localhost:5174"


def _send_checks(sends: list[dict[str, Any]]) -> tuple[Check, ...]:
    """One check for each send that is this app's to end."""
    return tuple(
        Check(
            codes.APPS_TRY_UNEXPECTED,
            each["id"],
            each["outcome"],
            "a queued send ends as done",
            each["outcome"] == "done",
            "Run it again while the stack's api runs."
            if each["outcome"] == "waiting"
            else "Read its reason and answer under sends, and Sent on the stack.",
        )
        for each in sends
        if each["outcome"] != "left_waiting"
    )


def _sends_result(where: dict[str, str], sends: list[dict[str, Any]]) -> Result:
    checks = _send_checks(sends)
    return Result(
        checks=checks,
        refusals=tuple(check.refusal() for check in checks if not check.passed),
        details={**where, "sends": sends},
    )


def _deliver_queued(
    root: Path, declared: AppFile, origin: str | None, *, watch: bool, json_output: bool
) -> NoReturn:
    from metrics_book.app_backends.local_delivery import (
        Delivery,
        elsewhere,
        lines,
        local_stack,
    )
    from metrics_book.app_backends.try_operation import (
        app_address,
        development_stack,
        local_key,
    )
    from metrics_book.commands.dev import executor, workspace_here
    from metrics_book.dev.process import terminate_interrupts

    # All of it before the stack is asked for anything.
    development_stack(root)
    address = app_address(declared, origin)
    signing_key = local_key(root, declared.name)
    delivery = Delivery(
        root,
        declared.name,
        address,
        signing_key,
        local_stack(workspace_here(), executor),
    )
    where = {
        "app": declared.name,
        "stack": delivery.stack.url,
        "origin": address.origin,
    }
    if watch:
        typer.echo(
            f"Delivering what is pressed for {declared.name} to {address.origin}. "
            "Stop it with Ctrl-C.",
            err=True,
        )
        try:
            with terminate_interrupts():
                for send in delivery.watch(lambda text: typer.echo(text, err=True)):
                    typer.echo(
                        json.dumps(_sends_result(where, [send]).document("apps try"))
                        if json_output
                        else lines([send])[0]
                    )
        except KeyboardInterrupt:
            raise typer.Exit(0) from None
        raise AssertionError("a watch ends only when it is stopped")
    made = delivery.once()
    sends = [
        *made.ended,
        *(
            {"id": each["id"], "action": each["action"], "outcome": "waiting"}
            for each in made.held
        ),
        *map(elsewhere, made.left),
    ]
    said = "\n".join(lines(sends)) or f"Nothing waits for {declared.name}."
    emit(
        "apps try",
        _sends_result(where, sends),
        json_output=json_output,
        text=said,
        # A failed send is told by the same lines, not by the checks' one rule.
        complaint=said,
    )


class Expect(StrEnum):
    done = "done"
    refused = "refused"


@app.command("try")
@refusing(
    "apps try",
    (
        *CODES,
        codes.APPS_NOT_ANSWERING,
        codes.APPS_TRY_NOT_LOCAL,
        codes.APPS_TRY_NO_KEY,
        codes.APPS_TRY_UNEXPECTED,
        codes.DEV_REFUSED,
        codes.DEV_REMOTE_TARGET,
        codes.DEV_STACK_STOPPED,
        codes.USAGE_CONFLICT,
    ),
    stream="watch",
)
def try_command(
    name: str,
    operation: Annotated[
        str | None,
        typer.Argument(help="The operation to send. Left out: list them."),
    ] = None,
    key: Annotated[
        str | None,
        typer.Option("--object", help="The key of the object it is about."),
    ] = None,
    fields: Annotated[
        list[str] | None,
        typer.Option("--field", help="A field as name=value. Repeat it."),
    ] = None,
    attributes: Annotated[
        list[str] | None,
        typer.Option(
            "--attribute",
            help="An assigned value of the invented person, as name=a,b. Repeat it.",
        ),
    ] = None,
    expect: Annotated[
        Expect,
        typer.Option(
            help="done: one signed send, which the app must answer 2xx. refused: the "
            "sends it must refuse, and a repeat it must answer as the first."
        ),
    ] = Expect.done,
    origin: Annotated[
        str | None,
        typer.Option(
            "--app",
            help="Where the app runs here, as mb dev up takes it: "
            "NAME=http://NAME.localhost:PORT, or the origin alone.",
        ),
    ] = None,
    queued: Annotated[
        bool,
        typer.Option(
            "--queued",
            help="Deliver what was pressed on this checkout's development stack and "
            "still waits for this app.",
        ),
    ] = False,
    watch: Annotated[
        bool,
        typer.Option(
            "--watch",
            help="With --queued: go on delivering each press until stopped.",
        ),
    ] = False,
    json_output: Annotated[
        bool,
        typer.Option(
            "--json",
            help="Print one JSON document to stdout and nothing else. With --watch, "
            "one a line, for each send.",
        ),
    ] = False,
) -> None:
    """Send an app's operation to the app running on this machine, as an action would.

    It decides nothing about who may do it: mb actions test does.

    The body and the signature are the sender's own. The person is invented, with
    the id mb-apps-try and only the attributes given. It sends to localhost,
    127.0.0.1, [::1] or a name under .localhost, which is never looked up, and
    signs with CONNECTION__<APP>__SIGNING_KEY from .env.local, for a development
    stack alone. Neither the key nor a signature is printed.

    With --expect refused it sends a wrong key, a time outside the five minutes
    and another operation in the body, each to be answered 4xx, then one good
    send twice with the same id, to be answered 2xx and the same both times.

    With --queued it delivers what was pressed on this checkout's running
    development stack, which has no sender that reaches this machine. The person,
    the object and the fields are the real ones. The database lets each send go as
    it does for the sender, so a pause, a lost role or ten minutes of waiting end it
    unsent. Each is delivered once: 2xx is done, 4xx is refused, and anything else
    reads as nobody can tell. A send to a connection is left waiting. --watch goes on
    until stopped, and with --json prints one result document a line, for each send,
    with ok false and its refusal where the send is not done.

    Example: mb apps try purchasing receive_order --object PO-1042 --json

    Example: mb apps try purchasing --queued --watch --app http://purchasing.localhost:5174
    """
    root = _root()
    declared = _named(root, name)
    if queued or watch:
        if (
            not queued
            or operation
            or key
            or fields
            or attributes
            or expect is not Expect.done
        ):
            raise refuse(
                codes.USAGE_CONFLICT,
                "--queued takes the operation, the object and the fields from what was "
                "pressed, and --watch goes with it alone",
                field="--queued",
                suggestion=f"mb apps try {name} --queued --watch "
                f"--app {_local_app(name)}",
                exit_code=2,
            )
        _deliver_queued(root, declared, origin, watch=watch, json_output=json_output)
    operations: dict[str, Any] = declared.document.get("operations", {})
    if operation is None:
        rows = [
            {
                "name": each,
                "object": entry["object"],
                "permission": entry.get("permission"),
                "path": entry["path"],
                "command": f"mb apps try {name} {each} --object <key>",
            }
            for each, entry in operations.items()
        ]
        emit(
            "apps try",
            Result(details={"app": name, "operations": rows}),
            json_output=json_output,
            text="\n".join(str(row["command"]) for row in rows)
            or f"{FOLDER}/{name}.yml declares no operations.",
        )
    if operation not in operations or "permission" not in operations[operation]:
        raise refuse(
            codes.APPS_NOT_FOUND,
            f"{FOLDER}/{name}.yml declares no operation {operation} with a permission",
            field="operation",
            value=operation,
            suggestion=f"Run mb apps try {name} to list them.",
        )
    if not key:
        raise refuse(
            codes.USAGE_CONFLICT,
            "name the object the operation is about",
            field="--object",
            suggestion=f"mb apps try {name} {operation} --object <key>",
            exit_code=2,
        )
    from metrics_book.app_backends.try_operation import try_operation

    made = try_operation(
        root,
        declared,
        operation,
        key=key,
        fields=fields or [],
        attributes=attributes or [],
        refused=expect is Expect.refused,
        origin=origin,
    )
    checks = tuple(
        Check(
            codes.APPS_TRY_UNEXPECTED,
            each["case"],
            each["status"],
            f"the app answers {each['expected']}",
            each["as_expected"],
            f"Read the answer of {each['case']} under cases.",
        )
        for each in made["cases"]
    )
    emit(
        "apps try",
        Result(
            checks=checks,
            refusals=tuple(check.refusal() for check in checks if not check.passed),
            details={"app": name, "operation": operation, **made},
        ),
        json_output=json_output,
        text="\n".join(
            f"{'pass' if each['as_expected'] else 'FAIL'}  {each['case']}: "
            f"{each['status']} {each['answer']}"
            for each in made["cases"]
        ),
    )


@app.command("preview")
@refusing(
    "apps preview",
    (
        *CODES,
        codes.APPS_NOT_ANSWERING,
        codes.APPS_PREVIEW_NOT_INSTALLED,
        codes.APPS_PREVIEW_NO_ADDRESS,
        codes.APPS_PREVIEW_NOT_LOCAL,
        codes.APPS_PREVIEW_NO_HOLDER,
        codes.APPS_PREVIEW_NO_FRAME,
        codes.APPS_PREVIEW_FONT_MISSING,
        codes.DEV_REFUSED,
        codes.DEV_REMOTE_TARGET,
        codes.DEV_STACK_STOPPED,
        codes.KIT_RENDER_CONTRAST,
        codes.KIT_RENDER_OVERFLOW,
        codes.KIT_RENDER_ERROR,
        codes.USAGE_CONFLICT,
    ),
)
def preview_command(
    name: str,
    role: Annotated[
        str | None,
        typer.Option(
            "--role",
            help="Look as a dev person who holds this role. Left out: the dev admin.",
        ),
    ] = None,
    path: Annotated[
        str | None,
        typer.Option(
            "--path",
            help="Another of the app's addresses, such as /orders/PO-1042.",
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Take pictures of an app in the shell, at four sizes, light and dark.

    It opens /apps/<app> on this checkout's running development stack at 1920x1080,
    1280x800, 768x1024 and 375x812, in each mode the project offers, once the app
    has said hello and settled. The app is the one the stack was started with:
    mb dev up --app NAME=http://NAME.localhost:PORT. The pictures land in
    .metrics_book/state/app-preview/<app>/, and the earlier ones are removed.

    The browser is one on this machine, and reaches the stack and the app alone.
    Whatever else a page asks for is refused and listed under blocked. It signs in
    with the dev sign-in and changes no access.

    findings says what mb page preview says of a page: content wider than the
    screen or the app's frame, and contrast. Also an app that does not answer, a
    font family its page could load from no source, and a class starting mb- that
    /brand/app.css does not promise, which is a warning. typed_colours lists
    colours the app's CSS holds by hand, with the nearest token: a hint, which
    refuses nothing.
    The app's and the frame's errors exit 1; the shell's own are information.

    It needs Playwright and its Chromium; without them it refuses with the command
    that installs both, about 200 MB.

    Example: mb apps preview purchasing --json

    Example: mb apps preview purchasing --role viewer --path /orders/PO-1042
    """
    from metrics_book.app_backends.preview import preview, refusals, text
    from metrics_book.commands.dev import executor, workspace_here

    root = _root()
    declared = _named(root, name)
    made = preview(root, declared, workspace_here(), executor, role=role, path=path)
    said = text(made)
    emit(
        "apps preview",
        Result(
            changed=tuple(str(each["file"]) for each in made.pictures),
            refusals=refusals(made.findings),
            details={"app": name, "role": role, **made.details()},
        ),
        json_output=json_output,
        text=said,
        # A preview that found something still says where its pictures are.
        complaint=said,
    )
