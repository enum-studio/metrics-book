"""The local stack: mb build and mb dev, for a project or for the core itself."""

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal

CHAIN_RUNNING = Refusal(
    codes.DEV_CHAIN_RUNNING,
    "pipeline",
    "chain",
    "Only one chain request may be pending until its run finishes.",
    "Read `mb dev logs jobs`; wait for the pending chain to finish and retry.",
)


class DevError(Exception):
    """Something a person can fix, said in one sentence."""

    def __init__(
        self,
        message: str,
        *,
        field: str = "stack",
        value: int | None = None,
        suggestion: str | None = None,
        output: str = "",
    ) -> None:
        self.field, self.suggestion, self.output = field, suggestion, output
        self.changed: tuple[str, ...] = ()
        self.value = value
        super().__init__(message)
