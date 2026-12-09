from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from metrics_book.upgrade import format_2


@dataclass(frozen=True)
class Migration:
    """Moves a project from format from_format to the next. apply returns what it
    did and left for the agent, which mb upgrade shows in --json, and describe
    turns that report into the lines it shows in text."""

    from_format: int
    apply: Callable[[Path], Mapping[str, object] | None]
    describe: Callable[[Mapping[str, object]], list[str]] = lambda _: []


MIGRATIONS: tuple[Migration, ...] = (Migration(1, format_2.migrate, format_2.describe),)
