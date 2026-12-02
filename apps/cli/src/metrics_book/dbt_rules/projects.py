"""Which dbt project a path belongs to."""

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal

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


def main() -> int:
    failed = False
    for directory, folders, files in os.walk("."):
        folders[:] = [
            n for n in folders if (Path(directory) / n).as_posix() not in PRUNED
        ]
        path = Path(directory) / DBT_PROJECT_FILE
        invalid = False
        if path == Path("transform") / DBT_PROJECT_FILE and path.is_file():
            config = yaml.safe_load(path.read_text())
            transform = path.parent.resolve()
            locations = {
                k: [(transform / p).resolve() for p in v]
                for k, v in config.items()
                if k.endswith("-paths")
            }
            models = locations.get("model-paths", [transform / "models"])
            macros = locations.get("macro-paths", [transform / "macros"])
            invalid = any(
                not p.is_relative_to(transform)
                for paths in locations.values()
                for p in paths
            ) or any(
                m.is_relative_to(n) or n.is_relative_to(m)
                for m in models
                for n in macros
            )
        if DBT_PROJECT_FILE in files and (
            path != Path("transform") / DBT_PROJECT_FILE or invalid
        ):
            failed = True
            refusal = Refusal(
                codes.PROJECT_UNUSABLE,
                "dbt_project.yml",
                str(path),
                "dbt in transform; paths stay inside; macros and models do not overlap",
                "remove extra projects or outside paths; separate macro/model paths",
            )
            print(
                json.dumps(
                    dict(file=str(path), line=0, what=refusal.rule, **asdict(refusal))
                )
            )
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
