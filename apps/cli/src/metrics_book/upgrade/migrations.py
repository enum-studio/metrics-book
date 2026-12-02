from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Migration:
    from_format: int
    apply: Callable[[Path], None]


MIGRATIONS: tuple[Migration, ...] = ()
