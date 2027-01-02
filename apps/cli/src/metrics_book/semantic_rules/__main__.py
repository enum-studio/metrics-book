"""python -m metrics_book.semantic_rules PATH...

Prints one JSON finding for each problem and exits 1 if there is any.
The rules run on the semantic root of each changed PATH, once however many of
its files changed, and skip a PATH in none (metrics_book.semantic_roots).
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError
from metrics_book.project.inputs import ProjectInputError
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.ai_context import ai_context_warnings
from metrics_book.semantic_rules.aml import (
    AmlFormUnsupportedError,
    AmlReadError,
    read_repo,
)
from metrics_book.semantic_rules.apps import check_apps
from metrics_book.semantic_rules.areas import check_areas
from metrics_book.semantic_rules.average_of_averages import (
    check_average_of_averages,
)
from metrics_book.semantic_rules.block_about import check_block_about
from metrics_book.semantic_rules.block_question_drift import (
    check_block_question_drift,
)
from metrics_book.semantic_rules.breakdown_metric import breakdown_metric_warnings
from metrics_book.semantic_rules.buttons import button_warnings
from metrics_book.semantic_rules.calendar_replay import calendar_replay_warnings
from metrics_book.semantic_rules.goals import check_goals
from metrics_book.semantic_rules.golden import check_golden
from metrics_book.semantic_rules.linked_files import linked_files
from metrics_book.semantic_rules.page_about import check_page_about
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.raw_sql import check_raw_sql
from metrics_book.semantic_rules.row_names import row_name_warnings
from metrics_book.semantic_rules.row_permissions import validate_row_policy_sources
from metrics_book.semantic_rules.rules import Problem, check_aml, section_warnings
from metrics_book.semantic_rules.terms import check_terms
from metrics_book.semantic_rules.text_habits import text_habit_warnings
from metrics_book.semantic_rules.total_changes import total_change_warnings
from metrics_book.semantic_rules.unique_source import unique_source_warnings
from metrics_book.semantic_rules.writes import check_writes
from metrics_book.templates import TemplateError

RULE_SETS = (
    check_aml,
    check_raw_sql,
    section_warnings,
    text_habit_warnings,
    check_average_of_averages,
    breakdown_metric_warnings,
    ai_context_warnings,
    unique_source_warnings,
    calendar_replay_warnings,
    check_terms,
    check_apps,
    check_golden,
    check_writes,
    total_change_warnings,
    button_warnings,
    row_name_warnings,
    check_goals,
    check_pages,
    check_page_about,
    check_block_about,
    check_block_question_drift,
    check_areas,
)


def run_rules(
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    findings = list(linked_files(root))
    try:
        blocks = read_repo(root)
    except (AmlReadError, OSError, UnicodeDecodeError):
        if findings:
            return findings  # name the link, not what reading through it met
        raise
    validate_row_policy_sources(blocks)
    for rules in RULE_SETS:
        if rules is check_pages and any(
            problem.code == codes.GOALS_INVALID
            and problem.path.name == "metric_tree.yml"
            for problem in findings
        ):
            # Page equations need the same tree that already has a located refusal.
            continue
        findings.extend(
            rules(
                root,
                blocks,
                conventions=conventions,
                default_style=default_style,
                house_style=house_style,
                exceptions=exceptions,
            )
        )
    return findings


def main(
    argv: Sequence[str] | None = None,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.semantic_rules", description=__doc__
    )
    parser.add_argument("--no-exceptions", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    paths: list[Path] = arguments.paths

    roots = dict.fromkeys(root for path in paths if (root := semantic_root_of(path)))
    house_style |= any((root.parent / "conventions.yml").exists() for root in roots)
    matches: list[str] = []
    try:
        problems = []
        for root in roots:
            loaded = load_conventions(root.parent)
            exceptions = Exceptions(
                loaded.exceptions if loaded and not arguments.no_exceptions else ()
            )
            problems.extend(
                run_rules(
                    root,
                    conventions=loaded.conventions if loaded else conventions,
                    default_style=default_style_paths(root.parent)
                    if loaded
                    else default_style,
                    house_style=house_style,
                    exceptions=exceptions,
                )
            )
            matches.extend(exceptions.lines())
    except ProjectInputError as error:
        for refusal in error.refusals:
            print(
                json.dumps(
                    {
                        "file": str(error.path),
                        "line": 0,
                        **asdict(refusal),
                    }
                )
            )
        return 1
    except AmlFormUnsupportedError as error:
        if house_style:
            print(json.dumps({"could_not_run": str(error)}))
            return 1
        problems = [
            Problem(
                error.path,
                error.line,
                str(error),
                error.code,
                error.field,
                error.form,
                error.rule,
                error.suggestion,
            )
        ]
    except (
        AmlReadError,
        TemplateError,
        ProjectError,
        RefusalError,
        json.JSONDecodeError,
        UnicodeDecodeError,
        OSError,
    ) as error:
        print(json.dumps({"could_not_run": str(error)}) if house_style else error)
        return 1
    for problem in problems:
        print(
            json.dumps(
                {
                    "file": str(problem.path),
                    "line": problem.line,
                    "what": problem.what,
                    "code": problem.code,
                    "field": problem.field,
                    "value": problem.value,
                    "rule": problem.rule,
                    "suggestion": problem.suggestion,
                    **(
                        {"severity": problem.severity}
                        if problem.severity != "error"
                        else {}
                    ),
                    **(
                        {
                            "rule_id": problem.rule_id,
                            **(
                                {"name": problem.name}
                                if problem.exception_path is None
                                else {"path": problem.exception_path}
                            ),
                        }
                        if house_style
                        else {}
                    ),
                }
            )
        )
    if house_style:
        for line in dict.fromkeys(matches):
            print(line)
    return 1 if any(problem.severity == "error" for problem in problems) else 0


if __name__ == "__main__":
    sys.exit(main())
