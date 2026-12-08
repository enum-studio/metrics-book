"""A step refused for a reason an agent can act on, as `mb` refuses.

run_step records the code as the step's `detail.error`. A load child prints
the whole refusal as one JSON line on stderr and exits 1, so the step's log
tail carries the field, the measured value, the rule and the suggestion.
"""

import json
from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Refused:
    code: str
    field: str
    value: str | int | None
    rule: str
    suggestion: str


class StepRefusal(Exception):  # noqa: N818 - matches WarehouseRefusal
    def __init__(
        self,
        code: str,
        *,
        field: str,
        value: str | int | None,
        rule: str,
        suggestion: str,
    ) -> None:
        self.refused = Refused(code, field, value, rule, suggestion)
        self.code = code
        super().__init__(f"{code}: {field}: {value}: {rule}. {suggestion}")

    def json(self) -> str:
        return json.dumps(asdict(self.refused))


def refusal_in(error: BaseException) -> StepRefusal | None:
    """The refusal behind an error: dlt wraps what a map raises during extract
    in its own step error, so the refusal is found down the cause chain."""
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        if isinstance(current, StepRefusal):
            return current
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return None
