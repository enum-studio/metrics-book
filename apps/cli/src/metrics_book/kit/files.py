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


PAGES_FOLDER = "pages"


def is_page(path: Path) -> bool:
    """A page file of a project or template: pages/**/*.yml beside a stack.yml or a
    semantic folder."""
    if path.suffix != ".yml":
        return False
    for folder in path.parents:
        if folder.name == PAGES_FOLDER:
            root = folder.parent
            return (root / STACK_FILE).is_file() or (root / "semantic").is_dir()
    return False


def is_kit_input(path: Path) -> bool:
    """A report, a custom block or a page: the files the kit's checks read."""
    report = project_of(path) is not None and path.suffix == ".html"
    return report or block_project(path) is not None or is_page(path)


def files_of(root: Path) -> list[Path]:
    """Every report, custom block and page of the project at root."""
    return [
        *reports_of(root),
        *sorted((root / BLOCKS_FOLDER).glob(f"*{BLOCK_SUFFIX}")),
        *sorted((root / PAGES_FOLDER).rglob("*.yml")),
    ]
