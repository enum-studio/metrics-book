from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.assistants import can_text, can_use, show_tools, tools_text
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(
    help="Read what people's assistants get of the project's tools, as an "
    "administrator. Read only: a person alone switches an assistant on, in their "
    "own browser."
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
