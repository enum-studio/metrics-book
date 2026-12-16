"""Which dbt project a path belongs to."""

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

import yaml

from metrics_book.dbt_paths import check_dbt_paths
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, as_refusal

DBT_PROJECT_FILE = "dbt_project.yml"
PRUNED = {".git", ".venv", "node_modules", ".metrics_book", "transform/dbt_packages"}


def conventions_root(project: Path) -> Path:
    """The stack owning a dbt project, or its standalone conventions root."""
    return next(
        (
            p
            for p in reversed((project, *project.parents))
            if (p / "stack.yml").is_file()
        ),
        project.parent if project.name == "transform" else project,
    )


def dbt_project_of(path: Path) -> Path | None:
    """A project's transform, or the outermost standalone dbt project.

    Outermost, because a hub or local package in the project holds a dbt_project.yml
    of its own, and the project is what dbt parses and builds.
    """
    path = Path(os.path.abspath(path))
    for home in reversed([path, *path.parents]):
        if os.path.lexists(home / "stack.yml"):
            transform = home / "transform"
            return transform if path.is_relative_to(transform) else None
    for directory in reversed([path, *path.parents]):
        if (directory / DBT_PROJECT_FILE).is_file():
            return directory
    return None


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
