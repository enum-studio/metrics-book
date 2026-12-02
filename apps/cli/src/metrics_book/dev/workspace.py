"""Where mb build and mb dev run: a project, and the core checkout they build from."""

from collections.abc import Callable
from dataclasses import dataclass
from os.path import lexists
from pathlib import Path

import metrics_book
from metrics_book.dev import DevError
from metrics_book.output.refusal import RefusalError
from metrics_book.project import STACK_FILE, Project, ProjectError, load_project
from metrics_book.project.inputs import require_project_files
from metrics_book.project.warehouse_drops import DropsError

# The project that develops the core runs, inside the core's own checkout.
EXAMPLE_PROJECT = Path("examples/ecommerce")
# The Dockerfiles and the dev overlay as an installed mb has them, since it has
# no checkout of the core to read stack/project and stack/dev from.
SHIPPED = Path(__file__).parent / "shipped"
# Empty where this file is not five levels deep, as in a shallow source mount:
# importing it must still work, and such a tree has no root to trust.
SOURCE_ROOTS = Path(__file__).resolve().parents[5:6]


@dataclass(frozen=True)
class Workspace:
    project: Project
    core_root: Path | None
    """A checkout of the core to build the core's images from, if there is one."""

    @property
    def stack_files(self) -> Path:
        """The folder holding project/*.Dockerfile and dev/compose.dev.yml."""
        return SHIPPED if self.core_root is None else self.core_root / "stack"


def is_core_checkout(path: Path) -> bool:
    return (path / "stack" / "compose.yml").is_file() and (path / "apps").is_dir()


def is_trusted_core(root: Path) -> bool:
    # A project symlink into an installed package does not make it core source.
    expected = root.resolve() / "apps/cli/src/metrics_book"
    return (
        Path(metrics_book.__file__).resolve().parent == expected.resolve() == expected
    )


def locate(start: Path, core: Path | None = None) -> Workspace:
    """The project at or above start, and the core checkout it is built with.

    The core checkout is core when it is given, and otherwise the checkout
    start is inside, if any. Inside a core checkout and outside every project,
    the project is the core's example.
    """
    start = start.resolve()
    trusted_roots = set(SOURCE_ROOTS)
    if core is not None:
        trusted_roots.add(core.resolve())
    enclosing = _nearest(
        start, lambda path: path in trusted_roots and is_core_checkout(path)
    )
    core_root = enclosing
    if core is not None:
        core_root = core.resolve()
        if not is_core_checkout(core_root):
            raise DevError(
                f"{core} is not a checkout of the Metrics Book core: it needs "
                "stack/compose.yml and an apps folder"
            )
    project_root = _nearest(start, lambda folder: lexists(folder / STACK_FILE))
    if project_root is None and enclosing is not None:
        project_root = enclosing / EXAMPLE_PROJECT
    if project_root is None:
        raise DevError(
            f"no {STACK_FILE} in {start} or any folder above it, and it is not "
            "inside the Metrics Book core; make a project with mb init"
        )
    try:
        require_project_files(project_root)
        return Workspace(load_project(project_root), core_root)
    except DropsError as error:
        raise RefusalError([error.refusal]) from error
    except ProjectError as error:
        raise DevError(str(error)) from error


def _nearest(start: Path, matches: Callable[[Path], bool]) -> Path | None:
    return next((folder for folder in (start, *start.parents) if matches(folder)), None)
