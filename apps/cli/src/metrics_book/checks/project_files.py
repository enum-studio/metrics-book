"""A project's files, read as the api and the other commands read them.

`load_project` validates stack.yml, the access files, the apps' _meta.yaml and
the terms against their schemas, and secrets.yml is validated beside them. The
api refuses to start on what it refuses, so a project that passes `mb check`
must pass it too. Each problem is printed as the loader says it: the file, the
key inside it, and the line when the YAML itself does not parse.
"""

import argparse
import json
import sys
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

import croniter
import yaml

from metrics_book.checks.changes import unborn
from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.perf.budgets import FILE as BUDGETS_FILE
from metrics_book.project import (
    APPS,
    META_FILE,
    SCHEMA_BY_FILE,
    STACK_FILE,
    TERMS,
    ProjectError,
    as_refusal,
    load_project,
    parse_yaml,
    validate,
)
from metrics_book.project.codeowners import git
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.inputs import PAGE_DIRECTORIES
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.pipelines import FILE as PIPELINE_FILE
from metrics_book.project.pipelines import (
    LAKE_STORE,
    RAW_LAKE_DATABASE,
    PipelineSettingsError,
    package_settings,
)
from metrics_book.project.schedules import maintenance_refusal, sources_refusal
from metrics_book.project.source_docs import FILE as SOURCE_DOC_FILE
from metrics_book.project.source_docs import (
    name_key,
    name_taken,
    read_source_doc,
    source_doc_problems,
    usable,
)
from metrics_book.project.source_docs import relative as source_doc_path
from metrics_book.project.syncs import load_syncs
from metrics_book.project.warehouse_drops import FILE as DROPS_FILE
from metrics_book.project.warehouse_drops import DropsError, load_drops
from metrics_book.project.warehouse_ready import build_not_ready
from metrics_book.project.warehouse_traits import warehouse_keeps_raw_lake
from metrics_book.project.writes import SCHEMAS as WRITE_SCHEMAS
from metrics_book.project.writes import read_writes
from metrics_book.record_publish import published_types
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.secrets.manifest import MANIFEST_FILE, ManifestNameError
from metrics_book.secrets.scopes import project_folder_findings
from metrics_book.secrets.stored import check_review_owner, check_stored_names


def project_of(path: Path) -> Path | None:
    """The project path is one of the files `load_project` reads of, or None."""
    if (home := project_root(path)) is not None and path != home:
        inside = path.relative_to(home)
        read = (
            inside.as_posix()
            in {
                STACK_FILE,
                MANIFEST_FILE,
                ".github/CODEOWNERS",
                BUDGETS_FILE,
                DROPS_FILE,
                "jobs/restore_test.py",
                "labels.yml",
                "access/domains.yml",
                *SCHEMA_BY_FILE,
            }
            or (
                inside.parts[0] == "pipelines"
                and len(inside.parts) == 3
                and inside.name in ("__init__.py", PIPELINE_FILE, SOURCE_DOC_FILE)
            )
            or (inside.name == META_FILE and inside.as_posix().startswith(f"{APPS}/"))
            or any(
                inside.as_posix().startswith(folder + "/")
                for folder in PAGE_DIRECTORIES
            )
            or (inside.suffix == ".md" and inside.parts[0] == TERMS)
            or (
                inside.suffix == ".yml" and inside.parent.as_posix() == "semantic/areas"
            )
            or (
                inside.suffix == ".yml"
                and len(inside.parts) == 2
                and inside.parts[0] in WRITE_SCHEMAS
            )
            or (inside.parts[0] == "secrets" and inside.name.endswith(".enc.yaml"))
        )
        return home if read else None
    return None


def pipeline_findings(home: Path) -> list[dict[str, object]]:
    path = home / "pipelines/records/__init__.py"
    if not path.is_file():
        return []
    rule = "raw_records is reserved for the core"
    return [
        {
            "file": str(path),
            "line": 1,
            "what": rule,
            "code": codes.PIPELINES_RESERVED_NAME,
            "field": "pipelines.records",
            "value": "records",
            "rule": rule,
            "suggestion": (
                "Rename the pipeline package to another name, such as record_source."
            ),
        }
    ]


def pipeline_settings_findings(home: Path) -> list[dict[str, object]]:
    """A package's pipeline.yml as the load job reads it."""
    try:
        package_settings(home)
    except PipelineSettingsError as error:
        file = home / error.refusal.field.split(":")[0]
        return [
            {"file": str(file), "line": 0, "what": str(error), **asdict(error.refusal)}
        ]
    except ProjectError as error:  # the YAML itself does not parse
        return [
            {
                "file": str(home / "pipelines"),
                "line": 0,
                "what": str(error),
                "code": codes.PIPELINES_SETTINGS_INVALID,
                "field": error.field or "pipelines",
                "value": error.value,
                "rule": str(error),
                "suggestion": "Write pipeline.yml as a YAML mapping of settings "
                "(docs/standards/pipelines.md).",
            }
        ]
    return []


def raw_lake_findings(home: Path, warehouse: str) -> list[dict[str, object]]:
    """A pipeline that loads into the raw lake, against the warehouse that holds
    it and the dbt sources that read it."""
    try:
        settings_of = package_settings(home)
    except ProjectError:
        return []  # pipeline_settings_findings reports it, once.
    in_lake = {
        f"raw_{name}": name
        for name, settings in settings_of.items()
        if settings.store == LAKE_STORE
    }
    findings: list[dict[str, object]] = []
    if not warehouse_keeps_raw_lake(warehouse):
        for name in in_lake.values():
            file = f"pipelines/{name}/{PIPELINE_FILE}"
            rule = "Only the duckdb warehouse keeps raw tables in a lake"
            findings.append(
                {
                    "file": str(home / file),
                    "line": 0,
                    "what": rule,
                    "code": codes.PIPELINES_SETTINGS_INVALID,
                    "field": f"{file}:store",
                    "value": LAKE_STORE,
                    "rule": rule,
                    "suggestion": f"Remove store from {file}.",
                }
            )
        return findings
    models = home / "transform" / "models"
    for path in sorted([*models.rglob("*.yml"), *models.rglob("*.yaml")]):
        relative = path.relative_to(home).as_posix()
        try:
            # As dbt reads it, merge keys included. dbt reports what it cannot.
            document = yaml.safe_load(path.read_text(encoding="utf-8"))
        except (yaml.YAMLError, OSError, UnicodeError, RecursionError):
            continue
        sources = document.get("sources") if isinstance(document, dict) else None
        for source in sources if isinstance(sources, list) else ():
            if not isinstance(source, dict):
                continue
            schema = str(source.get("schema", source.get("name")))
            database = source.get("database")
            # DuckDB reads a database's name in any case.
            names_lake = str(database).casefold() == RAW_LAKE_DATABASE.casefold()
            if (schema in in_lake) == (database is not None and names_lake):
                continue
            rule = (
                f"{schema} is loaded into the raw lake, so its source names the lake"
                if schema in in_lake
                else f"{schema} is not loaded into the raw lake"
            )
            findings.append(
                {
                    "file": str(path),
                    "line": 0,
                    "what": f"source {source.get('name')}: {rule}",
                    "code": codes.PIPELINES_SOURCE_DATABASE,
                    "field": f"{relative}:sources.{source.get('name')}.database",
                    "value": database,
                    "rule": rule,
                    "suggestion": f"Add `database: {RAW_LAKE_DATABASE}` to the source."
                    if schema in in_lake
                    else "Remove database from the source, or set `store: lake` in "
                    "the pipeline's pipeline.yml.",
                }
            )
    return findings


def source_doc_findings(home: Path) -> list[dict[str, object]]:
    """Each package's catalog.json as the chain's catalog step reads it."""
    if (home / "access/anonymous.yml").is_file():
        # The open demo shows the words shipped with its sample data instead.
        return []
    packages = [
        path.parent.name for path in sorted((home / "pipelines").glob("*/__init__.py"))
    ]
    try:
        if published_types(home):
            packages.append("records")
    except ProjectError:
        pass  # load_project refuses the records file under its own code.
    findings: list[dict[str, object]] = []
    named: dict[str, str] = {}
    for package in packages:
        file = str(home / source_doc_path(package))
        try:
            doc = read_source_doc(home, package)
            problems = [] if doc is None else source_doc_problems(doc)
        except ProjectError as error:
            findings.append(
                {
                    "file": file,
                    "line": 0,
                    "what": str(error),
                    "code": codes.PIPELINES_CATALOG_INVALID,
                    "field": error.field,
                    "value": error.value,
                    "rule": str(error),
                    "suggestion": error.suggestion,
                }
            )
            continue
        name = usable(doc, problems).get("name")
        if isinstance(name, str):
            first = named.setdefault(name_key(name), package)
            if first != package:
                problems.append(name_taken(name, first))
        for problem in problems:
            field = f"{source_doc_path(package)}:{problem.field}"
            findings.append(
                {
                    "file": file,
                    "line": 0,
                    "what": f"{field}: {problem.rule}; it is {problem.value}",
                    "code": codes.PIPELINES_CATALOG_INVALID,
                    "field": field,
                    "value": problem.value,
                    "rule": problem.rule,
                    "suggestion": problem.suggestion,
                    **({} if problem.shown is None else {"severity": "warning"}),
                }
            )
    return findings


def record_publish_findings(home: Path) -> list[dict[str, object]]:
    if not any((parent / ".git").exists() for parent in (home, *home.parents)):
        return []
    if unborn(lambda *arguments: git(home, *arguments).decode(), RefusalError):
        # No commit yet, as mb init leaves a project when Git has no identity
        # to commit as: nothing was ever published.
        return []
    prefix = git(home, "rev-parse", "--show-prefix").decode().strip()
    folder = prefix + "records/"
    published: set[str] = set()
    for revision in (
        git(home, "log", "--format=%H", "--", f":(top){folder}").decode().splitlines()
    ):
        for path in (
            git(
                home,
                "ls-tree",
                "--full-tree",
                "-r",
                "--name-only",
                revision,
                "--",
                folder,
            )
            .decode()
            .splitlines()
        ):
            relative = Path(path).relative_to(folder)
            if (
                relative.parent != Path(".")
                or relative.suffix != ".yml"
                or relative.stem in published
            ):
                continue
            document = parse_yaml(
                path, git(home, "show", f"{revision}:{path}").decode()
            )
            if isinstance(document, dict) and document.get("publish") is True:
                published.add(relative.stem)
    active = {
        definition.name
        for definition in read_writes(home, "records")
        if definition.document.get("publish") is True
    }
    drops = load_drops(home)
    reviewed = {
        name
        for entry in drops
        for schema, name in entry.relations
        if schema == "raw_records"
    }
    if any("raw_records" in entry.schemas for entry in drops) and not active:
        reviewed |= published
    return [
        {
            "file": str(home / "records" / f"{name}.yml"),
            "line": 1,
            "what": "Previously published records need a reviewed warehouse drop",
            "code": codes.RECORDS_DROP_REQUIRED,
            "field": f"records.{name}.publish",
            "value": f"raw_records.{name}",
            "rule": (
                "A disabled or removed published type must name its retained table "
                "in warehouse_drops.yml"
            ),
            "suggestion": (
                f"Add warehouse_drops.yml entry records_{name} with schemas: [], "
                f"relations: [{{schema: raw_records, name: {name}}}] "
                "and a reason before retiring publication."
            ),
        }
        for name in sorted(published - active - reviewed)
    ]


def _notifications_in_invalid_stack(home: Path) -> bool:
    # The caller is already refusing the stack. An unrelated validation error
    # should not make a project with no enabled notifications look outbound.
    stack = parse_yaml(STACK_FILE, (home / STACK_FILE).read_text(newline=""))
    if not isinstance(stack, dict):
        return True
    notifications = stack.get("notifications", {})
    validate(STACK_FILE, notifications, "stack", path=("properties", "notifications"))
    return any(
        notifications.get(channel) is True for channel in NOTIFICATION_SECRET_NAMES
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.project_files", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    paths: list[Path] = parser.parse_args(argv).paths

    failed = False
    for home in dict.fromkeys(home for path in paths if (home := project_of(path))):
        for pipeline_finding in [
            *pipeline_findings(home),
            *pipeline_settings_findings(home),
            *source_doc_findings(home),
        ]:
            failed |= pipeline_finding.get("severity") != "warning"
            print(json.dumps(pipeline_finding))
        project = None
        reported = ""
        try:
            project = load_project(home)
            load_drops(home, check_live=True)
            for record_finding in [
                *raw_lake_findings(home, project.stack.warehouse.type),
                *record_publish_findings(home),
            ]:
                failed = True
                print(json.dumps(record_finding))
            if (home / "jobs/restore_test.py").exists():
                failed = True
                print(
                    json.dumps(
                        {
                            "file": str(home / "jobs/restore_test.py"),
                            "code": "restore_job_reserved",
                            "field": "jobs/restore_test.py",
                            "value": None,
                            "rule": "restore_test is an isolated core job",
                            "suggestion": "Remove jobs/restore_test.py; "
                            "request the core restore test instead.",
                        }
                    )
                )
            if not_ready := build_not_ready(project.stack.warehouse.type):
                failed = True
                print(json.dumps({"file": str(home / STACK_FILE), **asdict(not_ready)}))
            for index, schedule in enumerate(project.stack.schedules):
                if refusal := (
                    maintenance_refusal(schedule, index)
                    or sources_refusal(schedule, index, home)
                ):
                    failed = True
                    print(json.dumps({"file": str(home / STACK_FILE), **refusal}))
                try:
                    next(
                        croniter.croniter(
                            schedule.cron,
                            datetime.now(UTC),
                            day_or=True,
                            ret_type=datetime,
                        )
                    )
                except croniter.CroniterError as error:
                    raise ProjectError(
                        f"stack.yml: schedules[{index}].cron cannot schedule "
                        f"({type(error).__name__}); "
                        "use a recurring five-field UTC cron",
                        field=f"stack.yml:schedules[{index}].cron",
                        value="invalid cron",
                        suggestion="Use a recurring five-field UTC cron.",
                    ) from error
        except DropsError as error:
            failed = True
            print(
                json.dumps(
                    {
                        "file": str(home / DROPS_FILE),
                        "line": 0,
                        "what": str(error),
                        **asdict(error.refusal),
                    }
                )
            )
        except (ProjectError, OSError) as error:
            failed = True
            try:
                enabled = (
                    bool(project.syncs if project else load_syncs(home))
                    or has_connection_actions(home)
                    or (
                        _notifications_in_invalid_stack(home)
                        if project is None
                        else any(
                            project.stack.notifications.get(channel) is True
                            for channel in NOTIFICATION_SECRET_NAMES
                        )
                    )
                )
            except (ProjectError, OSError):
                # Malformed or unsafe definitions still need a structured refusal.
                enabled = True
            if not enabled:
                where = "" if home == Path() else f"{home.as_posix()}/"
                print(f"{where}{error}")
                continue
            # With the outbound lane on, also report the secrets findings below.
            print_sync_refusals(home, error)
            reported = str(error)
        try:
            try:
                manifest = load_manifest(home)
                if project is not None:
                    for channel, name in NOTIFICATION_SECRET_NAMES.items():
                        if project.stack.notifications.get(channel) is True and not any(
                            secret.name == name for secret in manifest.secrets
                        ):
                            failed = True
                            print(
                                json.dumps(
                                    {
                                        "file": str(home / MANIFEST_FILE),
                                        "line": 0,
                                        "what": (
                                            "Enabled notification channel "
                                            "needs its secret name"
                                        ),
                                        "code": codes.NOTIFICATIONS_SECRET_MISSING,
                                        "field": f"notifications.{channel}",
                                        "value": name,
                                        "rule": (
                                            "Enabled channels declare their "
                                            "fixed credential in secrets.yml"
                                        ),
                                        "suggestion": (
                                            f"Declare {name} with "
                                            "used_by: [jobs] in secrets.yml."
                                        ),
                                    }
                                )
                            )
            except ProjectError as error:
                # Only syncs.yml raises here, read for a sync destination's names.
                failed = True
                if str(error) != reported:
                    print_sync_refusals(home, error)
            else:
                for finding in (
                    project_folder_findings(project) if project is not None else []
                ):
                    failed = True
                    print(
                        json.dumps(
                            {
                                "file": str(home / MANIFEST_FILE),
                                "code": codes.SECRETS_REFUSED,
                                **finding,
                            }
                        )
                    )
                if project is not None:
                    check_stored_names(project)
            check_review_owner(home)
        except RefusalError as error:
            failed = True
            for stored in error.refusals:
                print(json.dumps(asdict(stored)))
        except ManifestNameError as error:
            failed = True
            print(
                json.dumps(
                    {
                        "file": str(home / MANIFEST_FILE),
                        "line": 0,
                        "what": str(error),
                        **asdict(error.refusal),
                    }
                )
            )
        except SecretsError as error:
            # Names the file and the item and field already, and never a value.
            failed = True
            print(error)
    return 1 if failed else 0


def print_sync_refusals(home: Path, error: ProjectError | OSError) -> None:
    for sync_refusal in as_refusal(error).refusals:
        source = home / sync_refusal.field.split(":")[0]
        if not source.exists() and not source.is_symlink():
            source = home
        print(json.dumps({"file": str(source), **asdict(sync_refusal)}))


register(
    Check(
        "project_files",
        "project",
        words("{python} -m metrics_book.checks.project_files {files}"),
        lambda path: project_of(path) is not None,
    )
)


if __name__ == "__main__":
    sys.exit(main())
