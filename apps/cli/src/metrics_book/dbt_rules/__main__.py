"""python -m metrics_book.dbt_rules [--catalog | --evaluator] PATH...

Prints one line for each failure, `file: model or column: what to do`, and exits 1
if there is any. Each PATH is a dbt project's directory or a file in one; a project
reached by several paths is checked once.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Protocol

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.harness import HarnessError
from metrics_book.dbt_rules.modes import (
    catalog_failures_after_build,
    evaluator_findings,
    parse_failures,
)
from metrics_book.dbt_rules.projects import (
    DBT_PROJECT_FILE,
    conventions_root,
    dbt_project_of,
)
from metrics_book.dbt_rules.rules import Failure
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, as_refusal
from metrics_book.templates import TemplateError


class Mode(Protocol):
    def __call__(
        self,
        project: Path,
        *,
        conventions: Conventions,
        default_style: frozenset[str],
        house_style: bool,
        excepted_models: frozenset[str],
        exceptions: Exceptions | None = None,
    ) -> list[Failure]: ...


def main(
    argv: Sequence[str] | None = None,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.dbt_rules", description=__doc__
    )
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--catalog",
        action="store_const",
        dest="mode",
        const=catalog_failures_after_build,
        help="build the project on a throwaway DuckDB and check the columns it made",
    )
    modes.add_argument(
        "--evaluator",
        action="store_const",
        dest="mode",
        const=evaluator_findings,
        help="build dbt-project-evaluator and report what it finds",
    )
    parser.set_defaults(mode=parse_failures)
    parser.add_argument("--no-exceptions", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)

    mode: Mode = arguments.mode
    projects: dict[Path, None] = {}
    for path in arguments.paths:
        project = dbt_project_of(path)
        if project is None:
            parser.error(f"{path} is not in a dbt project")
        projects[project] = None

    house_style |= any(
        (conventions_root(p) / "conventions.yml").exists() for p in projects
    )
    failures: list[Failure] = []
    refusals: list[Refusal] = []
    errors: list[str] = []
    matches: list[str] = []
    for project in projects:
        try:
            root = conventions_root(project)
            loaded = load_conventions(root)
            exceptions = Exceptions(
                loaded.exceptions if loaded and not arguments.no_exceptions else ()
            )
            failures.extend(
                mode(
                    project,
                    conventions=loaded.conventions if loaded else conventions,
                    default_style=default_style_paths(root)
                    if loaded
                    else default_style,
                    house_style=house_style,
                    excepted_models=excepted_models
                    | frozenset(
                        e.name
                        for e in exceptions.records
                        if e.rule == "models.prefixes" and e.name is not None
                    ),
                    exceptions=exceptions,
                )
            )
            matches.extend(exceptions.lines())
        except (RefusalError, ProjectError) as error:
            errors.append(str(error))
            refusals.extend(as_refusal(error).refusals)
        except (
            HarnessError,
            TemplateError,
            OSError,
            json.JSONDecodeError,
            UnicodeDecodeError,
        ) as error:
            errors.append(str(error))
            failures.append(
                Failure(
                    (project / DBT_PROJECT_FILE).as_posix(),
                    project.resolve().name,
                    str(error),
                )
            )
    if house_style and errors:
        print(json.dumps({"could_not_run": "\n".join(errors)}))
        return 1
    for failure in failures:
        record = asdict(failure)
        refusal = record.pop("refusal")
        if refusal:
            finding = {"file": failure.file, "line": 0, "what": str(failure)}
            print(json.dumps(finding | refusal))
        elif house_style:
            print(json.dumps({**record, "name": failure.subject}))
        else:
            print(failure)
    if house_style:
        for line in dict.fromkeys(matches):
            print(line)
    for refusal in refusals:
        print(
            json.dumps(
                dict(file=refusal.field, line=0, what=refusal.rule, **asdict(refusal))
            )
        )
    return 1 if failures or refusals else 0


if __name__ == "__main__":
    sys.exit(main())
