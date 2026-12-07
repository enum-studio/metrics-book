"""What a project holds for the kit's checks to read: its reports and its custom
blocks (design kit, K6)."""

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
