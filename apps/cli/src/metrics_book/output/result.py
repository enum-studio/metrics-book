"""How a command answers: one result, one JSON document.

A command that changes or checks something builds a Result and calls `emit`.
With --json the document is the only thing on stdout; logs go to stderr. The
exit code is 0 for success, 1 for a refusal or a failed check, and 2 for misuse
(a RefusalError with exit_code=2). A refusal is metrics_book.output.refusal.Refusal.
"""

import errno
import functools
import json
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, field
from typing import NoReturn

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError

EXIT_CODES = "Exit codes: 0 done, 1 refused or a check failed, 2 used wrongly."
# The refusal codes each command can return, by the command's name (`brand apply`).
REFUSAL_CODES: dict[str, tuple[str, ...]] = {}


@dataclass(frozen=True)
class Check:
    """One check and the number it measured, whether it passed or not."""

    code: str
    field: str
    value: str | float | None
    rule: str
    passed: bool
    suggestion: str | None = None

    def refusal(self) -> Refusal:
        return Refusal(self.code, self.field, self.value, self.rule, self.suggestion)


@dataclass(frozen=True)
class Result:
    changed: tuple[str, ...] = ()
    checks: tuple[Check, ...] = ()
    refusals: tuple[Refusal, ...] = ()
    # Anything else worth returning: a diff, a derived value.
    details: dict[str, object] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return not self.refusals

    def document(self, command: str) -> dict[str, object]:
        return {
            "command": command,
            "ok": self.ok,
            "changed": list(self.changed),
            "checks": [asdict(check) for check in self.checks],
            "refusals": [asdict(refusal) for refusal in self.refusals],
            **self.details,
        }


def sentence(refusal: Refusal) -> str:
    fix = f"; {refusal.suggestion}" if refusal.suggestion else ""
    if not refusal.field and refusal.value is None:
        return f"{refusal.rule}{fix}"
    return (
        f"{refusal.field}: {refusal.value} breaks {refusal.rule} ({refusal.code}){fix}"
    )


def warning(refusal: Refusal) -> dict[str, object]:
    """A refusal as a finding that is reported and never fails a check."""
    where = {"file": refusal.field, "line": 0, "what": sentence(refusal)}
    return where | asdict(refusal) | {"severity": "warning"}


def emit(
    command: str,
    result: Result,
    *,
    json_output: bool,
    text: str = "",
    refused_exit: int = 1,
    complaint: str | None = None,
    one_line: bool = False,
) -> NoReturn:
    """Prints the result, then exits 0, or refused_exit when it holds a refusal.

    Without --json a refusal is a sentence on stderr: complaint ("" for none), or
    one per refusal. `one_line` writes the document on one line, for a stream."""
    if json_output:
        indent = None if one_line else 2
        typer.echo(json.dumps(result.document(command), indent=indent))
    else:
        if text and result.ok:
            typer.echo(text)
        if not result.ok:
            lines = map(sentence, result.refusals) if complaint is None else [complaint]
            for line in filter(None, lines):
                typer.echo(line, err=True)
    raise typer.Exit(code=0 if result.ok else refused_exit)


def filesystem(error: OSError, changed: tuple[str, ...] = ()) -> RefusalError:
    """A read or write the system refused, as a refusal and not a traceback."""
    message = f"{error.filename or 'a file'}: {error.strerror or error}"
    return RefusalError(
        [
            Refusal(
                codes.FILESYSTEM,
                str(error.filename or "project"),
                error.strerror or str(error),
                "the operating system allows the read or write",
                "free disk space, then retry"
                if error.errno == errno.ENOSPC
                else "check that the path exists and that you may write to it",
            )
        ],
        message,
        changed=changed,
    )


def refusing[**Parameters](
    name: str, refusal_codes: Sequence[str] = (), *, stream: str | None = None
) -> Callable[[Callable[Parameters, None]], Callable[Parameters, None]]:
    """Answers a RefusalError raised in a command as every refusal is answered: a
    result with its code, field and fix, and the exit code the error carries.
    `refusal_codes` are the codes the command can return, for `mb --help --json`.
    `stream` names the option under which the command prints a document a line."""

    def decorate(command: Callable[Parameters, None]) -> Callable[Parameters, None]:
        @functools.wraps(command)
        def wrapper(*arguments: Parameters.args, **options: Parameters.kwargs) -> None:
            try:
                command(*arguments, **options)
            except OSError as error:
                answer(filesystem(error), options)
            except RefusalError as error:
                answer(error, options)

        def answer(error: RefusalError, options: dict[str, object]) -> NoReturn:
            fix = error.refusals[0].suggestion
            emit(
                name,
                Result(
                    changed=error.changed,
                    refusals=tuple(error.refusals),
                    details={
                        **{
                            key: value
                            for key, value in error.details.items()
                            if key
                            not in {"command", "ok", "changed", "checks", "refusals"}
                        },
                        **({"error": error.message} if error.message else {}),
                    },
                ),
                json_output=bool(options.get("json_output")),
                refused_exit=error.exit_code,
                complaint=f"{error.message}; {fix}"
                if error.message and fix
                else error.message,
                one_line=bool(stream and options.get(stream)),
            )

        wrapper.__doc__ = f"{command.__doc__}\n\n{EXIT_CODES}"
        REFUSAL_CODES[name] = tuple(refusal_codes)
        return wrapper

    return decorate
