from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.assistants import can_text, can_use, show_tools, tools_text
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(
    help="Read what people's assistants get of the project's tools, as an "
    "administrator, and try them on a development stack. A person alone switches an "
    "assistant of theirs on, in their own browser."
)
ASSISTANT_CODES = (*codes.REMOTE_CODES, *codes.ACCESS_CODES)


@app.command("show")
@refusing("assistants show", ASSISTANT_CODES)
def show(
    role: Annotated[
        str | None, typer.Option("--role", help="One role. Default: every role.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List every tool the assistants of a role get, with its level.

    A tool that is held back says by which of the answers: person, file or ceiling
    (access/policies/assistant.yaml). One at the level ask never changes anything
    itself: the person approves each change in their own browser.
    It is said of somebody who holds the role alone, with no value of their own and
    every app switched on. A help and never the decision: each call asks again.

    Example: mb assistants show --role buyer --json
    """
    result = show_tools(role, url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit("assistants show", result, json_output=json_output, text=tools_text(data))


@app.command("can")
@refusing("assistants can", (*ASSISTANT_CODES, codes.ASSISTANTS_TOOL_UNKNOWN))
def can(
    tool: Annotated[
        str,
        typer.Argument(
            help="The tool's name: an action's own, or <app>_<name> for an app's."
        ),
    ],
    person: Annotated[str, typer.Option("--as", help="The person's address or ID.")],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Say whether one person's assistants get a tool, and what says no where not.

    First for any assistant of theirs, then for each one they connected, with what
    they chose for it. A help and never the decision: each call asks again.

    Example: mb assistants can approve_order --as buyer@example.com --json
    """
    result = can_use(tool, person, url=url)
    data = result.details["data"]
    assert isinstance(data, dict)
    emit("assistants can", result, json_output=json_output, text=can_text(data))


@app.command("try")
@refusing(
    "assistants try",
    (
        codes.PROJECT_UNUSABLE,
        codes.DEV_REFUSED,
        codes.DEV_STACK_STOPPED,
        codes.APPS_PREVIEW_NO_HOLDER,
        codes.ASSISTANTS_TOOL_UNKNOWN,
        codes.ASSISTANTS_TRY_FAILED,
    ),
)
def try_(
    app_name: Annotated[
        str,
        typer.Argument(
            metavar="APP",
            help="The app, the service, or @records for actions on our own records.",
        ),
    ],
    role: Annotated[
        str | None,
        typer.Option(
            "--role",
            help="Try it as a dev person who holds this role. Default: the dev "
            "administrator.",
        ),
    ] = None,
    entity_key: Annotated[
        str | None,
        typer.Option(help="The row's key, for each tool that starts from a row."),
    ] = None,
    changes: Annotated[
        bool,
        typer.Option(
            "--changes",
            help="Call the tools at the level ask too. On a development stack that "
            "changes something at once.",
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """List an app's tools as an assistant sees them, and call each with sample values.

    Only on this checkout's running development stack (mb dev up). It connects an
    assistant of a dev person as any client connects, switches the app on for it,
    lists and calls the tools through the connector, and ends the connection. It
    changes no role and no assignment.

    An action is called with the values of its first test in tests/actions/NAME.yml.
    Without a test, and for a read, only what the tool needs is given, made up:
    `sample` says which. A tool that starts from a row without a key in its test
    needs --entity-key.

    A tool at the level ask is listed and not called, since a development stack
    changes things at once and may be wired to a real service. --changes calls it.

    `outcome` is `answered`, `waiting`, `refused`, `not_called` or `not_listed`, each
    of the last two with `why`. A refused call exits 1 (assistants.try_failed), and
    so does a person who gets none of the tools.

    Example: mb assistants try purchasing --role buyer --json
    """
    from metrics_book.app_backends.try_assistant import refusals, text, try_app
    from metrics_book.commands import project_unusable
    from metrics_book.commands.dev import executor, workspace_here
    from metrics_book.project import ProjectError, find_root

    try:
        root = find_root()
    except ProjectError as error:
        raise project_unusable(error) from error
    email, tried = try_app(
        root,
        app_name,
        workspace_here(),
        executor,
        role=role,
        key=entity_key,
        changes=changes,
    )
    said = text(tried, email)
    emit(
        "assistants try",
        Result(
            refusals=refusals(tried),
            details={
                "app": app_name,
                "person": email,
                "tools": [each.document() for each in tried],
            },
        ),
        json_output=json_output,
        text=said,
        complaint=said,
    )
