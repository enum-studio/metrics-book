"""Real dbt builds retained as worker-private, disposable project snapshots."""

import hashlib
import json
import shutil
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import duckdb
import psycopg
import pytest
import yaml
from jobs.jobs_support import FIXTURE, Runs, set_net_sales
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb
from runner_support import GIT_SHA, REPOSITORY, SECRET_NAME, SECRET_VALUE, write_project
from testkit.dbt import run_dbt
from testkit.postgres import Database, container_name
from warehouses.warehouses_support import DBT, empty_warehouse, warehouse_url

from metrics_book.project import Project, load_project
from metrics_book_runner import records
from metrics_book_runner.catalog.dbt import DOCS_STEP, generate_artifacts
from metrics_book_runner.context import JobContext, StepResult
from metrics_book_runner.jobs import publish, transform
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import load_warehouse
from metrics_book_runner.warehouses.export import publication


@contextmanager
def phase(failures: list[str], name: str) -> Iterator[None]:
    try:
        yield
    except (Exception, pytest.fail.Exception) as error:
        failures.append(name + ": " + str(error))


class SnapshotContext(JobContext):
    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        **options: Any,
    ) -> StepResult:
        result = super().run_watched_step(name, kind, argv, env, **options)
        if argv[0] == str(DBT):
            target = Path(argv[argv.index("--target-path") + 1])
            shutil.copytree(
                target, self.project.root / "transform/target", dirs_exist_ok=True
            )
        return result


def clone_database(
    connection: psycopg.Connection, destination: str, source: str
) -> None:
    # CREATE DATABASE copies data but not the template's database grants: it gives
    # the new database public CONNECT. So the source's grants are copied, which
    # keeps every role the init scripts let connect: the publisher and
    # the export reader of 03_sync_roles.sql among them.
    grants = connection.execute(
        "select coalesce(r.rolname, 'public'), a.privilege_type "
        "from pg_database d cross join lateral aclexplode(d.datacl) a "
        "left join pg_roles r on r.oid = a.grantee "
        "where d.datname = %s and a.grantee <> d.datdba",
        (source,),
    ).fetchall()
    assert grants, f"{source} has no explicit database grants to copy"
    connection.execute(
        SQL("drop database if exists {} with (force)").format(Identifier(destination))
    )
    connection.execute(
        SQL("create database {} template {} owner warehouse").format(
            Identifier(destination), Identifier(source)
        )
    )
    connection.execute(
        SQL("revoke all on database {} from public").format(Identifier(destination))
    )
    for grantee, privilege in grants:
        assert privilege in {"CONNECT", "TEMPORARY", "CREATE"}, privilege
        connection.execute(
            SQL("grant {} on database {} to {}").format(
                SQL(privilege),
                Identifier(destination),
                SQL("public") if grantee == "public" else Identifier(grantee),
            )
        )


@dataclass(frozen=True)
class Snapshot:
    root: Path
    run_id: str
    runs: list[dict[str, object]]
    steps: list[dict[str, object]]
    template: str | None
    catalog: dict[str, list[dict[str, object]]]
    published: bool = True


def prepare_pending_project(project: Project) -> None:
    package = project.root / "pipelines/sample_ecommerce"
    shutil.copytree(
        REPOSITORY / "stack/runner/tests/jobs/fixtures/pipelines/fixture_orders",
        package,
    )
    models = project.root / "transform/models/staging"
    (models / "template_orders.sql").write_text(
        "{{ config(materialized='view', schema='staging', "
        "tags=['template:ecommerce']) }} "
        "select order_id from {{ source('sample_ecommerce', 'orders') }}"
    )
    (models / "template_source.yml").write_text(
        "version: 2\nsources:\n  - name: sample_ecommerce\n"
        "    schema: raw_sample_ecommerce\n    config:\n"
        "      tags: ['template:ecommerce']\n"
        "    tables:\n      - name: orders\n"
    )


SOURCE = """import dlt
@dlt.source(name="prune_source")
def source():
    return dlt.resource([{"id": 1}], name="orders", write_disposition="append")
"""


def prepare_proven(runs: Runs) -> str:
    package = runs.project.root / "pipelines" / "prune_source"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text(SOURCE)
    context = runs.start("load")
    from metrics_book_runner.jobs import load

    load.run(context)
    warehouse = context.warehouse
    with warehouse.prune_session(write=True) as connection:
        for statement in (
            "create schema staging",
            "create schema intermediate",
            "create schema operator",
            "create view staging.old as select * from raw_prune_source.orders",
            "create view intermediate.last as select * from staging.old",
            "create table operator.keep (id integer)",
            "create table staging.keep (id integer)",
            "create schema marts__0123456789ab",
            "create table marts__0123456789ab.keep (id integer)",
        ):
            connection.execute(statement)
    records.finish_run(runs.connection, context.run_id, "passed", None)
    return context.run_id


def build_snapshot(
    root: Path, kind: str, server: Database, state: str, operator: psycopg.Connection
) -> Snapshot:
    project_root = write_project(root / "project")
    shutil.copytree(FIXTURE, project_root / "transform")
    (root / "build").mkdir()
    (root / "marts").mkdir()
    template = container_name() + "_" + state if kind == "postgres" else None
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MARTS_URI", (root / "marts").as_uri())
        patch.setenv("BUILD_ARTIFACTS_URI", (root / "artifacts").as_uri())
        patch.setenv("WAREHOUSE_DATABASE_URL", warehouse_url(server))
        patch.setenv(SECRET_NAME, SECRET_VALUE)
        patch.delenv("OPENAI_API_KEY", raising=False)
        patch.delenv("GEMINI_API_KEY", raising=False)
        settings = (
            {"path": str(root / "build/build.duckdb")} if kind == "duckdb" else {}
        )
        document = yaml.safe_load((project_root / "stack.yml").read_text())
        document["warehouse"] = {"type": kind, "settings": settings}
        (project_root / "stack.yml").write_text(yaml.safe_dump(document))
        project = load_project(project_root)
        set_net_sales(project, "1")
        if state == "proven":
            if kind == "postgres":
                empty_warehouse(warehouse_url(server))
            (root / "artifacts").mkdir()
            with psycopg.connect(server.url("jobs_rw"), autocommit=True) as connection:
                runs = Runs(
                    connection, project, load_warehouse(project.stack.warehouse)
                )
                assert take_build_lock(connection, 0)
                run_id = prepare_proven(runs)
            return capture_snapshot(
                root, server, operator, [run_id], template, published=False
            )
        if state == "removed":
            prepare_pending_project(project)
        run_dbt("deps", "--project-dir", str(project_root / "transform"))
        (project_root / "transform/dbt_packages").mkdir(exist_ok=True)
        if kind == "postgres":
            empty_warehouse(warehouse_url(server))
        with psycopg.connect(server.url("jobs_rw"), autocommit=True) as connection:
            runs = Runs(connection, project, load_warehouse(project.stack.warehouse))
            run_ids = []
            turns = 3 if state == "rollback" else 2 if state == "removed" else 1
            for turn in range(turns):
                if state == "rollback":
                    set_net_sales(project, str(turn))
                if turn and state == "removed":
                    from jobs.prune_security_test import empty_project

                    shutil.rmtree(project_root / "pipelines/sample_ecommerce")
                    empty_project(project)
                    jobs = project_root / "jobs"
                    jobs.mkdir()
                    (jobs / "build_only.py").write_text(
                        "from metrics_book_runner.jobs import find_job\n"
                        "def run(context):\n"
                        "    for name in ('load', 'transform', 'publish', 'catalog'):\n"
                        "        find_job(name, context.project.root)(context)\n"
                    )
                assert take_build_lock(connection, 0)
                original = runs.start(
                    "build_only" if turn and state == "removed" else "chain"
                )
                context = SnapshotContext(
                    connection=connection,
                    run_id=original.run_id,
                    project=project,
                    warehouse=runs.warehouse,
                    git_sha=GIT_SHA,
                    args={},
                    secret_values=original.secret_values,
                )
                if state == "removed":
                    from metrics_book_runner.jobs import load

                    load.run(context)
                transform.run(context)
                publish.run(context)
                if state == "removed":
                    from metrics_book_runner.jobs import catalog, prune

                    catalog.run(context)
                    if not turn:
                        prune.run(context)
                records.finish_run(connection, context.run_id, "passed", None)
                run_ids.append(context.run_id)
        snapshot = capture_snapshot(
            root,
            server,
            operator,
            run_ids,
            template,
            include_catalog=state == "removed",
        )
    return snapshot


def capture_snapshot(
    root: Path,
    server: Database,
    operator: psycopg.Connection,
    run_ids: list[str],
    template: str | None,
    *,
    include_catalog: bool = False,
    published: bool = True,
) -> Snapshot:
    with psycopg.connect(server.url("jobs_rw"), autocommit=True) as connection:
        saved_runs = [
            value
            for (value,) in connection.execute(
                "select row_to_json(r) from run r "
                "where id=any(%s::uuid[]) order by started_at",
                (run_ids,),
            ).fetchall()
        ]
        steps = [
            value
            for (value,) in connection.execute(
                "select row_to_json(s) from run_step s "
                "where run_id=any(%s::uuid[]) order by id",
                (run_ids,),
            ).fetchall()
        ]
        run_id = run_ids[-1]
        catalog_rows = (
            {
                table: [
                    value
                    for (value,) in connection.execute(
                        SQL("select row_to_json(t) from {} t").format(Identifier(table))
                    ).fetchall()
                ]
                for table in ("catalog_node", "catalog_edge", "catalog_sync")
            }
            if include_catalog
            else {}
        )
    with psycopg.connect(server.url("migrator")) as connection:
        connection.execute(
            "delete from catalog_sync where run_id=any(%s::uuid[])", (run_ids,)
        )
        connection.execute("delete from run where id=any(%s::uuid[])", (run_ids,))
    if template is not None:
        clone_database(operator, template, "warehouse")
    return Snapshot(root, run_id, saved_runs, steps, template, catalog_rows, published)


def rebase_lake_catalogs(source: Path, destination: Path) -> None:
    """Points the copied lake's catalog, and each generation's sealed copy of it,
    at the copy's own data folder, as a lake built there records it."""
    old = f"{(source / 'build' / 'lake').resolve()}/"
    new = f"{(destination / 'build' / 'lake').resolve()}/"
    catalogs = [
        destination / "build" / "lake" / "lake.ducklake",
        *(destination / "marts").glob("*/.lake.ducklake"),
    ]
    for catalog in catalogs:
        if not catalog.is_file():
            continue
        with duckdb.connect(str(catalog)) as connection:
            connection.execute(
                "update ducklake_metadata set value = replace(value, ?, ?) "
                "where key = 'data_path'",
                [old, new],
            )


def copy_snapshot(
    snapshot: Snapshot,
    project: Project,
    destination: Path,
    server: Database,
    operator: psycopg.Connection,
) -> None:
    for directory in ("build", "marts", "artifacts"):
        shutil.copytree(
            snapshot.root / directory, destination / directory, dirs_exist_ok=True
        )
    rebase_lake_catalogs(snapshot.root, destination)
    history = snapshot.root / "anfra_config/served.json"
    if history.exists():
        destination_history = destination / "anfra_config/served.json"
        destination_history.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        destination_history.parent.chmod(0o755)
        shutil.copy2(history, destination_history)
    if snapshot.template is not None:
        clone_database(operator, "warehouse", snapshot.template)
    # Artifacts contain run-specific paths. Each copy gets its own files and digest.
    digests = {}
    for bundle in (destination / "artifacts").glob("*.json"):
        original = json.loads(bundle.read_text())
        bundle.write_text(
            bundle.read_text().replace(str(snapshot.root), str(destination))
        )
        digests[bundle.stem] = hashlib.sha256(bundle.read_bytes()).hexdigest()
        marker = destination / "marts" / bundle.stem / ".publication.json"
        if marker.exists():
            saved = json.loads(marker.read_text())
            assert saved == {
                **publication(bundle.stem, original["manifest"]),
                **{
                    key: saved[key]
                    for key in (
                        "snapshot",
                        "exports",
                        "files",
                        "schema",
                        "served_tables",
                        # That of the original's file: the copy is read again.
                        "served_tables_state",
                    )
                    # A run published without marts has no tables.
                    if not key.startswith("served_tables") or saved["files"]
                },
            }
            manifest = json.loads(bundle.read_text())["manifest"]
            marker.write_text(
                json.dumps({**saved, **publication(bundle.stem, manifest)})
            )
    with psycopg.connect(server.url("migrator")) as connection:
        for saved_run in snapshot.runs:
            connection.execute(
                "insert into run select * from jsonb_populate_record(null::run, %s)",
                (Jsonb(saved_run),),
            )
        for step in snapshot.steps:
            value = json.loads(
                json.dumps(step).replace(str(snapshot.root), str(destination))
            )
            if value["kind"] == "dbt_build":
                value["detail"]["artifact_sha256"] = digests[value["run_id"]]
            connection.execute(
                "insert into run_step (id,run_id,name,kind,started_at,wall_ms,cpu_ms,"
                "peak_rss_bytes,rows,bytes,status,detail,log_tail) "
                "select id,run_id,name,kind,started_at,wall_ms,cpu_ms,peak_rss_bytes,"
                "rows,bytes,status,detail,log_tail "
                "from jsonb_populate_record(null::run_step, %s)",
                (Jsonb(value),),
            )
        if snapshot.catalog:
            connection.execute("truncate catalog_node cascade")
            for table, values in snapshot.catalog.items():
                columns = SQL(",").join(
                    Identifier(name)
                    for (name,) in connection.execute(
                        "select column_name from information_schema.columns "
                        "where table_schema='public' and table_name=%s "
                        "and is_generated='NEVER' order by ordinal_position",
                        (table,),
                    ).fetchall()
                )
                for value in values:
                    connection.execute(
                        SQL(
                            "insert into {} ({}) select {} "
                            "from jsonb_populate_record(null::{}, %s)"
                        ).format(
                            Identifier(table), columns, columns, Identifier(table)
                        ),
                        (Jsonb(value),),
                    )
    if not snapshot.published:
        return
    # Publishing regenerates the DuckDB catalog with paths into this copy.
    warehouse = load_warehouse(project.stack.warehouse)
    manifest = json.loads(
        (destination / "artifacts" / f"{snapshot.run_id}.json").read_text()
    )["manifest"]
    warehouse.publish(
        snapshot.run_id,
        manifest=manifest,
        empty=not manifest["nodes"],
        export_models=frozenset(sync.model for sync in project.syncs),
    )


def use_parse_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    original = JobContext.run_watched_step

    def run_watched_step(
        context: JobContext,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        **options: Any,
    ) -> StepResult:
        cache = context.project.root / "transform/target/partial_parse.msgpack"
        # Production targets are temporary. Tell real dbt where the copy's cache is.
        if argv[0] == str(DBT) and cache.exists():
            argv = [*argv, "--partial-parse-file-path", str(cache)]
        result = original(context, name, kind, argv, env, **options)
        if argv[0] == str(DBT) and "--target-path" in argv:
            target = Path(argv[argv.index("--target-path") + 1])
            if target.resolve() != cache.parent.resolve():
                shutil.copytree(target, cache.parent, dirs_exist_ok=True)
        return result

    monkeypatch.setattr(JobContext, "run_watched_step", run_watched_step)


def use_cached_docs(snapshot: Snapshot, monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book_runner.jobs import catalog

    def generate(context: JobContext, out_dir: Path) -> None:
        out_dir.mkdir(parents=True, exist_ok=True)
        destination = context.project.root.parent
        transform = context.project.root / "transform"
        inputs = {
            path.relative_to(transform).as_posix(): hashlib.sha256(
                path.read_bytes()
            ).hexdigest()
            for path in sorted(transform.rglob("*"))
            if path.is_file()
            and not {"target", "logs"}.intersection(path.relative_to(transform).parts)
        }
        inputs["served_run"] = str(context.warehouse.current_run())
        inputs["target"] = json.dumps(
            context.warehouse.dbt_target(), sort_keys=True
        ).replace(str(destination), str(snapshot.root))
        cache = (
            snapshot.root
            / "docs"
            / hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()
        )
        if not (cache / "catalog.json").exists():
            generate_artifacts(context, out_dir)
            cache.mkdir(parents=True, exist_ok=True)
            for name in ("manifest.json", "catalog.json"):
                (cache / name).write_text(
                    (out_dir / name)
                    .read_text()
                    .replace(str(destination), str(snapshot.root))
                )
            return
        for name in ("manifest.json", "catalog.json"):
            (out_dir / name).write_text(
                (cache / name).read_text().replace(str(snapshot.root), str(destination))
            )
        context.record_step(
            DOCS_STEP,
            "lineage",
            started_at=datetime.now(UTC),
            wall_ms=0,
            status="passed",
            detail={"cached": True},
        )

    monkeypatch.setattr(catalog, "generate_artifacts", generate)
