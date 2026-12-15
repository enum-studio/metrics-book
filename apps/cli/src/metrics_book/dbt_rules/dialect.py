"""Compile project SQL with its adapter and refuse unsupported dialect forms.

Each dbt child is bounded at 60 seconds, because a stray warehouse query would
otherwise hang. --timeout-seconds replaces that bound. A child still running at
its bound is ended with its process group and refused as dbt_child_timeout.
"""

import argparse
import importlib.util
import json
import math
import re
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import replace
from itertools import pairwise
from pathlib import Path

import sqlglot
import yaml
from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.tokenizer_core import TokenType

from metrics_book.dbt_profile import STAND_IN_ENVIRONMENT, stand_in_target
from metrics_book.dbt_rules.harness import (
    Harness,
    HarnessError,
    HarnessTimeoutError,
    dev_harness,
)
from metrics_book.dbt_rules.projects import dbt_project_of
from metrics_book.dbt_rules.rules import Document
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.output.result import Result, sentence
from metrics_book.project import ProjectError, as_refusal
from metrics_book.semantic_rules.aml import AmlReadError, read_repo

FUNCTIONS = Path(__file__).with_name("dialect_functions")
SQL_NAMES = {
    name for function in exp.ALL_FUNCTIONS for name in function.sql_names()
} - {"AND", "OR", "XOR"}
MACROS = {
    "DATE_TRUNC": "dbt.date_trunc",
    "DATEADD": "dbt.dateadd",
    "DATEDIFF": "dbt.datediff",
    "LAST_DAY": "dbt.last_day",
    "BOOL_AND": "bool_and_of",
    "BOOL_OR": "bool_or_of",
    "DOUBLE PRECISION": "double_type",
    "AT TIME ZONE": "utc_timestamp",
    "DECIMAL": "amount_type",
    "VARCHAR": "dbt.type_string",
}
SYNTAX = {
    "bigquery": [
        r"::",
        r"\bAT TIME ZONE\b",
        r"\bDOUBLE PRECISION\b",
        r"\bVARCHAR\b",
        r"\bILIKE\b",
        r"\* EXCLUDE\b",
        r"\bCAST\b[^;]*?\bAS DECIMAL\s*\(",
    ],
    "snowflake": [r"\bAT TIME ZONE\b"],
}


def function_list(dialect: str) -> set[str]:
    path = FUNCTIONS / f"{dialect}.txt"
    return {
        line
        for line in path.read_text().splitlines()
        if line and not line.startswith("#")
    }


def finding(code: str, field: str, value: str, dialect: str) -> Refusal:
    macro = next(
        (macro for name, macro in MACROS.items() if name in value.upper()), None
    )
    return Refusal(
        code,
        field,
        value,
        f"SQL must run in the {dialect} dialect",
        f"Use {macro} from sql.md"
        if macro
        else f"Use a {dialect} form documented in sql.md",
    )


def sql_refusals(sql: str, dialect: str, field: str) -> list[Refusal]:
    try:
        tokens = sqlglot.tokenize(sql, read=dialect)
    except SqlglotError as error:
        return [finding("dialect_parse", field, str(error), dialect)]
    # Ignore comments and literal contents when checking syntax.
    plain = " ".join(
        token.text.upper() if token.token_type != TokenType.STRING else "<string>"
        for token in tokens
    )
    failures = [
        finding("dialect_syntax", field, match[0], dialect)
        for pattern in SYNTAX[dialect]
        for match in re.finditer(pattern, plain)
    ]
    if dialect == "bigquery":
        for index, token in enumerate(tokens):
            if (
                token.token_type == TokenType.STRING
                and index
                and (
                    tokens[index - 1].text.upper() in {"FROM", "JOIN"}
                    or (
                        index > 1
                        and tokens[index - 1].text == "("
                        and tokens[index - 2].text.upper() == "DATE_TRUNC"
                    )
                )
            ):
                failures.append(
                    finding(
                        "dialect_syntax",
                        field,
                        sql[tokens[index - 1].start : token.end + 1],
                        dialect,
                    )
                )
    parse_failure: Refusal | None = None
    try:
        trees = sqlglot.parse(sql, read=dialect)
    except SqlglotError as error:
        trees = []
        parse_failure = finding("dialect_parse", field, str(error), dialect)
    ctes = {
        cte.alias.upper() for tree in trees if tree for cte in tree.find_all(exp.CTE)
    }
    allowed = function_list(dialect)
    for index, token in enumerate(tokens[:-1]):
        name = token.text.upper()
        if (
            tokens[index + 1].text == "("
            and (index == 0 or tokens[index - 1].text != ".")
            and (token.token_type == TokenType.VAR or name in SQL_NAMES)
            and not (name == "EXCLUDE" and index and tokens[index - 1].text == "*")
            # EXISTS (subquery) is a predicate in every dialect, not a function.
            and token.token_type != TokenType.EXISTS
            and not (
                name == "GROUP" and index and tokens[index - 1].text.upper() == "WITHIN"
            )
            and name not in ctes
            and name not in allowed
        ):
            failures.append(finding("dialect_function", field, name, dialect))
    if parse_failure and not failures:
        failures.append(parse_failure)
    return failures


def offline_compile(
    original: Harness,
    *arguments: str,
    check: bool = True,
    select: str | None = None,
    later_run: bool = False,
    as_build: bool = False,
) -> subprocess.CompletedProcess[str]:
    """dbt compile of the project's own package, with every route to a warehouse
    closed and dbt's introspection and relation cache off. `later_run` renders
    incremental models as a later run does, and `as_build` as a later run of
    `dbt build` does, past a guard on `flags.WHICH` (`offline_cli`)."""
    configuration = yaml.safe_load((original.project / "dbt_project.yml").read_text())
    harness = replace(
        original,
        env={
            **original.env,
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "HTTP_PROXY": "http://127.0.0.1:9",
            "NO_PROXY": "",
            "DBT_POPULATE_CACHE": "false",
            "DBT_INTROSPECT": "false",
            "MB_OFFLINE_LATER_RUN": "build" if as_build else "1" if later_run else "",
        },
    )
    return harness.run(
        [
            sys.executable,
            "-m",
            "metrics_book.dbt_rules.offline_cli",
            "compile",
            *arguments,
            "--no-introspect",
            "--no-populate-cache",
            "--select",
            select or f"package:{configuration['name']}",
        ],
        what="dbt compile",
        check=check,
    )


def compile_project(harness: Harness) -> Document:
    """The manifest of an offline compile. An incremental model is compiled as
    on its first build and again as on a later run: what the later run's SQL
    reads is in `compiled_code_incremental`, so no branch goes unchecked."""
    offline_compile(harness)
    path = harness.target / "manifest.json"
    manifest: Document = json.loads(path.read_text())
    package = manifest["metadata"]["project_name"]
    incremental = [
        unique_id
        for unique_id, node in manifest["nodes"].items()
        if node["package_name"] == package
        and node["config"].get("materialized") == "incremental"
    ]
    if incremental:
        offline_compile(
            harness,
            select=f"package:{package},config.materialized:incremental",
            later_run=True,
        )
        later = json.loads(path.read_text())["nodes"]
        for unique_id in incremental:
            node = manifest["nodes"][unique_id]
            code = later[unique_id].get("compiled_code")
            if code != node.get("compiled_code"):
                node["compiled_code_incremental"] = code
    return manifest


def add_later_runs(harness: Harness, manifest: Document) -> list[str]:
    """Adds to each incremental model of an offline compile's manifest the SQL a
    later run of `dbt build` compiles, as `compiled_code_incremental`, and
    returns the unique ids of those it cannot compile: their later-run SQL asks
    the warehouse a question while it renders, such as `run_query`."""
    package = manifest["metadata"]["project_name"]
    incremental = sorted(
        unique_id
        for unique_id, node in manifest["nodes"].items()
        if node["package_name"] == package
        and node["resource_type"] == "model"
        and node["config"].get("materialized") == "incremental"
    )
    if not incremental:
        return []
    path = harness.target / "manifest.json"
    path.unlink(missing_ok=True)
    offline_compile(
        harness,
        check=False,
        select=f"package:{package},config.materialized:incremental",
        as_build=True,
    )
    later = json.loads(path.read_text())["nodes"] if path.is_file() else {}
    unread = []
    for unique_id in incremental:
        code = later.get(unique_id, {}).get("compiled_code")
        if isinstance(code, str) and code.strip():
            manifest["nodes"][unique_id]["compiled_code_incremental"] = code
        else:
            unread.append(unique_id)
    return unread


def warehouse_switch_refusals(manifest: Document, project: Path) -> list[Refusal]:
    failures: list[Refusal] = []
    for node in [*manifest["nodes"].values(), *manifest["macros"].values()]:
        if node["package_name"] != manifest["metadata"]["project_name"]:
            continue
        field = str(project / node["original_file_path"])
        config = node.get("config", {})
        values = []
        if "snowflake_warehouse" in config:
            values.append("snowflake_warehouse")
        statements = [node.get("raw_code", node.get("macro_sql", ""))]
        statements.extend(
            hook["sql"]
            for kind in ("pre-hook", "post-hook")
            for hook in config.get(kind, [])
        )
        for statement in statements:
            try:
                tokens = sqlglot.tokenize(statement, read="snowflake")
            except SqlglotError as error:
                failures.append(
                    finding("dialect_parse", field, str(error), "snowflake")
                )
                continue
            words = [
                token.text.upper()
                if token.token_type not in {TokenType.STRING, TokenType.IDENTIFIER}
                else "<literal>"
                for token in tokens
            ]
            if any(a == "USE" and b == "WAREHOUSE" for a, b in pairwise(words)):
                values.append("use warehouse")
        failures.extend(
            Refusal(
                codes.WAREHOUSE_SWITCH,
                field,
                value,
                "Models and hooks must use the guarded warehouse.",
                "Remove the override or USE WAREHOUSE; choose it in stack.yml.",
            )
            for value in values
        )
    return failures


CHILD_TIMEOUT_SECONDS = 60.0


def project_refusals(
    project: Path, dialect: str, timeout_seconds: float = CHILD_TIMEOUT_SECONDS
) -> list[Refusal]:
    if importlib.util.find_spec(f"dbt.adapters.{dialect}") is None:
        return [
            Refusal(
                codes.DIALECT_ADAPTER_MISSING,
                str(project),
                dialect,
                "The warehouse adapter must be installed",
                f"uv tool install 'metrics-book[{dialect}]'",
            )
        ]
    failures = []
    try:
        with dev_harness(
            project, stand_in_target(dialect), timeout_seconds=timeout_seconds
        ) as original:
            harness = original
            if dialect == "snowflake":
                harness = replace(
                    harness,
                    env={**harness.env, **STAND_IN_ENVIRONMENT},
                )
                harness.dbt("parse")
                parsed = json.loads((harness.target / "manifest.json").read_text())
                failures.extend(warehouse_switch_refusals(parsed, project))
                if failures:
                    return failures
            manifest = compile_project(harness)
            for node in manifest["nodes"].values():
                if node["package_name"] == manifest["metadata"][
                    "project_name"
                ] and node["resource_type"] in {"model", "test"}:
                    field = f"{project / node['original_file_path']}:{node['name']}"
                    for key in ("compiled_code", "compiled_code_incremental"):
                        if key in node:
                            failures.extend(sql_refusals(node[key], dialect, field))
    except (RefusalError, ProjectError) as error:
        return as_refusal(error).refusals
    except HarnessTimeoutError as error:
        return [error.refusal]
    except HarnessError as error:
        return [finding("dialect_parse", str(project), str(error), dialect)]
    return failures + table_name_refusals(project.parent / "semantic", dialect)


def table_name_refusals(semantic: Path, dialect: str) -> list[Refusal]:
    """A refusal for each semantic table that names something other than a served
    mart. The folder is read whole, so a dataset may name a Relationship block
    another file declares."""
    failures = []
    try:
        blocks = read_repo(semantic) if semantic.is_dir() else ()
    except (AmlReadError, OSError) as error:
        return [finding("dialect_table_name", str(semantic), str(error), dialect)]
    for block in blocks:
        if block.table_name is not None and not re.fullmatch(
            r"marts\.[a-z0-9_]+", block.table_name
        ):
            failures.append(
                Refusal(
                    codes.DIALECT_TABLE_NAME,
                    f"{block.path}:{block.name}",
                    block.table_name,
                    "Semantic tables must name a served mart",
                    "Use marts.<model_name>",
                )
            )
    return failures


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dialect", required=True)
    parser.add_argument("--json", action="store_true")
    parser.add_argument(
        "--timeout-seconds",
        type=float,
        default=CHILD_TIMEOUT_SECONDS,
        help="Maximum seconds per dbt child, deps and compile included "
        f"(default: {CHILD_TIMEOUT_SECONDS:g})",
    )
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    timeout = arguments.timeout_seconds
    if not math.isfinite(timeout) or timeout <= 0:
        parser.error("--timeout-seconds must be finite and greater than zero")
    if not (FUNCTIONS / f"{arguments.dialect}.txt").is_file():
        return 0
    projects: dict[Path, None] = {}
    for path in arguments.paths:
        project = dbt_project_of(path)
        if project is None:
            parser.error(f"{path} is not in a dbt project")
        projects[project] = None
    failures = [
        failure
        for project in projects
        for failure in project_refusals(project, arguments.dialect, timeout)
    ]
    if arguments.json:
        print(json.dumps(Result(refusals=tuple(failures)).document("dbt_dialect")))
    else:
        for failure in failures:
            print(sentence(failure).replace("\n", " "))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
