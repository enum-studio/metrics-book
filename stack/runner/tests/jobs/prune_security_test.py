import hashlib
import json
import os
import shutil
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import duckdb
import psycopg
import pytest
import yaml
from jobs.jobs_support import Runs, served_net_sales, served_run, steps
from jobs.prune_forms import NAME_FORMS, SCHEMA_FORMS, form_reason, form_text
from jobs.snapshot_support import Snapshot, capture_snapshot, copy_snapshot, phase
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb
from testkit.dbt import run_dbt
from testkit.postgres import Database, container_name

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.cli import Outcome, execute
from metrics_book_runner.lock import take_build_lock
from metrics_book_runner.warehouses import Warehouse
from metrics_book_runner.warehouses import duckdb as duckdb_warehouse
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse, run_schema


@pytest.fixture(autouse=True)
def without_paid_embeddings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)


@pytest.fixture
def removed_project(
    job_project: Project, warehouse: Warehouse
) -> tuple[Project, Warehouse]:
    return job_project, warehouse


def build_without_prune(project: Project, *, fail: bool = False) -> Outcome:
    jobs = project.root / "jobs"
    jobs.mkdir(exist_ok=True)
    (jobs / "build_only.py").write_text(
        "from metrics_book_runner.jobs import find_job\n"
        "def run(context):\n"
        "    for name in ('load', 'transform', 'publish', 'catalog'):\n"
        "        find_job(name, context.project.root)(context)\n"
        + ("    raise RuntimeError('test failure before prune')\n" if fail else "")
    )
    return execute(project, "build_only", trigger="manual", arguments={})


@contextmanager
def warehouse_connection(warehouse: Warehouse) -> Iterator[Any]:
    if isinstance(warehouse, DuckdbWarehouse):
        with duckdb.connect(str(warehouse.build_path)) as connection:
            yield connection
    else:
        assert isinstance(warehouse, PostgresWarehouse)
        with psycopg.connect(warehouse.url) as connection:
            yield connection


def relations(warehouse: Warehouse) -> set[tuple[str, str]]:
    with warehouse_connection(warehouse) as connection:
        found = set(
            connection.execute(
                "select table_schema, table_name from information_schema.tables "
                "where table_schema not in ('pg_catalog', 'information_schema')"
            ).fetchall()
        )
    return found


def lake_query(warehouse: DuckdbWarehouse, sql: str) -> list[Any]:
    from warehouses.lake_support import attach

    connection = attach(warehouse, read_only=True)
    try:
        return connection.execute(sql).fetchall()  # type: ignore[no-any-return]
    finally:
        connection.close()


def mart_rows(warehouse: Warehouse, table: str) -> list[Any]:
    """A served mart's rows: from the lake on duckdb, else from the warehouse."""
    if isinstance(warehouse, DuckdbWarehouse):
        return lake_query(warehouse, f"select * from lake.{table}")
    with warehouse_connection(warehouse) as connection:
        return connection.execute(f"select * from {table}").fetchall()  # type: ignore[no-any-return]


def empty_project(project: Project) -> None:
    transform = project.root / "transform"
    for folder in (transform / "models", transform / "tests"):
        for path in folder.rglob("*"):
            if path.is_file():
                path.unlink()


def prune_detail(run_id: str) -> dict[str, Any]:
    return next(s.detail for s in steps(run_id) if s.name == "prune plan")


def drops(
    project: Project,
    *,
    schemas: tuple[str, ...] = ("raw_sample_ecommerce",),
    relations_to_drop: tuple[tuple[str, str], ...] = (("staging", "template_orders"),),
) -> None:
    from metrics_book.project.warehouse_drops import DropEntry, write_drops

    write_drops(
        project.root,
        (
            DropEntry(
                "ecommerce-review-1",
                "mb templates remove ecommerce",
                schemas,
                relations_to_drop,
            ),
        ),
    )


def test_chain_waits_then_drops_only_listed_objects(
    removed_project: tuple[Project, Warehouse],
) -> None:
    project, warehouse = removed_project
    keep_mart(project)
    before = relations(warehouse)
    unlisted = execute(project, "prune", trigger="manual", arguments={})
    assert unlisted.status == "passed", unlisted.error
    assert relations(warehouse) == before
    assert [s.detail for s in steps(unlisted.run_id) if s.kind == "prune"] == [
        {"outcome": "nothing_pending"}
    ]
    drops(project)
    with warehouse_connection(warehouse) as connection:
        connection.execute("create schema raw_unlisted")
        connection.execute("create table raw_unlisted.personal as select 73 as id")
        connection.execute("create table staging.personal as select 91 as id")
        connection.execute(
            "alter table raw_sample_ecommerce.orders add column personal integer"
        )
        connection.execute("update raw_sample_ecommerce.orders set personal=42")
    package = project.root / "pipelines/sample_ecommerce"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text(
        "import dlt\n@dlt.source\ndef source():\n return []\n"
    )
    with warehouse_connection(warehouse) as connection:
        connection.execute("create table raw_sample_ecommerce.personal (id integer)")
        connection.execute("create schema operator")
        connection.execute(
            "create view operator.personal as select * from raw_sample_ecommerce.orders"
        )
    before = relations(warehouse)
    blocked = execute(project, "prune", trigger="manual", arguments={})
    assert blocked.status == "passed", blocked.error
    assert relations(warehouse) == before
    assert {
        (e["reason"], e["object"]) for e in prune_detail(blocked.run_id)["exclusions"]
    } == {
        ("prune_installed", "raw_sample_ecommerce"),
        ("prune_unlisted_object", "raw_sample_ecommerce.personal"),
        ("prune_dependent", "operator.personal"),
    }
    shutil.rmtree(package)
    with warehouse_connection(warehouse) as connection:
        connection.execute("drop view operator.personal")
        connection.execute("drop table raw_sample_ecommerce.personal")
    before = relations(warehouse)
    model = project.root / "transform/models/staging/reader.sql"
    model.write_text("select * from missing_relation")
    broken = execute(project, "chain", trigger="manual", arguments={})
    assert broken.status == "failed"
    assert "step dbt build" in str(broken.error)
    assert before <= relations(warehouse)
    assert not any(s.kind == "prune" for s in steps(broken.run_id))
    with warehouse_connection(warehouse) as connection:
        assert connection.execute(
            "select distinct personal from raw_sample_ecommerce.orders"
        ).fetchall() == [(42,)]

    # A table reader leaves no catalog dependency to mask the SQL hold.
    model.write_text(
        "{{ config(materialized='table', schema='staging') }} "
        "select * from raw_sample_ecommerce.orders"
    )
    waiting = execute(project, "chain", trigger="manual", arguments={})
    assert waiting.status == "passed", waiting.error
    assert before <= relations(warehouse)
    plan = prune_detail(waiting.run_id)
    assert plan["exclusions"] == [
        {
            "reason": "prune_current_sql",
            "object": "raw_sample_ecommerce <- model.runner_fixture.reader",
        }
    ]
    assert plan["statements"] == []
    assert not any(s.detail.get("outcome") == "applied" for s in steps(waiting.run_id))
    # A failed DuckDB build wrote into the lake and made no generation folder, so
    # there is no run folder to keep for a reader grace and the step has no entry.
    # Postgres retires the failed build's unserved schema immediately.
    on_duckdb = isinstance(warehouse, DuckdbWarehouse)
    if on_duckdb:
        assert not (warehouse.marts / broken.run_id).exists()
    assert [
        s.detail
        for s in steps(waiting.run_id)
        if s.name == "prune published generations"
    ] == (
        []
        if on_duckdb
        else [
            {
                "outcome": "retired",
                "run_ids": [broken.run_id],
                "leased_run_ids": [],
                "waiting_run_ids": [],
                "orphan_schemas": [],
                "leased_orphan_schemas": [],
            }
        ]
    )
    if not on_duckdb:
        with warehouse_connection(warehouse) as connection:
            assert connection.execute(
                "select to_regnamespace(%s)", (run_schema(broken.run_id),)
            ).fetchone() == (None,)

    model.write_text(
        "{{ config(materialized='table', schema='staging') }} select 1 as id"
    )
    # Only run schemas rotate; the served marts name stays stable.
    before = {r for r in relations(warehouse) if not r[0].startswith("marts__")}
    # On duckdb a mart lives in the lake, not in the build database.
    if on_duckdb:
        assert mart_rows(warehouse, "marts.kept") == [(7,)]
    else:
        assert ("marts", "kept") in before
    expected_gone = {r for r in before if r[0] == "raw_sample_ecommerce"} | {
        ("staging", "template_orders")
    }
    applied = execute(project, "chain", trigger="manual", arguments={})
    assert applied.status == "passed", applied.error
    assert prune_detail(applied.run_id)["exclusions"] == []
    if not on_duckdb:
        assert ("marts", "kept") in relations(warehouse)
    assert before - relations(warehouse) == expected_gone
    assert any(s.detail.get("outcome") == "applied" for s in steps(applied.run_id))
    with warehouse_connection(warehouse) as connection:
        assert mart_rows(warehouse, "marts.kept") == [(7,)]
        assert connection.execute("select * from raw_unlisted.personal").fetchall() == [
            (73,)
        ]
        assert connection.execute("select * from staging.personal").fetchall() == [
            (91,)
        ]
        connection.execute("create schema raw_sample_ecommerce")
        connection.execute(
            "create table raw_sample_ecommerce.orders as select 42 as id"
        )
        connection.execute("create table staging.template_orders as select 57 as id")
    recreated = execute(project, "chain", trigger="manual", arguments={})
    assert recreated.status == "passed", recreated.error
    assert [
        s.detail
        for s in steps(recreated.run_id)
        if s.kind == "prune" and s.name != "prune published generations"
    ] == [{"outcome": "nothing_pending"}]
    published = [
        s.detail
        for s in steps(recreated.run_id)
        if s.name == "prune published generations"
    ]
    if on_duckdb:
        # The served generation and the one before it are kept; the failed build
        # made no folder, so no step names it, retires it or waits for it.
        assert all(
            d["outcome"] == "retained"
            and not d["run_ids"]
            and broken.run_id not in d.get("waiting_run_ids", [])
            and not d["orphan_schemas"]
            for d in published
        )
    else:
        assert published == []
    assert all(broken.run_id not in d["run_ids"] for d in published)
    assert mart_rows(warehouse, "marts.kept") == [(7,)]
    with warehouse_connection(warehouse) as connection:
        assert connection.execute(
            "select * from raw_sample_ecommerce.orders"
        ).fetchall() == [(42,)]
        assert connection.execute(
            "select * from staging.template_orders"
        ).fetchall() == [(57,)]
        assert connection.execute("select * from raw_unlisted.personal").fetchall() == [
            (73,)
        ]
        assert connection.execute("select * from staging.personal").fetchall() == [
            (91,)
        ]


def test_orphan_schema_and_reader_grace_are_reported_apart_from_run_ids(
    removed_project: tuple[Project, Warehouse],
) -> None:
    project, warehouse = removed_project
    orphan = "marts__" + "0" * 12
    postgres = isinstance(warehouse, PostgresWarehouse)
    if postgres:
        with warehouse_connection(warehouse) as connection:
            connection.execute(SQL("create schema {}").format(Identifier(orphan)))
    on_duckdb = isinstance(warehouse, DuckdbWarehouse)
    if on_duckdb:
        # A folder no publish served: its st_ctime is now, inside the grace.
        waiting = warehouse.marts / str(uuid4())
        waiting.mkdir()

    def present() -> bool:
        with warehouse_connection(warehouse) as connection:
            return bool(
                connection.execute(
                    "select 1 from pg_namespace where nspname=%s", (orphan,)
                ).fetchone()
            )

    for dry_run in (True, False):
        outcome = execute(
            project, "prune", trigger="manual", arguments={"dry_run": dry_run}
        )
        assert outcome.status == "passed", outcome.error
        details = [
            s.detail
            for s in steps(outcome.run_id)
            if s.name == "prune published generations"
        ]
        reported = [d["orphan_schemas"] for d in details if d["orphan_schemas"]]
        assert reported == ([[orphan]] if postgres else [])
        if postgres:
            assert {d["outcome"] for d in details} == {
                "planned" if dry_run else "retired"
            }
            assert present() is dry_run
        for detail in details:
            assert orphan not in detail["run_ids"]
            assert all(str(UUID(run_id)) == run_id for run_id in detail["run_ids"])
        if on_duckdb:
            assert [d["waiting_run_ids"] for d in details] == [[waiting.name]]
            assert all(waiting.name not in d["run_ids"] for d in details)
            assert [d["outcome"] for d in details] == [
                "planned" if dry_run else "retained"
            ]
            assert waiting.is_dir()
        else:
            assert all(d["waiting_run_ids"] == [] for d in details)
    if not on_duckdb:
        # Outside a run the direct dry run holds no prune locks, so it can only
        # look once the orphan schema is gone.
        assert warehouse.prune_published(dry_run=True).waiting == ()


def test_prune_leaves_the_served_run_and_its_rows(
    rollback_runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Rule 15: prune shortens rollback history, never what a reader is served.
    warehouse = rollback_runs.warehouse
    retained = {
        row[0]
        for row in rollback_runs.connection.execute(
            "select id::text from run where job='chain' "
            "order by started_at desc limit 2"
        ).fetchall()
    }
    # Without the grace, only the served list keeps the served run on duckdb.
    monkeypatch.setattr(duckdb_warehouse, "READER_GRACE_SECONDS", 0)
    # Complete the real chain prerequisite missing from the rollback snapshot.
    rollback_runs.connection.execute("select pg_advisory_unlock_all()")
    built = build_without_prune(rollback_runs.project)
    assert built.status == "passed", built.error
    rolled_back = execute(
        rollback_runs.project,
        "rollback",
        trigger="manual",
        arguments={"expected_run_id": built.run_id},
    )
    assert rolled_back.status == "passed", rolled_back.error
    run, rows = served_run(warehouse), served_net_sales(warehouse)
    assert run != built.run_id
    assert rows
    outcome = execute(rollback_runs.project, "prune", trigger="manual", arguments={})
    assert outcome.status == "passed", outcome.error
    removed = [
        run_id
        for s in steps(outcome.run_id)
        if s.name == "prune published generations"
        for run_id in s.detail["run_ids"]
    ]
    assert built.run_id in removed
    assert not retained.intersection(removed)
    assert run not in removed
    assert served_run(warehouse) == run
    assert served_net_sales(warehouse) == rows


@pytest.fixture(scope="session")
def full_template_snapshots() -> dict[tuple[str, str | None], Snapshot]:
    return {}


def lake_stand_in(root: Path) -> Callable[[], None]:
    """Makes a format 3 template project build its marts into the lake.

    The format 4 project ships this itself (task B of
    docs/specs/2026-12-09-ducklake-marts.md): marts are tables, and a mart's
    database is the lake the runner attaches. Until it lands, the runner's tests
    stand in for it with the same two changes."""
    external = "{{ 'external' if target.type == 'duckdb' else 'table' }}"
    originals: dict[Path, str] = {}
    for marts_file in (root / "transform/models").rglob("marts.yml"):
        text = marts_file.read_text()
        if external in text:
            originals[marts_file] = text
            marts_file.write_text(text.replace(external, "table"))
    macro = root / "transform/macros/generate_database_name.sql"
    macro.write_text(
        """{% macro generate_database_name(custom_database_name=none, node=none) -%}
    {%- if (
        target.type == "duckdb"
        and node is not none
        and node.resource_type == "model"
        and "marts" in node.fqn[1:-1]
    ) -%}
        lake
    {%- else -%} {{ target.database }}
    {%- endif -%}
{%- endmacro %}
"""
    )

    def restore() -> None:
        for path, text in originals.items():
            path.write_text(text)
        macro.unlink()

    return restore


def build_full_template_snapshot(
    cache_root: Path,
    job_project: Project,
    sample_end_date: str | None,
    database: Database,
    operator: psycopg.Connection,
) -> Snapshot:
    from typer.testing import CliRunner

    from metrics_book.cli import app
    from metrics_book.templates.install import install_template
    from metrics_book.templates.library import find_template, installed_templates

    (cache_root / "build").mkdir()
    (cache_root / "marts").mkdir()
    settings = dict(job_project.stack.warehouse.settings)
    kind = job_project.stack.warehouse.type
    if kind == "duckdb":
        settings["path"] = str(cache_root / "build/build.duckdb")
    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setenv("MARTS_URI", (cache_root / "marts").as_uri())
        monkeypatch.setenv("BUILD_ARTIFACTS_URI", (cache_root / "artifacts").as_uri())
        root = cache_root / "real_project"
        initialized = CliRunner().invoke(
            app, ["init", str(root), "--name", job_project.stack.name]
        )
        assert initialized.exit_code == 0, initialized.output
        import subprocess

        subprocess.run(
            ["git", "init", "--quiet", str(root)], check=True, capture_output=True
        )
        from metrics_book.project import parse_yaml

        stack = parse_yaml("stack.yml", (root / "stack.yml").read_text())
        stack["warehouse"] = {
            "type": job_project.stack.warehouse.type,
            "settings": settings,
        }
        (root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))
        from metrics_book.project import load_project

        job_project = load_project(root)
        monkeypatch.setenv("PROJECT_ROOT", str(root))
        template = find_template("ecommerce")
        install_template(job_project, template, installed_templates())
        restore_template = lake_stand_in(root)
        project_file = root / "transform/dbt_project.yml"
        configuration = parse_yaml(project_file.name, project_file.read_text())
        configuration["models"][job_project.stack.name]["templates"] = {
            "ecommerce": {
                "customers_base": {
                    "staging": {
                        "stg_customers_base__sample_ecommerce_customers": {
                            "+alias": "stg_customer_rows"
                        }
                    }
                }
            }
        }
        project_file.write_text(yaml.safe_dump(configuration, sort_keys=False))

        dependencies = run_dbt(
            "deps",
            "--project-dir",
            str(root / "transform"),
            cwd=root,
            check=False,
        )
        assert dependencies.returncode == 0, dependencies.stdout + dependencies.stderr
        monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.001")
        if sample_end_date is not None:
            monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__END_DATE", sample_end_date)
        built = execute(job_project, "chain", trigger="manual", arguments={})
        assert built.status == "passed", built.error
        # Template removal compares each file with what was installed.
        restore_template()
        template = (
            container_name()
            + "_full_"
            + hashlib.sha256(str(sample_end_date).encode()).hexdigest()[:6]
            if kind == "postgres"
            else None
        )
        return capture_snapshot(
            cache_root,
            database,
            operator,
            [built.run_id],
            template,
            include_catalog=True,
        )


@pytest.fixture
def full_template_project(
    job_project: Project,
    sample_end_date: str | None,
    database: Database,
    snapshot_operator: psycopg.Connection,
    tmp_path_factory: pytest.TempPathFactory,
    full_template_snapshots: dict[tuple[str, str | None], Snapshot],
    monkeypatch: pytest.MonkeyPatch,
) -> Project:
    from metrics_book.project import load_project, parse_yaml

    key = (job_project.stack.warehouse.type, sample_end_date)
    if key not in full_template_snapshots:
        full_template_snapshots[key] = build_full_template_snapshot(
            tmp_path_factory.mktemp("full_template"),
            job_project,
            sample_end_date,
            database,
            snapshot_operator,
        )
    snapshot = full_template_snapshots[key]
    destination = job_project.root.parent
    root = destination / "real_project"
    shutil.copytree(snapshot.root / "real_project", root)
    stack = parse_yaml("stack.yml", (root / "stack.yml").read_text())
    stack["warehouse"]["settings"] = dict(job_project.stack.warehouse.settings)
    (root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))
    project = load_project(root)
    marker = snapshot.root / "marts" / snapshot.run_id / ".publication.json"
    original_marker = marker.read_bytes()
    copy_snapshot(snapshot, project, destination, database, snapshot_operator)
    assert marker.read_bytes() == original_marker
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__SCALE", "0.001")
    if sample_end_date is not None:
        monkeypatch.setenv("SOURCES__SAMPLE_ECOMMERCE__END_DATE", sample_end_date)
    return project


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("sample_end_date", ["2026-11-08"])
def test_real_template_removal_matches_manifest_and_drops_only_listed_objects(
    job_project: Project,
    full_template_project: Project,
    warehouse: Warehouse,
    sample_end_date: str | None,
) -> None:
    from typer.testing import CliRunner

    from metrics_book.cli import app
    from metrics_book.project.warehouse_drops import load_drops
    from metrics_book_runner import artifacts
    from metrics_book_runner.jobs.prune import build_run
    from metrics_book_runner.warehouses.export import publication

    job_project = full_template_project
    root = job_project.root
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        context = Runs(connection, job_project, warehouse).start("prune")
        manifest = artifacts.read_run_manifest(
            context, build_run(context), published=True
        )
        assert not job_project.syncs
        assert isinstance(warehouse, DuckdbWarehouse)
        marker = warehouse.marts / build_run(context) / ".publication.json"
        record = json.loads(marker.read_text())
        assert record == {
            **publication(build_run(context), manifest),
            **{key: record[key] for key in ("snapshot", "exports", "files", "schema")},
        }
        assert record["exports"] == []
        # No sync reads a mart here, so no file was captured for export: every
        # served file carries an empty digest, and the record names a snapshot.
        assert type(record["snapshot"]) is int
        assert record["files"]
        assert all(
            entry["sha256"] == ""
            for entries in record["files"].values()
            for entry in entries
        )
        nodes = list(artifacts.manifest_entries(manifest))
        template_sources = [
            n
            for n in nodes
            if n.get("resource_type") == "source"
            and "template:ecommerce" in n.get("tags", [])
        ]
        # raw_records belongs to the core and holds every published record
        # type, the project's own too: the template's published types are
        # listed as its relations, never as the schema.
        expected_relations = {
            (n["schema"], n["alias"])
            for n in nodes
            if n.get("resource_type") == "model"
            and n.get("schema") in ("staging", "intermediate")
            and "template:ecommerce" in n.get("tags", [])
        } | {
            ("raw_records", n["identifier"])
            for n in template_sources
            if n["schema"] == "raw_records"
        }
        assert ("raw_records", "budget") in expected_relations
        expected_schemas = {
            schema
            for n in template_sources
            if n["schema"] != "raw_records"
            for schema in (n["schema"], f"{n['schema']}_staging")
        }
        records.finish_run(connection, context.run_id, "passed", None)
    with warehouse_connection(warehouse) as connection:
        connection.execute("create schema raw_unlisted")
        connection.execute("create table raw_unlisted.personal (id integer)")
        connection.execute("insert into raw_unlisted.personal values (73)")
        connection.execute("create table staging.personal (id integer)")
    removed = CliRunner().invoke(
        app,
        [
            "templates",
            "remove",
            "ecommerce",
            "--project",
            str(root),
        ],
    )
    assert removed.exit_code == 0, removed.output
    entries = load_drops(root)
    (entry,) = entries
    assert set(entry.schemas) == expected_schemas
    assert set(entry.relations) == expected_relations
    dependencies = run_dbt(
        "deps",
        "--project-dir",
        str(root / "transform"),
        cwd=root,
        check=False,
    )
    assert dependencies.returncode == 0, dependencies.stdout + dependencies.stderr
    before = {r for r in relations(warehouse) if r[0] != "marts"}
    after = execute(job_project, "chain", trigger="manual", arguments={})
    assert after.status == "passed", after.error
    assert prune_detail(after.run_id)["exclusions"] == []
    expected_gone = expected_relations | {r for r in before if r[0] in expected_schemas}
    assert before - relations(warehouse) == expected_gone
    with warehouse_connection(warehouse) as connection:
        assert connection.execute("select * from raw_unlisted.personal").fetchall() == [
            (73,)
        ]
    reinstalled = CliRunner().invoke(
        app, ["templates", "install", "ecommerce", "--project", str(root)]
    )
    assert reinstalled.exit_code == 0, reinstalled.output
    assert load_drops(root) == ()


def test_missing_current_manifest_waits_without_widening_the_list(
    removed_project: tuple[Project, Warehouse],
) -> None:
    project, warehouse = removed_project
    drops(project)
    before = relations(warehouse)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        saved = connection.execute(
            "select id, detail->'artifact_sha256' from run_step where kind='dbt_build'"
        ).fetchall()
        connection.execute(
            "update run_step set detail=detail-'artifact_sha256' where kind='dbt_build'"
        )
    outcome = execute(project, "prune", trigger="manual", arguments={})
    assert outcome.status == "passed", outcome.error
    assert relations(warehouse) == before
    plan = prune_detail(outcome.run_id)
    assert plan["exclusions"] == [
        {"reason": "prune_manifest", "object": "ecommerce-review-1"}
    ]
    assert plan["statements"] == []
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        for step_id, digest in saved:
            connection.execute(
                "update run_step set detail=detail || %s where id=%s",
                (Jsonb({"artifact_sha256": digest}), step_id),
            )
    retried = execute(project, "prune", trigger="manual", arguments={})
    assert retried.status == "passed", retried.error
    assert not prune_detail(retried.run_id)["exclusions"]
    assert not any(
        schema == "raw_sample_ecommerce" for schema, _ in relations(warehouse)
    )


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_apply_time_refusals_wait_and_retry(
    removed_project: tuple[Project, Warehouse], server: Database
) -> None:
    from warehouses.warehouses_support import warehouse_url

    from metrics_book.project.warehouse_drops import DropEntry, write_drops

    project, warehouse = removed_project
    failures: list[str] = []
    drops(project)
    before = {
        r
        for r in relations(warehouse)
        if r[0] == "raw_sample_ecommerce" or r == ("staging", "template_orders")
    }
    with psycopg.connect(warehouse_url(server, "postgres")) as connection:
        connection.execute(
            "create function pg_catalog.prune_apply_blocker() returns event_trigger "
            "language plpgsql as $$ begin "
            "if TG_TAG='DROP TABLE' and current_query() like "
            "'DROP TABLE IF EXISTS \"raw_sample_ecommerce\".%' "
            "and to_regtype('raw_sample_ecommerce.late_type') is null then "
            "create type raw_sample_ecommerce.late_type as enum ('a'); "
            "end if; end $$"
        )
        connection.execute(
            "create event trigger prune_apply_blocker on ddl_command_start "
            "execute function pg_catalog.prune_apply_blocker()"
        )
    try:
        with phase(failures, "late dependency"):
            result = execute(project, "prune", trigger="manual", arguments={})
            assert result.status == "passed", result.error
            assert before <= relations(warehouse)
            assert any(
                e["reason"] == "prune_apply_dependency"
                for step in steps(result.run_id)
                for e in step.detail.get("exclusions", [])
            )
    finally:
        with psycopg.connect(warehouse_url(server, "postgres")) as connection:
            connection.execute("drop event trigger prune_apply_blocker")
            connection.execute("drop function pg_catalog.prune_apply_blocker()")
    with phase(failures, "late dependency retry"):
        retried = execute(project, "prune", trigger="manual", arguments={})
        assert retried.status == "passed", retried.error
        assert ("raw_sample_ecommerce", "orders") not in relations(warehouse)

    for permission in ("lock", "drop"):
        write_drops(
            project.root,
            (DropEntry(permission, "review", (), (("staging", "not_ours"),)),),
        )
        with psycopg.connect(warehouse_url(server, "postgres")) as connection:
            connection.execute("create table staging.not_ours(id integer)")
            connection.execute("insert into staging.not_ours values (42)")
            connection.execute("alter table staging.not_ours owner to warehouse_reader")
            if permission == "drop":
                connection.execute("alter schema staging owner to postgres")
                connection.execute("grant usage on schema staging to warehouse")
                connection.execute("grant all on staging.not_ours to warehouse")
        try:
            with phase(failures, permission):
                outcome = execute(project, "prune", trigger="manual", arguments={})
                assert outcome.status == "passed", outcome.error
                with psycopg.connect(warehouse_url(server, "postgres")) as connection:
                    assert connection.execute(
                        "select * from staging.not_ours"
                    ).fetchall() == [(42,)]
                assert any(
                    e["reason"] == "prune_privilege"
                    for step in steps(outcome.run_id)
                    for e in step.detail.get("exclusions", [])
                )
            with phase(failures, permission + " retry"):
                with psycopg.connect(warehouse_url(server, "postgres")) as connection:
                    if connection.execute(
                        "select to_regclass('staging.not_ours')"
                    ).fetchone() == (None,):
                        continue
                    connection.execute(
                        "alter table staging.not_ours owner to warehouse"
                    )
                outcome = execute(project, "prune", trigger="manual", arguments={})
                assert outcome.status == "passed", outcome.error
                assert ("staging", "not_ours") not in relations(warehouse)
        finally:
            with psycopg.connect(warehouse_url(server, "postgres")) as connection:
                connection.execute("drop table if exists staging.not_ours")
                connection.execute("alter schema staging owner to warehouse")
    assert not failures, "\n".join(failures)


def test_prune_refuses_without_evidence(
    removed_project: tuple[Project, Warehouse], database: Database
) -> None:
    from jobs_support import lose_locks

    from metrics_book.project.warehouse_drops import DropEntry, DropsError, write_drops
    from metrics_book_runner.context import LockLost
    from metrics_book_runner.jobs.prune import PruneError, build_run, plan_prune

    project, warehouse = removed_project
    failures: list[str] = []
    drops(project)
    before = relations(warehouse)
    with phase(failures, "dry run"):
        outcome = execute(
            project, "prune", trigger="manual", arguments={"dry_run": True}
        )
        assert outcome.status == "passed", outcome.error
        assert relations(warehouse) == before
        plan = next(s.detail for s in steps(outcome.run_id) if s.name == "prune plan")
        assert plan["id"] == "ecommerce-review-1"
        assert (
            plan["statements"][0]
            == 'DROP VIEW IF EXISTS "staging"."template_orders" RESTRICT'
        )
        assert (
            plan["statements"][-1]
            == 'DROP SCHEMA IF EXISTS "raw_sample_ecommerce" RESTRICT'
        )
        assert all(sql.endswith(" RESTRICT") for sql in plan["statements"])
        assert not any(
            s.detail.get("outcome") == "applied" for s in steps(outcome.run_id)
        )
    for failed_job in ("chain", "load"):
        package = project.root / "pipelines/broken"
        package.mkdir()
        (package / "__init__.py").write_text("raise RuntimeError('broken load')")
        failed = execute(project, failed_job, trigger="manual", arguments={})
        outcome = execute(
            project, "prune", trigger="manual", arguments={"dry_run": True}
        )
        with phase(failures, "newer failed " + failed_job):
            assert failed.status == "failed"
            assert outcome.status == "failed"
            assert "prune_newer_failed_chain" in str(outcome.error)
            assert relations(warehouse) == before
        shutil.rmtree(package)
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute(
                "delete from run where id=any(%s::uuid[])",
                ([failed.run_id, outcome.run_id],),
            )
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        context = Runs(connection, project, warehouse).start("prune")
        build = build_run(context)
        statements = (
            (
                "update run_step set status='failed' where run_id=%s and "
                "kind='dbt_build'",
                build,
            ),
            (
                "update run_step set status='failed' where run_id=%s and "
                "kind='publish'",
                build,
            ),
            ("update catalog_sync set status='failed' where run_id=%s", build),
            (
                "update run set git_sha='ffffffffffffffffffffffffffffffffffffffff' "
                "where id=%s",
                build,
            ),
            (
                "update run set git_sha='ffffffffffffffffffffffffffffffffffffffff' "
                "where id=%s",
                context.run_id,
            ),
            (
                "update run set job='bench',trigger='bench',scale=1 where id=%s",
                context.run_id,
            ),
        )
        for statement, run_id in statements:
            with context.connection.transaction(force_rollback=True):
                context.connection.execute(statement, (run_id,))
                with (
                    phase(failures, statement),
                    pytest.raises(PruneError, match="prune_"),
                ):
                    plan_prune(context)
        with context.connection.transaction(force_rollback=True):
            context.connection.execute(
                "update run_step set name='missing_build' where kind='dbt_build'"
            )
            with (
                phase(failures, "missing build"),
                pytest.raises(PruneError, match="missing_build"),
            ):
                plan_prune(context)
        context.build_artifacts_uri += "/scratch"
        with (
            phase(failures, "benchmark artifacts"),
            pytest.raises(PruneError, match="benchmark"),
        ):
            plan_prune(context)
        context.build_artifacts_uri = context.live_build_artifacts_uri
        for name in (
            "marts",
            "serving",
            "pg_catalog",
            "information_schema",
            "main",
            'raw_x"',
            "raw_x.y",
            "../raw_x",
            "marts__0123456789ab",
            7,
        ):
            for section in ("schemas", "relations"):
                entry = {
                    "id": "hostile",
                    "reason": "review",
                    "schemas": [name] if section == "schemas" else [],
                    "relations": [{"schema": name, "name": "x"}]
                    if section == "relations"
                    else [],
                }
                (project.root / "warehouse_drops.yml").write_text(
                    yaml.safe_dump({"version": 1, "drops": [entry]})
                )
                with phase(failures, str(name) + section), pytest.raises(DropsError):
                    plan_prune(context)
        (project.root / "warehouse_drops.yml").write_text("x" * (256 * 1024 + 1))
        with (
            phase(failures, "oversized list"),
            pytest.raises(DropsError, match="256 KiB"),
        ):
            plan_prune(context)
        drops(project)
        with connection.transaction(force_rollback=True):
            connection.execute(
                "update run_step set detail=detail-'artifact_sha256' where "
                "kind='dbt_build'"
            )
            with phase(failures, "missing manifest"):
                plans = plan_prune(context)
                assert len(plans) == 1
                assert plans[0].exclusions == (
                    ("prune_manifest", "ecommerce-review-1"),
                )
                assert plans[0].statements == ()
                assert relations(warehouse) == before
        lose_locks(context)
        with phase(failures, "lost locks"), pytest.raises(LockLost):
            plan_prune(context)
        records.finish_run(connection, context.run_id, "passed", None)
    write_drops(
        project.root,
        (
            DropEntry(
                "absent",
                "review",
                ("raw_already_gone",),
                (("staging", "already_gone"),),
            ),
        ),
    )
    result = execute(project, "prune", trigger="manual", arguments={})
    with phase(failures, "absent objects"):
        assert result.status == "passed", result.error
        assert relations(warehouse) == before
        assert prune_detail(result.run_id)["statements"] == []
        assert any(s.detail.get("outcome") == "applied" for s in steps(result.run_id))
    drops(project)
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            "create function public.refuse_prune_outcome() returns trigger "
            "language plpgsql as $$ begin "
            "if new.kind='prune' and new.name='prune outcome' "
            "and new.detail->>'outcome'='applied' then "
            "raise exception 'synthetic app outcome failure'; "
            "end if; return new; end $$"
        )
        connection.execute(
            "create trigger refuse_prune_outcome before insert on run_step "
            "for each row execute function public.refuse_prune_outcome()"
        )
    try:
        result = execute(project, "chain", trigger="manual", arguments={})
    finally:
        with psycopg.connect(database.url("migrator")) as connection:
            connection.execute("drop trigger refuse_prune_outcome on run_step")
            connection.execute("drop function public.refuse_prune_outcome()")
    with phase(failures, "post commit"):
        assert result.status == "failed"
        assert result.error is not None and "prune_commit_uncertain" in result.error
        assert ("raw_sample_ecommerce", "orders") not in relations(warehouse)
        assert not any(
            s.detail.get("outcome") == "applied" for s in steps(result.run_id)
        )
    retried = execute(project, "chain", trigger="manual", arguments={})
    with phase(failures, "observe absence"):
        assert retried.status == "passed", retried.error
        assert prune_detail(retried.run_id)["statements"] == []
        assert any(s.detail.get("outcome") == "applied" for s in steps(retried.run_id))
    assert not failures, "\n".join(failures)


def keep_mart(project: Project) -> None:
    (project.root / "transform/models/marts/kept.sql").write_text(
        # A mart is a table on every warehouse; on duckdb it lands in the lake.
        "{{ config(materialized='table', schema='marts') }} select 7 as id"
    )


def test_catalog_blockers_wait_and_clear(
    removed_project: tuple[Project, Warehouse],
) -> None:
    from metrics_book.project.warehouse_drops import DropEntry, write_drops

    project, warehouse = removed_project
    failures: list[str] = []
    names = (
        "person_lookup",
        "person_dynamic",
        "person_columns",
        "person_case",
        "person_key",
        "person_nested",
        "person_unrelated",
    )
    entries = [DropEntry(name, "review", (), (("staging", name),)) for name in names]
    entries += [
        DropEntry(name, "review", (schema,), ())
        for name, schema in (
            ("installed", "raw_installed"),
            ("extra", "raw_extra"),
            ("metadata", "raw_sample_ecommerce"),
        )
    ]
    package = project.root / "pipelines/installed"
    package.mkdir()
    (package / "__init__.py").write_text(
        "import dlt\n@dlt.source\ndef source():\n return []\n"
    )
    with warehouse_connection(warehouse) as connection:
        connection.execute("drop view staging.template_orders")
        connection.execute("create schema operator")
        connection.execute("create schema raw_installed")
        connection.execute("create schema raw_extra")
        connection.execute("create table raw_extra.personal as select 42 as id")
        connection.execute(
            "alter table raw_sample_ecommerce._dlt_version rename column version "
            "to renamed_version"
        )
        for name in names:
            actual = name.upper() if name == "person_case" else name
            connection.execute(
                SQL("create table {}(id integer primary key)")
                .format(Identifier("staging", actual))
                .as_string()
            )
            connection.execute(
                SQL("insert into {} values (42)")
                .format(Identifier("staging", actual))
                .as_string()
            )
        connection.execute(
            "create table staging.child(id integer constraint person_reference "
            "references staging.person_key(id))"
        )
        connection.execute("create table operator.keep as select 42 as id")
        connection.execute(
            "create view operator.unrelated as select * from OPERATOR.KEEP"
        )
        if warehouse.type == "duckdb":
            statements: tuple[str, ...] = (
                "create view operator.catalog_lookup as select * from "
                "pragma_table_info('staging.person_lookup')",
                "create view operator.dynamic_sql as select * from "
                "pragma_storage_info('staging.person_dynamic')",
                "create view operator.column_lookup as select * from "
                "duckdb_columns() where table_name='person_columns'",
                "create view operator.nested as select unnest((select list(id) "
                "from staging.person_nested)) x",
                "create view operator.generated as select * from generate_series(1,3)",
            )
        else:
            statements = (
                "create view operator.catalog_lookup as select "
                "to_regclass('staging.person_lookup') r",
                "create view operator.dynamic_sql as select query_to_xml('select "
                "* from staging.person_dynamic', true, true, '') x",
                "create view operator.column_lookup as select "
                "to_regclass('staging.person_columns') r",
                "create view operator.nested as select (select max(id) from "
                "staging.person_nested) x",
            )
        for statement in statements:
            connection.execute(statement)
    write_drops(project.root, tuple(entries))
    before = relations(warehouse)
    waiting = execute(project, "prune", trigger="manual", arguments={})
    assert waiting.status == "passed", waiting.error
    plans = {
        s.detail["id"]: s.detail
        for s in steps(waiting.run_id)
        if s.name == "prune plan"
    }
    expected = {
        "installed": ("prune_installed", "raw_installed"),
        "extra": ("prune_unlisted_object", "raw_extra.personal"),
        "metadata": ("prune_metadata", "raw_sample_ecommerce._dlt_version"),
        "person_case": ("prune_case_mismatch", "staging.PERSON_CASE"),
        "person_lookup": ("prune_dependent", "operator.catalog_lookup"),
        "person_dynamic": ("prune_dependent", "operator.dynamic_sql"),
        "person_columns": ("prune_dependent", "operator.column_lookup"),
        "person_nested": ("prune_dependent", "operator.nested"),
    }
    if warehouse.type == "postgres":
        expected["person_key"] = (
            "prune_dependent",
            "dependency.constraint person_reference on table staging.child",
        )
    for name, (reason, target) in expected.items():
        with phase(failures, name):
            assert plans[name]["exclusions"] == [{"reason": reason, "object": target}]
            assert not plans[name]["statements"]
            assert not any(
                s.detail.get("id") == name and s.detail.get("outcome") == "applied"
                for s in steps(waiting.run_id)
            )
    with phase(failures, "foreign key"):
        assert ("staging", "person_key") in relations(warehouse)
        if warehouse.type == "duckdb":
            assert any(
                e["reason"] == "prune_apply_dependency"
                for s in steps(waiting.run_id)
                if s.detail.get("id") == "person_key"
                for e in s.detail.get("exclusions", [])
            )
    with phase(failures, "unrelated views"):
        assert plans["person_unrelated"]["exclusions"] == []
        assert before - relations(warehouse) == {("staging", "person_unrelated")}
    for name in names:
        if name == "person_unrelated":
            continue
        actual = name.upper() if name == "person_case" else name
        with (
            phase(failures, name + " rows"),
            warehouse_connection(warehouse) as connection,
        ):
            assert connection.execute(
                SQL("select * from {}")
                .format(Identifier("staging", actual))
                .as_string()
            ).fetchall() == [(42,)]
    with (
        phase(failures, "unrelated rows"),
        warehouse_connection(warehouse) as connection,
    ):
        assert connection.execute("select * from operator.unrelated").fetchall() == [
            (42,)
        ]
        if warehouse.type == "duckdb":
            assert (
                connection.execute(
                    "select count(*) from operator.generated"
                ).fetchone()[0]
                == 3
            )
    shutil.rmtree(package)
    with warehouse_connection(warehouse) as connection:
        for view in ("catalog_lookup", "dynamic_sql", "column_lookup", "nested"):
            connection.execute(
                SQL("drop view {}").format(Identifier("operator", view)).as_string()
            )
        connection.execute("drop table staging.child")
        connection.execute("drop table raw_extra.personal")
        connection.execute(
            "alter table raw_sample_ecommerce._dlt_version rename column "
            "renamed_version to version"
        )
        connection.execute('drop table staging."PERSON_CASE"')
        connection.execute("create table staging.person_case as select 42 as id")
    applied = execute(project, "prune", trigger="manual", arguments={})
    with phase(failures, "clear blockers"):
        assert applied.status == "passed", applied.error
        assert {
            s.detail["id"]
            for s in steps(applied.run_id)
            if s.detail.get("outcome") == "applied"
        } == {e.id for e in entries} - {"person_unrelated"}
        assert not {("staging", name) for name in names} & relations(warehouse)
        with warehouse_connection(warehouse) as connection:
            assert not connection.execute(
                "select schema_name from information_schema.schemata where "
                "schema_name in ('raw_installed', 'raw_extra', 'raw_sample_ecommerce')"
            ).fetchall()
    if warehouse.type == "duckdb":
        # Catalog parsing fails as a whole, so this hold must follow the other proofs.
        with warehouse_connection(warehouse) as connection:
            connection.execute("create table staging.deep_target as select 42 as id")
            expression = SQL("").join(
                [SQL("coalesce(")] * 100 + [SQL("id")] + [SQL(",0)")] * 100
            )
            connection.execute(
                SQL(
                    "create view operator.deep as select {} as id from "
                    "staging.deep_target"
                )
                .format(expression)
                .as_string()
            )
        drops(project, schemas=(), relations_to_drop=(("staging", "deep_target"),))
        waiting = execute(project, "prune", trigger="manual", arguments={})
        with phase(failures, "deep view"):
            assert waiting.status == "passed", waiting.error
            assert {
                "reason": "prune_unresolved_dependent",
                "object": "operator.deep",
            } in prune_detail(waiting.run_id)["exclusions"]
            assert ("staging", "deep_target") in relations(warehouse)
    assert not failures, "\n".join(failures)


def test_dropped_raw_schema_reloads(
    removed_project: tuple[Project, Warehouse],
) -> None:
    from metrics_book.project.warehouse_drops import DropEntry, write_drops

    project, warehouse = removed_project
    failures: list[str] = []
    package = project.root / "pipelines/reloadable"
    package.mkdir()
    source = (
        "import dlt\n@dlt.source(name='reloadable')\ndef source():\n"
        "    @dlt.resource(name='incremental_rows', write_disposition='append')\n"
        "    def incremental_rows(cursor=dlt.sources.incremental('id')):\n"
        "        yield from ({'id': 1}, {'id': 2}, {'id': 3})\n"
        "    @dlt.resource(name='replaced_rows', write_disposition='replace')\n"
        "    def replaced_rows():\n        yield from ({'id': 1}, {'id': 2})\n"
        "    return incremental_rows, replaced_rows\n"
    )
    (package / "__init__.py").write_text(source)
    loaded = execute(project, "load", trigger="manual", arguments={})
    assert loaded.status == "passed", loaded.error
    shutil.rmtree(package)
    write_drops(project.root, (DropEntry("reload", "review", ("raw_reloadable",), ()),))
    removed = execute(project, "prune", trigger="manual", arguments={})
    assert removed.status == "passed", removed.error
    assert not any(schema == "raw_reloadable" for schema, _ in relations(warehouse))
    assert any(s.detail.get("outcome") == "applied" for s in steps(removed.run_id))
    package.mkdir()
    (package / "__init__.py").write_text(source)
    restored = execute(project, "load", trigger="manual", arguments={})
    with phase(failures, "reload status"):
        assert restored.status == "passed", restored.error
    for statement, expected in (
        (
            "select id from raw_reloadable.incremental_rows order by id",
            [(1,), (2,), (3,)],
        ),
        ("select id from raw_reloadable.replaced_rows order by id", [(1,), (2,)]),
    ):
        with phase(failures, statement), warehouse_connection(warehouse) as connection:
            assert connection.execute(statement).fetchall() == expected
    assert not failures, "\n".join(failures)


def test_every_reference_form_keeps_its_target(
    removed_project: tuple[Project, Warehouse],
) -> None:
    from metrics_book.project.warehouse_drops import DropEntry, write_drops
    from metrics_book_runner import artifacts
    from metrics_book_runner.jobs.prune import build_run

    project, warehouse = removed_project
    keep_mart(project)
    write_drops(
        project.root,
        (
            DropEntry("layer", "review", (), (("staging", "person_old"),)),
            DropEntry("raw", "review", ("raw_sample_ecommerce",), ()),
        ),
    )
    with warehouse_connection(warehouse) as connection:
        connection.execute("create table staging.person_old as select 42 as id")
        connection.execute("drop view staging.template_orders")
    models = project.root / "transform/models/staging"
    table_config = "{{ config(materialized='table', schema='staging') }} "
    expected = []
    for form in sorted(NAME_FORMS):
        name = "probe_" + form
        (models / (name + ".sql")).write_text(
            table_config + form_text(form, warehouse.type)
        )
        target = (
            "raw_sample_ecommerce" if form in SCHEMA_FORMS else "staging.person_old"
        )
        expected.append((form_reason(form), target, "model.runner_fixture." + name))
    extra = {
        "literal": (
            "{% set marker = '--' %}{% if execute %}{% set c = "
            "run_query('select count(*) from raw_sample_ecommerce.orders') "
            "%}{% endif %} select 1 as id"
        ),
        "hook": (
            "{{ config(post_hook='select count(*) from "
            "raw_sample_ecommerce.orders') }} select 1 as id"
        ),
        "caller": "{{ read_old() }} select 1 as id",
        "metadata": (
            "{% if execute %}{% for name in model.config.meta %}{% set c = "
            "run_query('select count(*) from staging.' ~ name) %}{% endfor "
            "%}{% endif %} select 1 as id"
        ),
        "variable": (
            "{% if execute %}{% set c = run_query('select count(*) from "
            "staging.' ~ var('old_name')) %}{% endif %} select 1 as id"
        ),
    }
    for name, text in extra.items():
        (models / (name + ".sql")).write_text(table_config + text)
    (models / "metadata.yml").write_text(
        "version: 2\nmodels:\n  - name: metadata\n    config: {meta: "
        "{person_old: true}}\n"
    )
    (models / "reader.yml").write_text(
        "version: 2\nsources:\n  - name: personal_source\n    schema: "
        "raw_sample_ecommerce\n    tables: [{name: orders}]\n"
    )
    (project.root / "transform/macros/read_old.sql").write_text(
        "{% macro read_old() %}{% if execute %}{% set c = "
        "run_query('select count(*) from raw_sample_ecommerce.orders') "
        "%}{% endif %}{% endmacro %}"
    )
    config_path = project.root / "transform/dbt_project.yml"
    config = yaml.safe_load(config_path.read_text())
    config.update(
        {
            "vars": {"old_name": "person_old"},
            "on-run-start": ["select count(*) from staging.person_old"],
            "on-run-end": ["select count(*) from staging.person_old"],
        }
    )
    config_path.write_text(yaml.safe_dump(config))
    jobs = project.root / "jobs"
    jobs.mkdir(exist_ok=True)
    (jobs / "reader.py").write_text("SQL = 'select * from staging.person_old'\n")
    (jobs / "payload.bin").write_bytes(b"\0\xffbinary")
    unreadable = jobs / "unreadable.sql"
    unreadable.write_text("select 1")
    unreadable.chmod(0)
    try:
        outcome = execute(project, "chain", trigger="manual", arguments={})
    finally:
        unreadable.chmod(0o600)
    assert outcome.status == "passed", outcome.error
    plans = {
        s.detail["id"]: s.detail
        for s in steps(outcome.run_id)
        if s.name == "prune plan"
    }
    assert set(plans) == {"layer", "raw"}
    for plan in plans.values():
        assert not plan["statements"]
        assert plan["skipped_files"] == ["jobs/payload.bin"]
        assert {
            "reason": "prune_project_file",
            "object": "jobs/unreadable.sql",
        } in plan["exclusions"]
    for owner, target in (
        ("model.runner_fixture.literal", "raw_sample_ecommerce"),
        ("model.runner_fixture.hook", "raw_sample_ecommerce"),
        ("macro.runner_fixture.read_old", "raw_sample_ecommerce"),
        ("source.runner_fixture.personal_source.orders", "raw_sample_ecommerce"),
        ("model.runner_fixture.metadata", "staging.person_old"),
        ("transform/dbt_project.yml", "staging.person_old"),
        ("jobs/reader.py", "staging.person_old"),
    ):
        expected.append(("prune_current_sql", target, owner))
    missing = []
    for reason, target, owner in expected:
        plan = plans["raw" if target == "raw_sample_ecommerce" else "layer"]
        if {"reason": reason, "object": target + " <- " + owner} not in plan[
            "exclusions"
        ]:
            missing.append((reason, target, owner))
    assert not missing, missing
    for key, target in (
        ("raw", "raw_sample_ecommerce"),
        ("layer", "staging.person_old"),
    ):
        assert {
            "reason": "prune_unicode_identifier",
            "object": target + " <- model.runner_fixture.probe_unicode_literal",
        } in plans[key]["exclusions"]
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as connection:
        assert take_build_lock(connection, 0)
        context = Runs(connection, project, warehouse).start("prune")
        manifest = artifacts.read_run_manifest(
            context, build_run(context), published=True
        )
        records.finish_run(connection, context.run_id, "passed", None)
    node = manifest["nodes"]["model.runner_fixture.probe_compiled_only"]
    assert "person_old" not in node["raw_code"]
    assert "person_old" in node["compiled_code"]
    hook = manifest["nodes"]["model.runner_fixture.hook"]
    assert "raw_sample_ecommerce.orders" in str(hook["config"]["post-hook"])
    assert "raw_sample_ecommerce.orders" not in hook["compiled_code"]
    macro = manifest["macros"]["macro.runner_fixture.read_old"]
    assert "raw_sample_ecommerce.orders" in macro["macro_sql"]
    source = manifest["sources"]["source.runner_fixture.personal_source.orders"]
    assert source["schema"] == "raw_sample_ecommerce"
    assert ("raw_sample_ecommerce", "orders") in relations(warehouse)
    with warehouse_connection(warehouse) as connection:
        assert connection.execute("select * from staging.person_old").fetchall() == [
            (42,)
        ]


def test_near_misses_let_the_drop_apply(
    removed_project: tuple[Project, Warehouse],
) -> None:
    project, warehouse = removed_project
    keep_mart(project)
    drops(
        project,
        relations_to_drop=(
            ("staging", "template_orders"),
            ("staging", "person_old"),
            ("staging", "columns"),
        ),
    )
    with warehouse_connection(warehouse) as connection:
        connection.execute("create table staging.person_old as select 42 as id")
        connection.execute("create table staging.columns as select 42 as id")
    config_path = project.root / "transform/dbt_project.yml"
    config = yaml.safe_load(config_path.read_text())
    config["models"][config["name"]]["unused_model"] = {"+alias": "person_old"}
    config_path.write_text(yaml.safe_dump(config))
    jobs = project.root / "jobs"
    jobs.mkdir(exist_ok=True)
    (jobs / "words.py").write_text("kind = 'type'\nday = 'date'\nnewline = '\\n'\n")
    model = project.root / "transform/models/staging/reader.sql"
    model.write_text(
        "{{ config(materialized='table', schema='staging') }} {% if "
        "execute %}{% set c = run_query('select count(*) from "
        "staging.person' ~ '_old') %}{% endif %} select 1 as id -- "
        "person_old_v2 xperson_old person_old$more "
        "person_older person_old2 _person_old 2person_old $person_old "
        "raw_sample_ecommerce_v2"
    )
    outcome = execute(project, "chain", trigger="manual", arguments={})
    assert outcome.status == "passed", outcome.error
    assert prune_detail(outcome.run_id)["exclusions"] == []
    assert any(s.detail.get("outcome") == "applied" for s in steps(outcome.run_id))
    assert not (
        {("staging", name) for name in ("person_old", "columns", "template_orders")}
        & relations(warehouse)
    )
    assert not any(
        schema == "raw_sample_ecommerce" for schema, _ in relations(warehouse)
    )
    next_run = execute(project, "chain", trigger="manual", arguments={})
    assert next_run.status == "failed"
    assert "step dbt build" in str(next_run.error)
    assert {
        step.name
        for step in steps(next_run.run_id)
        if step.kind == "dbt_model" and step.status == "failed"
    } == {"model.runner_fixture.reader"}
    assert not any(s.kind == "prune" for s in steps(next_run.run_id))
