from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from metrics_book.upgrade import format_2


@dataclass(frozen=True)
class Migration:
    """Moves a project from format from_format to the next. apply returns what it
    did and left for the agent, which mb upgrade shows in --json and in text."""

    from_format: int
    apply: Callable[[Path], Mapping[str, object] | None]


MIGRATIONS: tuple[Migration, ...] = (Migration(1, format_2.migrate),)
