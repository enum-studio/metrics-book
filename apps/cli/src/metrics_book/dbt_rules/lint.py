"""python -m metrics_book.dbt_rules.lint --config FILE --dialect NAME PATH...

SQLFluff checks an in-memory dbt compile capture with its raw templater.
sqlfmt checks source files. Both use the project's temporary harness.

A dialect with a vendor function list in dialect_functions/ compiles offline
with its own adapter and a stand-in profile, and its compiled SQL skips the
layout, capitalisation and Jinja rules. Other dialects compile on DuckDB.
The run has one end: the check deadline less 60 seconds or half the deadline,
if that is smaller, counted from when it starts, so it fires before the check
runner's own and ends the dbt child, which runs in its own session. Every
child, dbt deps and compile included, gets the time left to that end, and one
that would start with none left does not start. A vendor dialect also bounds
each child at 60 seconds, because a stray warehouse query would otherwise hang.
--timeout-seconds replaces that per-child bound on any dialect. A child still
running at its bound is ended with its process group and refused as
dbt_child_timeout.

FILE and typed project conventions configure SQLFluff.
Local configs and ignore files cannot hide findings.
Prints findings with source paths and line numbers, or one JSON document with
--json. Exits 1 if any project has a finding or an error.
"""

import argparse
import json
import math
import multiprocessing
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from configparser import ConfigParser
from configparser import Error as ConfigError
from io import StringIO
from os.path import abspath
from pathlib import Path
from time import monotonic
from typing import Any

from sqlfluff.core import FluffConfig, Linter
from sqlfluff.core.types import ConfigMappingType

from metrics_book.checks.registry import check_deadline
from metrics_book.checks.runner import usable_cpus
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, SQL_RULES, Conventions
from metrics_book.dbt_profile import container_memory_limit, stand_in_target
from metrics_book.dbt_rules.dialect import FUNCTIONS, offline_compile
from metrics_book.dbt_rules.format import format_invocations
from metrics_book.dbt_rules.harness import (
    HarnessError,
    HarnessTimeoutError,
    dev_harness,
)
from metrics_book.dbt_rules.projects import conventions_root, dbt_project_of
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result
from metrics_book.project import ProjectError, as_refusal
from metrics_book.templates import TemplateError

# Compiled expansions cannot describe the author's layout, case or Jinja spacing.
COMPILED_EXCLUSIONS = "layout,capitalisation,jinja"
VENDOR_TIMEOUT_SECONDS = 60
# The head start the run's end has over the check runner's deadline, which that
# runner started before this module did. At most half the deadline.
DEADLINE_MARGIN_SECONDS = 60
# SQLFluff's config file and what goes over it: plain text, to send to a process.
type Settings = tuple[str, dict[str, str]]
# With fewer models, starting a process costs more than it saves.
MODELS_PER_PROCESS = 8
MOST_PROCESSES = 8
# Each process holds about 150 MB, and mb check runs other checks beside this one,
# so a container's memory limit gives one process for each 512 MiB.
MEMORY_PER_PROCESS = 512 * 2**20
CGROUP = Path("/sys/fs/cgroup")
SQL_RULE_IDS = {code: name for name, _, code, _ in SQL_RULES}


def linter_settings(
    text: str,
    dialect: str,
    conventions: Conventions | None = None,
    *,
    vendor: bool = False,
) -> Settings:
    overrides = {"templater": "raw", "dialect": dialect}
    excluded = [COMPILED_EXCLUSIONS] if vendor else []
    if conventions is not None:
        config = ConfigParser(interpolation=None)
        config.read_string(text)
        for section in (
            "sqlfluff:rules:ambiguous.join",
            "sqlfluff:rules:convention.not_equal",
        ):
            if not config.has_section(section):
                config.add_section(section)
        # Only fixed enum strings enter tool configuration, never YAML text.
        config["sqlfluff:rules:ambiguous.join"]["fully_qualify_join_types"] = {
            "inner": "inner",
            "outer": "outer",
            "both": "both",
        }[conventions.join_qualification]
        config["sqlfluff:rules:convention.not_equal"]["preferred_not_equal_style"] = {
            "c_style": "c_style",
            "ansi": "ansi",
            "consistent": "consistent",
        }[conventions.not_equal]
        excluded.extend(
            code for rule_id, _, code, _ in SQL_RULES if rule_id in conventions.off
        )
        output = StringIO()
        config.write(output)
        text = output.getvalue()
    if excluded:
        overrides["exclude_rules"] = ",".join(excluded)
    return text, overrides


def make_linter(settings: Settings) -> Linter:
    text, overrides = settings
    typed: ConfigMappingType = {**overrides}
    return Linter(config=FluffConfig.from_string(text, overrides=typed))


def configured_linter(
    text: str,
    dialect: str,
    conventions: Conventions | None = None,
    *,
    vendor: bool = False,
) -> Linter:
    return make_linter(linter_settings(text, dialect, conventions, vendor=vendor))


# What a process that lints holds: one linter for each set of settings.
LINTERS: list[Linter] = []


def make_linters(settings: Sequence[Settings]) -> None:
    LINTERS[:] = [make_linter(one) for one in settings]


def violations_of(model: tuple[int, str, str]) -> list[tuple[int, str, str]]:
    """The line, the rule's code and what is wrong, of each finding in one model."""
    linter, sql, name = model
    found = LINTERS[linter].lint_string(sql, fname=name).get_violations()
    return [(v.line_no, v.rule_code(), v.desc()) for v in found]


def processes_for(models: int) -> int:
    """How many processes share the models, within the limits of the container that
    mb runs in, if any: they are lower than what its machine has."""
    most = min(usable_cpus(CGROUP)[0], MOST_PROCESSES, models // MODELS_PER_PROCESS)
    memory = container_memory_limit(CGROUP)
    return most if memory is None else min(most, memory // MEMORY_PER_PROCESS)


def lint_all(
    models: list[tuple[int, str, str]],
    settings: Sequence[Settings],
) -> list[list[tuple[int, str, str]]]:
    """The findings of each model, in the order of `models`. SQLFluff works on one
    processor, so many models are shared out over a process for each."""
    make_linters(settings)  # Here too, so a wrong setting is refused by its own name.
    processes = processes_for(len(models))
    if processes < 2:
        return [violations_of(model) for model in models]
    # The longest first, so that none is left for the end.
    order = sorted(range(len(models)), key=lambda i: -len(models[i][1]))
    try:
        # Started clean: a fork of a process with threads can hang.
        with ProcessPoolExecutor(
            processes,
            mp_context=multiprocessing.get_context("spawn"),
            initializer=make_linters,
            initargs=(settings,),
        ) as pool:
            found = list(pool.map(violations_of, [models[i] for i in order]))
    except BrokenProcessPool:
        # Something ended a process, such as a memory limit not seen above. This
        # process lints every model itself, so no model goes without.
        return [violations_of(model) for model in models]
    by_model = dict(zip(order, found, strict=True))
    return [by_model[i] for i in range(len(models))]


def refuse_directive(path: Path, text: str) -> None:
    if b"sqlfluff" in text.encode().lower() or "sqlfluff" in text.casefold():
        raise HarnessError(f"{path}: remove the sqlfluff directive")


def main(
    argv: Sequence[str] | None = None,
    *,
    captures: list[dict[str, Any]] | None = None,
    catalog: Path | None = None,
) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.dbt_rules.lint", description=__doc__
    )
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--dialect", required=True)
    parser.add_argument("--format-check", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument(
        "--timeout-seconds",
        type=float,
        default=None,
        help="Maximum seconds per child, including deps and compile "
        "(default: 60 for a vendor dialect, none for DuckDB). Every child is "
        "also bounded by the time left to the run's end: the check deadline less "
        "60 seconds or half the deadline, if that is smaller",
    )
    parser.add_argument("--no-exceptions", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    timeout = arguments.timeout_seconds
    if timeout is not None and (not math.isfinite(timeout) or timeout <= 0):
        parser.error("--timeout-seconds must be finite and greater than zero")

    by_project: dict[Path, list[Path]] = {}
    for path in arguments.paths:
        project = dbt_project_of(path)
        if project is None:
            parser.error(f"{path} is not in a dbt project")
        by_project.setdefault(project, []).append(path)

    target = (
        stand_in_target(arguments.dialect)
        if (FUNCTIONS / f"{arguments.dialect}.txt").is_file()
        else None
    )
    if timeout is None and target is not None:
        timeout = VENDOR_TIMEOUT_SECONDS
    try:
        deadline = check_deadline()
    except RefusalError as error:
        parser.error(str(error))
    end = monotonic() + deadline - min(DEADLINE_MARGIN_SECONDS, deadline / 2)
    lines: list[str] = []
    refusals: list[Refusal] = []
    json_findings: list[dict[str, object]] = []
    house_style = any(
        (conventions_root(p) / "conventions.yml").exists() for p in by_project
    )
    matches: list[str] = []
    could_not_run = False

    def refuse(refusal: Refusal, *messages: str, fatal: bool = True) -> None:
        nonlocal could_not_run
        could_not_run |= fatal
        refusals.append(refusal)
        lines.extend(messages)

    for project, supplied in by_project.items():
        try:
            root = conventions_root(project).absolute()
            loaded = load_conventions(root)
            house_style |= loaded is not None
            defaults = default_style_paths(root) if loaded else frozenset()
            exceptions = Exceptions(
                loaded.exceptions if loaded and not arguments.no_exceptions else ()
            )
            with dev_harness(
                project,
                target,
                catalog=catalog,
                timeout_seconds=timeout,
                end_seconds=end,
                sealed=bool(catalog),
            ) as harness:
                rendered = (
                    harness.dbt("compile", "--write-json", "--select", "*", check=False)
                    if target is None
                    else offline_compile(harness, "--write-json", check=False)
                )
                if rendered.returncode:
                    raise HarnessError.failed(
                        f"SQLFluff did not lint {', '.join(map(str, supplied))}; "
                        "fix its compile error",
                        rendered.stdout,
                        exit_code=rendered.returncode,
                    )
                manifest = json.loads((harness.target / "manifest.json").read_text())
                nodes = {
                    Path(abspath(project / n["original_file_path"]))
                    for n in [
                        *manifest["nodes"].values(),
                        *(n for ns in manifest["disabled"].values() for n in ns),
                    ]
                    if n["package_name"] == manifest["metadata"]["project_name"]
                    and (
                        n["resource_type"] in {"model", "snapshot", "analysis"}
                        # The grader runs every singular test, wherever dbt
                        # found it, so its capture lints every one.
                        or (
                            captures is not None
                            and n["resource_type"] == "test"
                            and n["original_file_path"].casefold().endswith(".sql")
                        )
                    )
                }
                if any(
                    not p.resolve().is_relative_to(project.resolve()) for p in nodes
                ):
                    raise HarnessError("node outside transform; move it inside")
                # A folder names the project; every node in it is linted anyway.
                paths = sorted(
                    {
                        Path(abspath(p))
                        for p in supplied
                        if p.name != "dbt_project.yml" and not p.is_dir()
                    }
                    | nodes
                )
                if not paths and captures is None:
                    continue
                for path in paths:
                    refuse_directive(path, path.read_text())
                macros = {
                    Path(abspath(project / n["original_file_path"]))
                    for n in manifest["macros"].values()
                    if n["package_name"] == manifest["metadata"]["project_name"]
                }
                macros -= nodes
                disabled = {
                    Path(abspath(project / n["original_file_path"]))
                    for nodes in manifest["disabled"].values()
                    for n in nodes
                }
                if arguments.format_check:
                    for invocation in format_invocations(
                        root, paths, ("--check",), loaded=loaded
                    ):
                        harness.run(list(invocation.argv), what=invocation.name)
                captured_nodes = manifest["nodes"] | manifest["unit_tests"]
                sql = {
                    uid: n.get("compiled_code") or ""
                    for uid, n in captured_nodes.items()
                }
                config_text = arguments.config.read_text()
                conventions = loaded.conventions if loaded else None
                vendor = target is not None
                # With conventions, the core's own files keep the core's defaults.
                settings = [
                    linter_settings(config_text, arguments.dialect, kept, vendor=vendor)
                    for kept in ((conventions, DEFAULTS) if loaded else (None,))
                ]
                linted: set[Path] = set()
                findings: list[str] = []
                models: list[tuple[Path, bool, str]] = []
                for uid, node in captured_nodes.items():
                    path = Path(abspath(project / node["original_file_path"]))
                    if path in paths and path not in macros | disabled and sql[uid]:
                        refuse_directive(path, sql[uid])
                        linted.add(path)
                        default = path.relative_to(root).as_posix() in defaults
                        models.append((path, default, sql[uid]))
                found = lint_all(
                    [(int(default), text, str(path)) for path, default, text in models],
                    settings,
                )
                for (path, default, _), violations in zip(models, found, strict=True):
                    for line_no, code, what in violations:
                        if not default and exceptions.waives(
                            SQL_RULE_IDS.get(code),
                            path.relative_to(root).as_posix(),
                            path=True,
                        ):
                            continue
                        could_not_run |= code in {"PRS", "TMP", "LXR"}
                        findings.append(f"{path}:{line_no}: {code}: {what}")
                        if house_style:
                            json_findings.append(
                                {
                                    "path": path.relative_to(root).as_posix(),
                                    "file": str(path),
                                    "line": line_no,
                                    "what": what,
                                    "code": codes.DBT_LINT,
                                    "field": code,
                                    "value": what,
                                    "rule": "SQLFluff must pass",
                                    "suggestion": f"Fix SQLFluff {code}: {what}",
                                    "rule_id": SQL_RULE_IDS.get(code),
                                    "check": "sqlfluff_lint templates"
                                    if default
                                    else "sqlfluff_lint",
                                }
                            )
                matches.extend(exceptions.lines())
                if findings:
                    refuse(
                        Refusal(
                            codes.DBT_LINT,
                            str(project),
                            len(findings),
                            "SQLFluff must pass",
                            "Fix the reported SQLFluff findings",
                        ),
                        *findings,
                        fatal=False,
                    )
                if captures is not None:
                    captures.append(manifest)

        except HarnessTimeoutError as error:
            if captures is not None:
                raise
            refuse(error.refusal, str(error))
            continue
        except (RefusalError, ProjectError) as error:
            if captures is not None:
                raise
            could_not_run = True
            refusals.extend(as_refusal(error).refusals)
            lines.append(str(error))
            continue
        except (
            HarnessError,
            TemplateError,
            OSError,
            json.JSONDecodeError,
            UnicodeDecodeError,
            ConfigError,
        ) as error:
            if captures is not None:
                raise
            messages = [str(error)]
            if isinstance(error, HarnessError) and error.tool_exit_code is not None:
                messages.append(f"SQLFLUFF_FAILED exit_code={error.tool_exit_code}")
            refuse(
                Refusal(
                    codes.DBT_LINT_COMPILE,
                    str(project),
                    "failed",
                    "The project must compile before linting",
                    str(error),
                ),
                *messages,
            )
            continue
        for path in paths:
            if path not in linted | macros:
                if not path.read_bytes():
                    refuse(
                        Refusal(
                            codes.DBT_LINT,
                            str(path),
                            "empty",
                            "SQLFluff must lint every SQL file",
                            "Add SQL or remove the file",
                        ),
                        f"{str(path)!r}: empty SQL file; add SQL or remove it.",
                    )
                    continue
                suggestion = (
                    "enable it or remove the file"
                    if path in disabled
                    else "fix its compile error or location and rerun mb check"
                )
                refuse(
                    Refusal(
                        codes.DBT_LINT,
                        str(path),
                        "not linted",
                        "SQLFluff must lint every SQL file",
                        suggestion,
                    ),
                    f"{str(path)!r}: SQLFluff did not lint this file; {suggestion}.",
                )
    if arguments.json:
        result = Result(
            refusals=tuple(refusals),
            details={
                "output": "\n".join(lines),
                **(
                    {
                        "findings": json_findings,
                        "exceptions_matched": [
                            json.loads(line)["exception_matched"]
                            for line in dict.fromkeys(matches)
                        ],
                    }
                    if house_style
                    else {}
                ),
            },
        )
        print(json.dumps(result.document("dbt_lint")))
    elif house_style:
        if could_not_run:
            print(json.dumps({"could_not_run": "\n".join(lines)}))
        else:
            for finding in json_findings:
                print(json.dumps(finding))
            for line in dict.fromkeys(matches):
                print(line)
    else:
        for line in lines:
            print(line)
    return 1 if refusals or could_not_run else 0


if __name__ == "__main__":
    raise SystemExit(main())
