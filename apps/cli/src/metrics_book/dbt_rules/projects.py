"""Which dbt project a path belongs to."""

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

import yaml

from metrics_book.checks.planning import remembered
from metrics_book.dbt_paths import check_dbt_paths
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, as_refusal

DBT_PROJECT_FILE = "dbt_project.yml"
PRUNED = {".git", ".venv", "node_modules", ".metrics_book", "transform/dbt_packages"}


def _belongs_to_dbt(folder: Path) -> bool:
    """Whether folder is in a project's transform or among dbt's installed packages,
    where a .git is a package's own and starts no checkout."""
    return "dbt_packages" in folder.parts or any(
        each.name == "transform" and os.path.lexists(each.parent / "stack.yml")
        for each in (folder, *folder.parents)
    )


@remembered
def outermost_with(marker: str, path: Path) -> Path | None:
    """The outermost folder at or above path that holds marker, in path's checkout.

    A worktree can sit inside another checkout of its project, as coding agents'
    do, so the walk up ends at the first checkout that holds marker. Only a checkout
    the command runs in counts: a submodule below it must not hide the project.
    """
    found = None
    for folder in (path, *path.parents):
        if os.path.lexists(folder / marker):
            found = folder
        if (
            found
            and os.path.lexists(folder / ".git")
            and Path.cwd().is_relative_to(folder)
            and not _belongs_to_dbt(folder)
        ):
            break
    return found


def conventions_root(project: Path) -> Path:
    """The stack owning a dbt project, or its standalone conventions root."""
    return outermost_with("stack.yml", project) or (
        project.parent if project.name == "transform" else project
    )


def dbt_project_of(path: Path) -> Path | None:
    """A project's transform, or the outermost standalone dbt project.

    Outermost, because a hub or local package in the project holds a dbt_project.yml
    of its own, and the project is what dbt parses and builds.
    """
    path = Path(os.path.abspath(path))
    if home := outermost_with("stack.yml", path):
        transform = home / "transform"
        return transform if path.is_relative_to(transform) else None
    return outermost_with(DBT_PROJECT_FILE, path)


def _print(file: str, refusal: Refusal) -> None:
    print(json.dumps(dict(file=file, line=0, what=refusal.rule, **asdict(refusal))))


def main() -> int:
    own = Path("transform") / DBT_PROJECT_FILE
    failed_paths = False
    try:
        check_dbt_paths(Path("."))
    except (RefusalError, ProjectError) as error:
        failed_paths = True
        for refusal in as_refusal(error, own.as_posix()).refusals:
            _print(refusal.field.split(":", 1)[0], refusal)
    failed = failed_paths
    for directory, folders, files in os.walk("."):
        folders[:] = [
            n for n in folders if (Path(directory) / n).as_posix() not in PRUNED
        ]
        path = Path(directory) / DBT_PROJECT_FILE
        invalid = False
        # Only paths that stay inside can be compared; the others are refused above.
        if path == own and path.is_file() and not failed_paths:
            config = yaml.safe_load(path.read_text())
            transform = path.parent.resolve()
            locations = {
                k: [(transform / p).resolve() for p in v]
                for k, v in config.items()
                if k.endswith("-paths") and isinstance(v, list)
            }
            models = locations.get("model-paths", [transform / "models"])
            macros = locations.get("macro-paths", [transform / "macros"])
            invalid = any(
                m.is_relative_to(n) or n.is_relative_to(m)
                for m in models
                for n in macros
            )
        if DBT_PROJECT_FILE in files and (path != own or invalid):
            failed = True
            _print(
                str(path),
                Refusal(
                    codes.PROJECT_UNUSABLE,
                    "dbt_project.yml",
                    str(path),
                    "dbt in transform; macros and models do not overlap",
                    "remove extra projects; separate macro/model paths",
                ),
            )
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
