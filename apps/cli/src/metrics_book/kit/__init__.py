"""The design kit (docs/specs/2026-12-07-design-kit.md): the file checks of K6
layer 1 (css reads the declarations of a report or a custom block, checks finds
the literals and the misused roles in them, and files names what a project holds
of both), and the components of K3 (block, the kit block mb fmt writes into
reports; components, the manifest `mb help components` and `mb kit components`
read).
"""

from pathlib import Path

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
    # palettes.reports imports kit.block, so this package reads it late.
    from metrics_book.palettes.reports import project_of  # noqa: PLC0415

    report = project_of(path) is not None and path.suffix == ".html"
    return report or block_project(path) is not None


def files_of(root: Path) -> list[Path]:
    """Every report and custom block of the project at root."""
    from metrics_book.palettes.reports import reports_of  # noqa: PLC0415

    return [*reports_of(root), *sorted((root / BLOCKS_FOLDER).glob(f"*{BLOCK_SUFFIX}"))]
