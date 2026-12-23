import json
from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.conventions import apply as changes
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="Show, apply or reset project naming and SQL conventions.",
    no_args_is_help=True,
)
CODES = (
    codes.CONVENTIONS_INVALID,
    codes.CONVENTIONS_UNKNOWN,
    codes.CONVENTIONS_FIXED,
    codes.CONVENTIONS_CONFLICT,
    codes.CONVENTIONS_EXCEPTION_INVALID,
    codes.CONVENTIONS_REQUIRED_SECTION_OFF,
    codes.CHECK_RUN,
    codes.CHECK_REQUIRED,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
    codes.TRANSACTION_BUSY,
    codes.TRANSACTION_ROLLBACK_FAILED,
    codes.FILESYSTEM,
)


def _root() -> Path:
    try:
        return load_project().root
    except ProjectError as error:
        raise project_unusable(error) from error


def _emit(command: str, result: Result, json_output: bool) -> NoReturn:
    text = str(result.details["diff"]) or "Nothing to change."
    emit(f"conventions {command}", result, json_output=json_output, text=text)


@app.command()
@refusing("conventions show", CODES)
def show(json_output: JsonOption = False) -> None:
    """List rules, their sources, allowed values, off states and exception counts,
    and the documentation sections of all six types.

    Without conventions.yml, show the core defaults. Fixed rules include reasons.
    Each section says whether it is the core's or the project's, where it applies,
    whether it is asked for and whether it is required.

    Example: mb conventions show --json
    """
    result = changes.show(_root())
    emit(
        "conventions show",
        result,
        json_output=json_output,
        text=json.dumps(result.details, indent=2),
    )


@app.command()
@refusing("conventions apply", CODES)
def apply(
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
    baseline: Annotated[
        bool,
        typer.Option(help="Record exceptions for current failures of changed rules."),
    ] = False,
    reason: Annotated[
        str | None, typer.Option(help="Plain-text reason required with --baseline.")
    ] = None,
) -> None:
    """Validate conventions.yml, generate agent guidance and check changed rules.

    The guidance holds what documentation.block in conventions.yml asks of a data
    block, when the project sets it.

    Compare with HEAD, or defaults for a new file. Return changed_rules,
    now_failing per rule and reformat_needed. Respect checks.off and list disabled
    checks under skipped. Naming failures succeed here; mb check is the gate.
    Missing conventions.yml or a check that cannot run refuses without writing.
    Renames nothing. With --dry-run, return the diff and write nothing.

    With --baseline --reason TEXT, record exceptions for current failures of changed
    rules. sql.line_length still needs mb fmt. Scan all rule tools with existing
    exceptions ignored before writing. Rewriting YAML drops comments and layout.

    Example: mb conventions apply --dry-run --json
    """
    _emit(
        "apply",
        changes.apply(_root(), dry_run=dry_run, baseline=baseline, reason=reason),
        json_output,
    )


@app.command()
@refusing("conventions reset", CODES)
def reset(
    rule: Annotated[
        str | None,
        typer.Argument(help="Rule id to reset; omit for every setting and exception."),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove a rule's setting, off entry and exceptions, then regenerate guidance.

    With no rule, reset all settings and exceptions. Keep extra standards.
    Delete both files when nothing remains. An unchanged reset succeeds.
    Rewriting YAML drops comments and layout.
    With --dry-run, return the diff and write nothing.

    Example: mb conventions reset models.prefixes --dry-run --json
    """
    _emit("reset", changes.reset(_root(), rule, dry_run=dry_run), json_output)
