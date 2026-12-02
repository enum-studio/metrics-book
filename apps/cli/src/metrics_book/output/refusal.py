from collections.abc import Mapping, Sequence
from dataclasses import dataclass


@dataclass(frozen=True)
class Refusal:
    """Why a command or check refused, in a form an agent can act on."""

    code: str
    field: str
    value: str | float | None
    rule: str
    suggestion: str | None


class RefusalError(Exception):
    """A refusal raised where it is found. `refusing` (output.result) answers it,
    with exit code 1, or 2 when the command was used wrongly."""

    def __init__(
        self,
        refusals: Sequence[Refusal],
        message: str | None = None,
        exit_code: int = 1,
        *,
        details: Mapping[str, object] | None = None,
        changed: tuple[str, ...] = (),
    ) -> None:
        super().__init__(
            message or "; ".join(f"{each.field}: {each.code}" for each in refusals)
        )
        self.message = message
        self.refusals = list(refusals)
        self.exit_code = exit_code
        self.details = dict(details or {})
        self.changed = changed  # what was written before the refusal


def refuse(
    code: str,
    rule: str,
    *,
    field: str = "",
    value: str | float | None = None,
    suggestion: str | None = None,
    exit_code: int = 1,
) -> RefusalError:
    """One refusal from a message that already says what is wrong."""
    return RefusalError(
        [Refusal(code, field, value, rule, suggestion)], rule, exit_code
    )
