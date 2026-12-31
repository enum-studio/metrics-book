"""The dbt steps of a project's jobs image that Docker's layer cache keeps
(stack/project/jobs.Dockerfile).

A cached step must be given every file its answer depends on: what it is not given
cannot make it run again. Each command here is one step:

- `paths` holds dbt to `transform/`, the one folder those stages copy
  (`dbt_paths`), on the paths dbt's own loader returns.
- `inputs` reduces `stack.yml` and `access/domains.yml` to the two answers the compile
  needs, so any other change to them keeps the compile.
- `compile` writes the compiled models of a project with a restricted domain, beside
  the checksum of every file they were made from.

None of them decides who may read a model. The api image's build does, on every
commit, in `model_domains_catalog`, which takes the compiled models only when those
checksums are its own commit's.
"""

import argparse
import json
import os
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.dbt_packages import import_dbt
from metrics_book.dbt_paths import (
    check_dbt_paths,
    check_document,
    dbt_projects,
    outside,
)
from metrics_book.model_domains_catalog import (
    COMPILED_FILE,
    COMPILED_VERSION,
    CompileError,
    compiled_manifest,
    project_warehouse,
    transform_files,
)
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal
from metrics_book.project.domains import DBT_PROJECT, load_domains

INPUTS_FILE = "compile.json"


def dbt_document(root: Path, project: Path) -> object:
    """The dbt_project.yml as dbt itself loads it, before it renders any Jinja, whose
    result may differ at run time. RefusalError when dbt cannot load it."""
    import_dbt()
    from dbt.config.project import load_raw_project

    try:
        return load_raw_project(str(project.parent))
    except Exception as error:  # dbt lets its YAML reader's own errors through.
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "dbt loads the file, so the folders it reads are known",
            field=project.relative_to(root).as_posix(),
            value=f"{type(error).__name__}: {str(error)[:500]}",
            suggestion="Correct the file. For a package's, change its version in "
            "transform/packages.yml.",
        ) from error


def check_paths(root: Path) -> None:
    """RefusalError when dbt could read a file outside transform/: through a link, or
    through the project's or a package's dbt_project.yml, read from its text and then
    as dbt reads it. The second reading decides where the two differ."""
    transform = root / "transform"
    real = transform.resolve()
    for directory, folders, files in os.walk(transform, followlinks=False):
        for name in [*folders, *files]:
            path = Path(directory) / name
            if path.is_symlink() and not path.resolve().is_relative_to(real):
                raise outside(str(path.relative_to(root)), os.readlink(path))
    check_dbt_paths(root)
    for project in dbt_projects(root):
        check_document(root, project, dbt_document(root, project))


def compile_inputs(root: Path) -> dict[str, object]:
    """Whether a domain is restricted and, only then, on which warehouse the models
    compile: without one no compile runs, and the warehouse must not rerun it."""
    restricted = any(each.restricted for each in load_domains(root).values())
    return {
        "restricted": restricted,
        "warehouse": project_warehouse(root) if restricted else None,
    }


def compiled_models(root: Path, inputs: dict[str, object]) -> dict[str, object] | None:
    """The record `model_domains_catalog.proven_manifest` reads, or None for a project
    with no restricted domain or no dbt project."""
    if not inputs["restricted"] or not (root / DBT_PROJECT).is_file():
        return None
    files = transform_files(root)
    warehouse = str(inputs["warehouse"])
    return {
        "version": COMPILED_VERSION,
        "warehouse": warehouse,
        "files": files,
        "manifest": compiled_manifest(root, warehouse),
    }


def main(argv: Sequence[str] | None = None) -> int:
    """`python -m metrics_book.image_dbt paths|inputs|compile <project>`."""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("paths", "inputs", "compile"):
        command = commands.add_parser(name)
        command.add_argument("root", type=Path)
        if name != "paths":
            command.add_argument("--output", type=Path, required=True)
        if name == "compile":
            command.add_argument("--inputs", type=Path, required=True)
    arguments = parser.parse_args(argv)
    try:
        if arguments.command == "paths":
            check_paths(arguments.root)
        elif arguments.command == "inputs":
            (arguments.output / INPUTS_FILE).write_text(
                json.dumps(compile_inputs(arguments.root))
            )
        else:
            record = compiled_models(
                arguments.root,
                json.loads((arguments.inputs / INPUTS_FILE).read_text()),
            )
            if record is not None:
                (arguments.output / COMPILED_FILE).write_text(
                    json.dumps(record, separators=(",", ":"))
                )
    except (RefusalError, ProjectError) as error:
        refusal = as_refusal(error, "project", code=codes.PROJECT_UNUSABLE)
        print(json.dumps(asdict(refusal.refusals[0])), file=sys.stderr)
        return 1
    except CompileError as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
