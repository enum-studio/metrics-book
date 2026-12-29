"""dbt-project-evaluator over the project: build its models, report what it finds.

Its tests warn by default and fail only where a project sets their severity to
error, so a broken rule is read from the run's results, not from the exit code.
Each row of a rule's table is one finding.
"""

import json
from collections import defaultdict
from pathlib import Path

import duckdb

from metrics_book import duckdb_open
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.harness import Harness, HarnessError
from metrics_book.dbt_rules.projects import conventions_root
from metrics_book.dbt_rules.rules import (
    Document,
    Failure,
    _folder_layer,
    _is_default,
    _model_folders,
    own_models,
)

EVALUATOR_PACKAGE = "dbt_project_evaluator"
# 1.4.1 is the last release that runs on dbt-core 1.x (docs/standards/sql.md); the
# packages.yml that mb init writes pins the same version.
EVALUATOR_VERSION = "1.4.1"
# The rule wants a staging model in models/staging/<source>/, and our layout is
# models/<package>/<layer>/ (docs/standards/sql.md, Packages), which rules.py checks
# instead. Excluding the model leaves out the test attached to it as well.
LEFT_OUT_RULE = "fct_model_directories"
# The rules read their exceptions from this seed: the project's own, which mb init
# writes, or the package's empty one in a project without it.
EXCEPTIONS_SEED = "dbt_project_evaluator_exceptions"
FINDING_STATUSES = frozenset({"warn", "fail", "error"})
# A rule that fails for a whole project lists a row for each of its models.
ROWS_SHOWN_PER_RULE = 20
# The manifest's sections whose resources a finding can name, each defined in a file.
RESOURCE_SECTIONS = (
    "nodes",
    "sources",
    "exposures",
    "metrics",
    "semantic_models",
    "saved_queries",
    "unit_tests",
)
# Where dbt installs a package. A local package is a link to the package's folder.
PACKAGES_FOLDER = "dbt_packages"

# A resource's name to its files, each as (the path the evaluator reports, the path
# from the project's root).
Files = dict[str, list[tuple[str, str]]]


def evaluator_failures(
    harness: Harness,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
) -> list[Failure]:
    """What the evaluator finds in the project, built on the harness's DuckDB.

    The evaluator is mb check's, not a template's, and dbt runs only a package the
    project's packages.yml lists. A project with no models has nothing to evaluate,
    and one with models and no evaluator is told to add it.
    """
    harness.dbt("parse")
    parsed = json.loads((harness.target / "manifest.json").read_text())["nodes"]
    packages_of_models = {
        node["package_name"]
        for node in parsed.values()
        if node["resource_type"] == "model"
    }
    if not packages_of_models - {EVALUATOR_PACKAGE}:
        return []
    if EVALUATOR_PACKAGE not in packages_of_models:
        return [
            Failure(
                (root / "packages.yml").as_posix(),
                EVALUATOR_PACKAGE,
                f"lists no dbt-labs/{EVALUATOR_PACKAGE}; add it at "
                f"{EVALUATOR_VERSION}, the version mb check runs",
            )
        ]
    left_out = [LEFT_OUT_RULE]
    completed = harness.dbt(
        "build",
        "--select",
        f"package:{EVALUATOR_PACKAGE}",
        EXCEPTIONS_SEED,
        "--exclude",
        *left_out,
        check=False,
    )
    results_file = harness.target / "run_results.json"
    if not results_file.is_file():
        raise HarnessError.failed("dbt build", completed.stdout)
    results = json.loads(results_file.read_text())["results"]
    # dbt succeeds with no results when the selected rules have all been excluded.
    if not results and completed.returncode == 0:
        return []
    manifest = json.loads((harness.target / "manifest.json").read_text())
    nodes = manifest["nodes"]
    files = _files(manifest, harness.project, root)
    ignored_naming = frozenset(
        node["name"]
        for node in own_models(manifest)
        if not _is_default(node, root, conventions_root(root), default_style)
        and (
            node["name"] in excepted_models
            or (
                (layer := _folder_layer(_model_folders(node)[1])) is not None
                and conventions.model_prefixes[layer] != DEFAULTS.model_prefixes[layer]
            )
        )
    )

    failures: list[Failure] = []
    with duckdb_open.connect(str(harness.database), read_only=True) as connection:
        for result in results:
            if result["status"] not in FINDING_STATUSES:
                continue
            node = nodes[result["unique_id"]]
            rule = nodes.get(node.get("attached_node"))
            if result["status"] == "error" or rule is None:
                message = " ".join(str(result["message"]).split())
                failures.append(Failure(root.as_posix(), node["name"], message))
            else:
                failures.extend(
                    _findings(
                        connection,
                        rule,
                        result["failures"],
                        root,
                        files,
                        manifest,
                        ignored_naming,
                    )
                )
    if (
        completed.returncode != 0
        and not failures
        and not any(result["status"] == "fail" for result in results)
    ):
        raise HarnessError.failed("dbt build", completed.stdout)
    return failures


def _files(manifest: Document, project: Path, root: Path) -> Files:
    """Where each resource the evaluator can name is defined.

    The evaluator reports a file relative to the package that holds it, which for a
    package in dbt_packages/ is not a path from the project's root.
    """
    own = manifest["metadata"]["project_name"]
    resources = [
        resource
        for section in RESOURCE_SECTIONS
        for resource in manifest[section].values()
    ]
    folders = {
        package: project
        if package == own
        else (project / PACKAGES_FOLDER / package).resolve()
        for package in {resource["package_name"] for resource in resources}
    }
    files: Files = defaultdict(list)
    for resource in resources:
        reported = resource["original_file_path"]
        name = resource["name"]
        if resource["resource_type"] == "source":
            name = f"{resource['source_name']}.{name}"
        in_project = (folders[resource["package_name"]] / reported).relative_to(
            project, walk_up=True
        )
        files[name].append((reported, (root / in_project).as_posix()))
    return files


def _findings(
    connection: duckdb.DuckDBPyConnection,
    rule: Document,
    count: int,
    root: Path,
    files: Files,
    manifest: Document,
    ignored_naming: frozenset[str],
) -> list[Failure]:
    from metrics_book.dbt_rules.contracts import contract_models, fillers

    # fct_staging_dependent_on_staging forbids the intentional contract/filler
    # chain; fct_root_models forbids empty contracts and literal-row fillers.
    left_out = set(contract_models(manifest))
    if rule["name"] in {"fct_staging_dependent_on_staging", "fct_root_models"}:
        left_out.update(fillers(manifest))
        parameters = [rule["relation_name"], sorted(left_out)]
        (total,) = connection.execute(
            "select count(*) from query_table(?) "
            "where child is null or child not in (select unnest(?))",
            parameters,
        ).fetchall()
        count = total[0]
        cursor = connection.execute(
            "select * from query_table(?) "
            "where child is null or child not in (select unnest(?)) limit ?",
            [*parameters, ROWS_SHOWN_PER_RULE],
        )
    elif rule["name"] == "fct_model_naming_conventions":
        parameters = [rule["relation_name"], sorted(ignored_naming)]
        (total,) = connection.execute(
            "select count(*) from query_table(?) "
            "where resource_name is null or resource_name not in (select unnest(?))",
            parameters,
        ).fetchall()
        count = total[0]
        cursor = connection.execute(
            "select * from query_table(?) "
            "where resource_name is null or resource_name not in (select unnest(?)) "
            "limit ?",
            [*parameters, ROWS_SHOWN_PER_RULE],
        )
    else:
        cursor = connection.execute(
            "select * from query_table(?) limit ?",
            [rule["relation_name"], ROWS_SHOWN_PER_RULE],
        )
    columns = [column[0] for column in cursor.description]
    what_it_finds = " ".join(rule["description"].split())
    failures = []
    for values in cursor.fetchall():
        row = {
            column: value
            for column, value in zip(columns, values, strict=True)
            if value is not None
        }
        reported = str(row.pop("current_file_path", ""))
        named = row.pop("resource_name", None) or row.pop("parent", None)
        # A rule about the whole project names no resource, and a name the manifest
        # does not hold keeps the path the evaluator gave.
        found = [
            file
            for original, file in files.get(str(named), [])
            if not reported or original == reported
        ]
        file = found[0] if len(found) == 1 else (root / reported).as_posix()
        details = ", ".join(f"{column}={value}" for column, value in row.items())
        failures.append(
            Failure(
                file,
                str(named or rule["name"]),
                f"{rule['name']}: {what_it_finds}"
                + (f" ({details})" if details else ""),
            )
        )
    if count > ROWS_SHOWN_PER_RULE:
        failures.append(
            Failure(
                root.as_posix(),
                rule["name"],
                f"{count - ROWS_SHOWN_PER_RULE} more rows than the "
                f"{ROWS_SHOWN_PER_RULE} shown",
            )
        )
    return failures
