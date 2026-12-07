<<<<<<< HEAD
"""The design kit's file checks (docs/specs/2026-12-07-design-kit.md, K6 layer 1):
css reads the declarations of a report or a custom block, checks finds the literals
and the misused roles in them, and files names what a project holds of both.
"""

from pathlib import Path

from metrics_book.palettes.reports import project_of, reports_of
from metrics_book.project import STACK_FILE

BLOCKS_FOLDER = "blocks"
BLOCK_SUFFIX = ".js"


def block_project(path: Path) -> Path | None:
    """The project (or template) a custom block's script belongs to."""
    root = path.parent.parent
    in_blocks = path.parent.name == BLOCKS_FOLDER and path.suffix == BLOCK_SUFFIX
    if in_blocks and ((root / STACK_FILE).is_file() or (root / "semantic").is_dir()):
        return root
    return None


def is_kit_input(path: Path) -> bool:
    """A report or a custom block: the files the kit's checks read."""
    report = project_of(path) is not None and path.suffix == ".html"
    return report or block_project(path) is not None


def files_of(root: Path) -> list[Path]:
    """Every report and custom block of the project at root."""
    return [*reports_of(root), *sorted((root / BLOCKS_FOLDER).glob(f"*{BLOCK_SUFFIX}"))]
=======
"""The design kit's components (docs/specs/2026-12-07-design-kit.md, K3): the kit
block mb fmt writes into reports, and the manifest `mb help components` and
`mb kit components` read."""
>>>>>>> 96ca85e (Add the design kit's components and write them into reports)
