"""Where a skill goes: the area it is for, in the core and in a project.

Claude Code loads a folder's `.claude/skills/` when it first reads or edits a
file there, so each skill sits in the folder of the code it is for.
"""

from pathlib import Path
from typing import Literal, get_args

Area = Literal[
    "root", "pipelines", "transform", "semantic", "access", "api", "monitoring"
]
RepoKind = Literal["core", "project"]

AREAS: tuple[Area, ...] = get_args(Area)

_IN_THE_CORE: dict[Area, Path] = {
    "root": Path("."),
    "pipelines": Path("templates/ecommerce/sample_data"),
    "transform": Path("templates/ecommerce/transform"),
    "semantic": Path("templates/ecommerce/semantic"),
    "access": Path("templates/ecommerce/access"),
    "api": Path("apps/api"),
    "monitoring": Path("stack/monitoring"),
}

# A project has no api code and runs no monitoring of its own, so those two
# areas have no home there.
_IN_A_PROJECT: dict[Area, Path | None] = {
    "root": Path("."),
    "pipelines": Path("pipelines"),
    "transform": Path("transform"),
    "semantic": Path("semantic"),
    "access": Path("access"),
    "api": None,
    "monitoring": None,
}


def area_path(area: Area, repo_kind: RepoKind) -> Path | None:
    """The folder of area, relative to the repository root; None if it has none."""
    return _IN_THE_CORE[area] if repo_kind == "core" else _IN_A_PROJECT[area]


def repo_kind_of(root: Path) -> RepoKind:
    """A project has a stack.yml at its root; the core keeps its stack in stack/."""
    return "project" if (root / "stack.yml").is_file() else "core"
