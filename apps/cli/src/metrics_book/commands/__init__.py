"""What every command shares.

A module in this package defines either `app: typer.Typer` (a command group)
or `command: Callable[..., None]` (a single command); `metrics_book.cli`
registers it under the module's name.
"""

import json
from collections.abc import Mapping
from typing import Annotated, NoReturn

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

JsonOption = Annotated[
    bool,
    typer.Option("--json", help="Print one JSON document to stdout and nothing else."),
]


DryRunOption = Annotated[
    bool,
    typer.Option(
        "--dry-run", help="Check and show the change as a diff; write nothing."
    ),
]


def print_json(document: Mapping[str, object]) -> None:
    typer.echo(json.dumps(document, indent=2))


def fail(message: str) -> NoReturn:
    """Reports a mistake in how the command was used, and exits with 2."""
    typer.echo(message, err=True)
    raise typer.Exit(code=2)


def project_unusable(
    error: Exception,
    *,
    field: str = "project",
    suggestion: str = "fix the named project file, or run mb init in a new directory",
) -> RefusalError:
    """No project here, or its stack.yml does not read: the command was used wrongly."""
    if isinstance(error, RefusalError):
        return error
    return refuse(
        codes.PROJECT_UNUSABLE,
        str(error),
        field=field,
        value=str(error),
        suggestion=suggestion,
        exit_code=2,
    )
