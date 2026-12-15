"""The dbt steps of a project's jobs image that Docker's layer cache keeps
(stack/project/jobs.Dockerfile).

A cached step must be given every file its answer depends on: what it is not given
cannot make it run again. Each command here is one step:

- `paths` holds dbt to `transform/`, the one folder those stages copy.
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
from collections.abc import Iterator, Sequence
from dataclasses import asdict
from pathlib import Path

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
from metrics_book.project import ProjectError, as_refusal, parse_yaml
from metrics_book.project.domains import DBT_PROJECT, load_domains

INPUTS_FILE = "compile.json"


def _outside(field: str, value: str) -> RefusalError:
    return refuse(
        codes.BUILD_DBT_PATH_OUTSIDE,
        "dbt reads files inside transform/ only: the image build caches dbt's work by "
        "that folder, so a change outside it would be missed",
        field=field,
        value=value,
        suggestion="Move the files into transform/ and write the path out, "
        "relative to dbt_project.yml and without Jinja.",
    )


def _dbt_paths(document: object) -> Iterator[tuple[str, str]]:
    """Each folder a dbt_project.yml gives dbt to read: every `*-paths` key, and
    where its packages are."""
    for key, value in document.items() if isinstance(document, dict) else ():
        name = str(key).replace("_", "-")
        if name.endswith("-paths") or name == "packages-install-path":
            for path in value if isinstance(value, list) else [value]:
                yield str(key), str(path)


def check_paths(root: Path) -> None:
    """RefusalError when dbt could read a file outside transform/: through a path of
    the project's or a package's dbt_project.yml, or through a link."""
    transform = Path(os.path.abspath(root / "transform"))
    for directory, folders, files in os.walk(transform, followlinks=False):
        for name in [*folders, *files]:
            path = Path(directory) / name
            if path.is_symlink() and not path.resolve().is_relative_to(
                transform.resolve()
            ):
                raise _outside(str(path.relative_to(root)), os.readlink(path))
    for project in (
        transform / "dbt_project.yml",
        *sorted(transform.glob("dbt_packages/*/dbt_project.yml")),
    ):
        if not project.is_file():
            continue
        relative = str(project.relative_to(root))
        document = parse_yaml(relative, project.read_text(newline=""))
        for key, value in _dbt_paths(document):
            target = Path(os.path.abspath(project.parent / value))
            if "{{" in value or "{%" in value or not target.is_relative_to(transform):
                raise _outside(f"{relative}:{key}", value)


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
