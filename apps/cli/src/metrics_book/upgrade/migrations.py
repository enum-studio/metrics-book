from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

from metrics_book.upgrade import (
    format_2,
    format_3,
    format_4,
    format_5,
    format_6,
    format_7,
    format_8,
)


@dataclass(frozen=True)
class Migration:
    """Moves a project from format from_format to the next. apply returns what it
    did and left for the agent, which mb upgrade shows in --json, and describe
    turns that report into the lines it shows in text."""

    from_format: int
    apply: Callable[[Path], Mapping[str, object] | None]
    describe: Callable[[Mapping[str, object]], list[str]] = lambda _: []


# Each from_format is written as a keyword: release.py check-tag reads this file
# for "from_format=N" to prove a format change ships with its migration.
MIGRATIONS: tuple[Migration, ...] = (
    Migration(from_format=1, apply=format_2.migrate, describe=format_2.describe),
    Migration(from_format=2, apply=format_3.migrate, describe=format_3.describe),
    Migration(from_format=3, apply=format_4.migrate, describe=format_4.describe),
    Migration(from_format=4, apply=format_5.migrate, describe=format_5.describe),
    Migration(from_format=5, apply=format_6.migrate, describe=format_6.describe),
    Migration(from_format=6, apply=format_7.migrate, describe=format_7.describe),
    Migration(from_format=7, apply=format_8.migrate, describe=format_8.describe),
)
