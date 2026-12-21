import json
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
import testkit
import yaml
from docker_test_support import record_resource
from templates_support import run_templates, snapshot

from metrics_book.checks.project_files import main
from metrics_book.project import FORMAT, load_project


@pytest.fixture(scope="module")
def sample_drop_server(docker_engine: None) -> Iterator[tuple[str, str]]:
    from uuid import uuid4

    from testkit.postgres import Database, docker, start_database

    repository = Path(__file__).resolve().parents[4]
    name = f"mb_{repository.name}_sample_drop_{uuid4().hex}"
    record_resource("container", name)
    database = start_database(name=name, pids_limit=512, init=True, memory="512m")
    try:
        assert (
            docker(
                "inspect",
                "--format",
                "{{.HostConfig.PidsLimit}} {{.HostConfig.Init}} {{.HostConfig.Memory}}",
                name,
            )
            == "512 true 536870912"
        )
        # The data directory is a tmpfs, so its write-ahead log counts toward the
        # memory limit. At the default 1GB the log grows with each case that shares
        # the server, which can take it past the limit.
        operator = ("exec", name, "psql", "-U", "postgres", "-Atc")
        docker(*operator, "alter system set max_wal_size = '64MB'")
        docker(*operator, "select pg_reload_conf()")
        deadline = time.monotonic() + 30
        while docker(*operator, "show max_wal_size") != "64MB":
            assert time.monotonic() < deadline, "Postgres kept its default log size"
            time.sleep(0.1)
        yield (
            Database(name, database.port, dbname="warehouse").url("warehouse"),
            database.url("jobs_rw"),
        )
    finally:
        docker("rm", "--force", "--volumes", name)
        assert not docker("ps", "--all", "--quiet", "--filter", f"name=^{name}$")


def test_drop_project_has_no_unrelated_findings(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "legacy")
    owners = (root / ".github/CODEOWNERS").read_text()
    assert "# Replace @your-github-handle before these rules mean anything." in owners
    assert "/access/ @test-operator\n" in owners
    assert main([str(root / "stack.yml")]) == 0
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize("backend", ["duckdb", "postgres"])
@pytest.mark.parametrize("sample_only", [False, True])
@pytest.mark.parametrize("staging_exists", [False, True])
def test_template_drop_removes_both_dlt_datasets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sample_drop_server: tuple[str, str],
    backend: str,
    sample_only: bool,
    staging_exists: bool,
) -> None:
    import importlib

    monkeypatch.setenv("RUNTIME__DLTHUB_TELEMETRY", "false")

    import dlt
    import psycopg

    from metrics_book.project.warehouse_drops import load_drops
    from metrics_book.record_publish import published_types
    from metrics_book_runner.lock import take_build_lock
    from metrics_book_runner.records import start_run
    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
    from metrics_book_runner.warehouses.postgres import PostgresWarehouse

    root = testkit.project(tmp_path / "loaded")
    warehouse_url, app_url = sample_drop_server
    assert run_templates("install", root).exit_code == 0
    monkeypatch.syspath_prepend(str(root / "pipelines"))
    source = importlib.import_module("sample_ecommerce").source
    warehouse = (
        DuckdbWarehouse(build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts")
        if backend == "duckdb"
        else PostgresWarehouse(url=warehouse_url)
    )
    pipeline = dlt.pipeline(
        pipeline_name="sample_ecommerce",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    # The sample merged before 0.5.27, and a project that loaded it then still
    # holds the staging dataset that merge left; the drop must remove it too.
    # The sample replaces now, which leaves no staging dataset of its own: the
    # staging_exists=False cases stand for a project that only ever replaced.
    loaded = source(seed=42, scale=0.01, end_date="2026-10-24")
    for resource in loaded.resources.values():
        resource.apply_hints(write_disposition="merge")
    pipeline.run(loaded).raise_on_failed_jobs()
    # The published budget record type's table, as the load job writes it.
    # Postgres cases share a server; dlt would trust an earlier case's schema.
    with warehouse.prune_session(write=True) as connection:
        connection.execute("drop schema if exists raw_records cascade")
    dlt.pipeline(
        pipeline_name="records",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_records",
        pipelines_dir=str(tmp_path / "dlt"),
    ).run(
        [{"_record_id": "r1", "_entity_key": "k1", "amount": 1}], table_name="budget"
    ).raise_on_failed_jobs()
    with warehouse.prune_session(write=True) as connection:
        schemas = {
            r[0]
            for r in connection.execute(
                "select schema_name from information_schema.schemata"
            ).fetchall()
        }
        assert {"raw_sample_ecommerce", "raw_sample_ecommerce_staging"} <= schemas
        staging_names = {
            row[0]
            for row in connection.execute(
                "select table_name from information_schema.tables "
                "where table_schema = 'raw_sample_ecommerce_staging'"
            ).fetchall()
        }
        assert staging_names == {
            "_dlt_version",
            "ad_spend",
            "budget",
            "complaints",
            "customers",
            "fulfillments",
            "inventory_snapshots",
            "order_lines",
            "orders",
            "products",
            "rates",
            "refunds",
            "returns",
            "stock_receipts",
            "store_visits",
            "variants",
            "web_sessions",
        }
        staging_tables = len(staging_names)
        if not staging_exists:
            connection.execute("drop schema raw_sample_ecommerce_staging cascade")
    result = run_templates("remove", root, *(["--sample-only"] if sample_only else []))
    assert result.exit_code == 0, result.output
    (entry,) = load_drops(root)
    assert entry.schemas == ("raw_sample_ecommerce", "raw_sample_ecommerce_staging")
    drops_budget = ("raw_records", "budget") in entry.relations
    assert drops_budget or sample_only
    published = tuple(sorted(published_types(root)))
    assert ("budget" in published) is not drops_budget
    manifest: dict[str, object] = {"nodes": {}, "sources": {}, "macros": {}}
    with psycopg.connect(app_url, autocommit=True) as lock:
        assert take_build_lock(lock, 0)
        run_id = start_run(lock, job="chain", trigger="manual", git_sha="0" * 40)
        warehouse.bind_run(lock, run_id)
        # Without the project's published record types the planner cannot
        # prove raw_records.budget is retired, so it refuses the whole drop.
        unproven = warehouse.plan_prune(entry, manifest, frozenset())
        assert unproven.exclusions == (
            (("prune_manifest", "raw_records"),) if drops_budget else ()
        )
        if drops_budget:
            assert unproven.statements == ()
        # The prune job supplies them from the project, as here.
        plan = warehouse.plan_prune(
            entry, {**manifest, "published_record_types": published}, frozenset()
        )
        assert plan.exclusions == ()
        assert len(
            [s for s in plan.statements if '"raw_sample_ecommerce_staging"' in s]
        ) == (staging_tables + 1 if staging_exists else 0)
        record_drops = [s for s in plan.statements if '"raw_records"' in s]
        assert len(record_drops) == int(drops_budget)
        assert all('"budget"' in s for s in record_drops)
        warehouse.apply_prune(plan)
    with warehouse.prune_session(write=False) as connection:
        assert (
            connection.execute(
                "select schema_name from information_schema.schemata "
                "where schema_name in "
                "('raw_sample_ecommerce', 'raw_sample_ecommerce_staging')"
            ).fetchall()
            == []
        )
        record_tables = {
            row[0]
            for row in connection.execute(
                "select table_name from information_schema.tables "
                "where table_schema = 'raw_records'"
            ).fetchall()
        }
        # Only the retired type's table goes; dlt's own tables stay.
        assert ("budget" in record_tables) is not drops_budget
        assert "_dlt_loads" in record_tables


@pytest.mark.parametrize(
    "name",
    [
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
    ],
)
def test_hostile_drop_list_is_refused_by_project_check(
    tmp_path: Path, name: object, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "legacy")
    assert load_project(root).stack.format == FORMAT
    path = root / "warehouse_drops.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "drops": [
                    {"id": "x", "reason": "review", "schemas": [name], "relations": []}
                ],
            }
        )
    )
    assert main([str(path)]) == 1
    refusal = json.loads(capsys.readouterr().out)
    assert refusal["code"] == "warehouse_drops.invalid"
    assert all(key in refusal for key in ("field", "value", "rule", "suggestion"))


def test_remove_writes_reviewed_list_and_reinstall_cancels_it(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    before = snapshot(root)
    preview = run_templates("remove", root, "--dry-run", "--json")
    assert preview.exit_code == 0, preview.output
    assert "warehouse_drops.yml" in preview.stdout
    assert snapshot(root) == before
    removed = run_templates("remove", root)
    assert removed.exit_code == 0, removed.output
    document = yaml.safe_load((root / "warehouse_drops.yml").read_text())
    assert len(document["drops"]) == 1
    entry = document["drops"][0]
    assert entry["reason"] == "mb templates remove ecommerce"
    assert entry["schemas"] == ["raw_sample_ecommerce", "raw_sample_ecommerce_staging"]
    assert entry["relations"]
    # Model relations, and the table of the one published record type.
    assert [r for r in entry["relations"] if r["schema"] == "raw_records"] == [
        {"schema": "raw_records", "name": "budget"}
    ]
    assert all(
        r["schema"] in ("staging", "intermediate")
        for r in entry["relations"]
        if r["schema"] != "raw_records"
    )
    assert load_project(root).stack.format == FORMAT
    assert run_templates("install", root).exit_code == 0
    assert not (root / "warehouse_drops.yml").exists()


def test_keep_data_writes_no_entry(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    removed = run_templates("remove", root, "--keep-data")
    assert removed.exit_code == 0, removed.output
    assert not (root / "warehouse_drops.yml").exists()


@pytest.mark.parametrize("case", ["oversized", "duplicate", "installed", "model"])
def test_unsafe_drop_list_is_refused(
    tmp_path: Path, case: str, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "legacy")
    entry: dict[str, object] = {
        "id": "x",
        "reason": "review",
        "schemas": ["raw_orders"],
        "relations": [],
    }
    entries = [entry, entry] if case == "duplicate" else [entry]
    if case == "installed":
        package = root / "pipelines/orders"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("")
    if case == "model":
        models = root / "transform/models/staging"
        models.mkdir(parents=True)
        (models / "keep.sql").write_text("select 1")
        entry["schemas"] = []
        entry["relations"] = [{"schema": "staging", "name": "keep"}]
    path = root / "warehouse_drops.yml"
    path.write_text(
        "x" * (256 * 1024 + 1)
        if case == "oversized"
        else yaml.safe_dump({"version": 1, "drops": entries})
    )
    assert main([str(path)]) == 1
    refusal = json.loads(capsys.readouterr().out)
    assert refusal["code"] == "warehouse_drops.invalid"
    if case == "oversized":
        assert refusal["value"] == 256 * 1024 + 1
        assert "256 KiB" in refusal["rule"]


@pytest.mark.parametrize("name", ['x"', "x.y", "../x", 7])
def test_relation_identifier_is_refused(
    tmp_path: Path, name: object, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "legacy")
    path = root / "warehouse_drops.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "drops": [
                    {
                        "id": "x",
                        "reason": "review",
                        "schemas": [],
                        "relations": [{"schema": "staging", "name": name}],
                    }
                ],
            }
        )
    )
    assert main([str(path)]) == 1
    assert json.loads(capsys.readouterr().out)["code"] == "warehouse_drops.invalid"


def test_remove_preserves_shared_pipeline_and_copied_model(tmp_path: Path) -> None:
    from metrics_book.templates.lock import Installed, read_lock, write_lock

    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    installed = read_lock(root)
    initializer = "pipelines/sample_ecommerce/__init__.py"
    installed["other"] = Installed(
        1, {initializer: installed["ecommerce"].files[initializer]}
    )
    write_lock(root, installed)
    template_model = (
        root
        / "transform/models/templates/ecommerce/base_packages/customers_base/staging"
        / "stg_customers_base__sample_ecommerce_customers.sql"
    )
    copied = root / "transform/models/personal/staging" / template_model.name
    copied.parent.mkdir(parents=True)
    copied.write_text("select 1 as id")
    result = run_templates("remove", root)
    assert result.exit_code == 0, result.output
    (entry,) = yaml.safe_load((root / "warehouse_drops.yml").read_text())["drops"]
    assert entry["schemas"] == []
    assert {"schema": "staging", "name": copied.stem} not in entry["relations"]
    assert (root / initializer).is_file()


def test_mb_check_reports_the_structured_drop_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import subprocess

    from typer.testing import CliRunner

    from metrics_book.cli import app

    root = testkit.project(tmp_path / "legacy")
    (root / "warehouse_drops.yml").write_text(
        "version: 1\ndrops:\n  - id: bad\n    reason: review\n"
        "    schemas: [marts]\n    relations: []\n"
    )
    subprocess.run(
        ["git", "init", "--quiet", str(root)], check=True, capture_output=True
    )
    monkeypatch.chdir(root)
    outcome = CliRunner().invoke(app, ["check", "--all", "--json"])
    assert outcome.exit_code == 1, outcome.output
    document = json.loads(outcome.stdout)
    assert any(
        refusal["code"] == "warehouse_drops.invalid" for refusal in document["refusals"]
    )


def test_existing_project_without_a_drop_list_is_unchanged(
    tmp_path: Path,
) -> None:
    import shutil

    from metrics_book.project.warehouse_drops import load_drops

    repository = Path(__file__).resolve().parents[4]
    legacy = tmp_path / "legacy"
    legacy.mkdir()
    shutil.copyfile(repository / "examples/ecommerce/stack.yml", legacy / "stack.yml")
    assert load_project(legacy).stack.format == FORMAT
    assert load_drops(legacy) == ()
    assert not (legacy / "warehouse_drops.yml").exists()


def test_remove_resolves_literal_project_aliases(tmp_path: Path) -> None:
    from metrics_book.project import parse_yaml

    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    path = root / "transform/dbt_project.yml"
    config = parse_yaml(path.name, path.read_text())
    config["models"]["acme"]["templates"] = {
        "ecommerce": {
            "base_packages": {
                "customers_base": {
                    "staging": {
                        "stg_customers_base__sample_ecommerce_customers": {
                            "+alias": "stg_customer_rows"
                        }
                    }
                }
            }
        }
    }
    path.write_text(yaml.safe_dump(config, sort_keys=False))
    removed = run_templates("remove", root)
    assert removed.exit_code == 0, removed.output
    (entry,) = yaml.safe_load((root / "warehouse_drops.yml").read_text())["drops"]
    assert {"schema": "staging", "name": "stg_customer_rows"} in entry["relations"]
    assert {
        "schema": "staging",
        "name": "stg_customers_base__sample_ecommerce_customers",
    } not in entry["relations"]


def test_remove_uses_locked_names_when_files_are_already_missing(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    (root / "pipelines/sample_ecommerce/__init__.py").unlink()
    removed = run_templates("remove", root)
    assert removed.exit_code == 0, removed.output
    (entry,) = yaml.safe_load((root / "warehouse_drops.yml").read_text())["drops"]
    assert entry["schemas"] == ["raw_sample_ecommerce", "raw_sample_ecommerce_staging"]


@pytest.mark.parametrize("kind", ["sql", "properties", "transform"])
def test_drop_checks_do_not_follow_model_symlinks(
    tmp_path: Path, kind: str, capsys: pytest.CaptureFixture[str]
) -> None:
    import shutil

    root = testkit.project(tmp_path / "acme")
    outside = tmp_path / "outside"
    (outside / "models/staging").mkdir(parents=True)
    (outside / "dbt_project.yml").write_text("name: acme\nmodels: {}\n")
    (outside / "models/staging/own.sql").write_text("select 1 as id")
    (outside / "own.yml").write_text("version: 2\nmodels: []\n")
    if kind == "transform":
        shutil.rmtree(root / "transform")
        (root / "transform").symlink_to(outside, target_is_directory=True)
    else:
        models = root / "transform/models/staging"
        models.mkdir(parents=True)
        (models / ("own.sql" if kind == "sql" else "own.yml")).symlink_to(
            outside / ("models/staging/own.sql" if kind == "sql" else "own.yml")
        )
    path = root / "warehouse_drops.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "drops": [
                    {
                        "id": "x",
                        "reason": "review",
                        "schemas": [],
                        "relations": [{"schema": "staging", "name": "gone"}],
                    }
                ],
            }
        )
    )
    assert main([str(path)]) == 1
    assert json.loads(capsys.readouterr().out)["code"] == "warehouse_drops.invalid"


def test_remaining_models_use_properties_after_removal(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    name = "stg_customers_base__sample_ecommerce_customers"
    properties = root / (
        "transform/models/templates/ecommerce/base_packages/customers_base/staging/"
        "sample_ecommerce.yml"
    )
    document = yaml.safe_load(properties.read_text())
    next(model for model in document["models"] if model["name"] == name)["config"] = {
        "materialized": "view",
        "alias": "stg_template_customer_rows",
        "tags": ["template:ecommerce"],
    }
    properties.write_text(yaml.safe_dump(document, sort_keys=False))
    copied = root / "transform/models/personal/staging" / (name + ".sql")
    copied.parent.mkdir(parents=True)
    copied.write_text("select 1 as id")
    result = run_templates("remove", root, "--force")
    assert result.exit_code == 0, result.output
    (entry,) = yaml.safe_load((root / "warehouse_drops.yml").read_text())["drops"]
    assert {"schema": "staging", "name": "stg_template_customer_rows"} in entry[
        "relations"
    ]
    assert {"schema": "staging", "name": name} not in entry["relations"]


@pytest.mark.parametrize(
    "case",
    [
        "dynamic",
        "dynamic_project",
        "dynamic_properties",
        "models_list",
        "models_scalar",
        "project_models",
        "project_root_list",
        "project_root_scalar",
        "project_models_scalar",
        "project_package_models",
        "outside",
        "alias_macro",
        "alias_macro_custom",
    ],
)
def test_removal_returns_actionable_drop_refusal(tmp_path: Path, case: str) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    model = root / "transform/models/staging/personal.sql"
    model.parent.mkdir(parents=True, exist_ok=True)
    model.write_text(
        "{{ config(alias=var('name')) }} select 1 as id"
        if case == "dynamic"
        else "select 1 as id"
    )
    if case == "dynamic_properties":
        (model.parent / "invalid.yml").write_text(
            "version: 2\nmodels:\n  - name: personal\n"
            "    config: {alias: \"{{ var('alias') }}\"}\n"
        )
    elif case == "dynamic_project":
        path = root / "transform/dbt_project.yml"
        config = yaml.safe_load(path.read_text())
        config["models"] = {config["name"]: {"+alias": "{{ var('alias') }}"}}
        path.write_text(yaml.safe_dump(config))
    elif case in ("models_list", "models_scalar"):
        (model.parent / "invalid.yml").write_text(
            "models: [1]" if case == "models_list" else "models: 7"
        )
    elif case in ("project_root_list", "project_root_scalar"):
        (root / "transform/dbt_project.yml").write_text(
            yaml.safe_dump([1] if case == "project_root_list" else 7)
        )
    elif case in (
        "project_models",
        "project_models_scalar",
        "project_package_models",
        "outside",
    ):
        path = root / "transform/dbt_project.yml"
        config = yaml.safe_load(path.read_text())
        if case == "outside":
            config["model-paths"] = ["../outside"]
        elif case == "project_package_models":
            config["models"] = {config["name"]: [1]}
        else:
            config["models"] = 7 if case == "project_models_scalar" else [1]
        path.write_text(yaml.safe_dump(config))
    elif case in ("alias_macro", "alias_macro_custom"):
        macros = root / "transform/macros"
        if case == "alias_macro_custom":
            macros = root / "transform/personal_macros"
            macros.mkdir()
            config_path = root / "transform/dbt_project.yml"
            config = yaml.safe_load(config_path.read_text())
            config["macro-paths"] = ["personal_macros"]
            config_path.write_text(yaml.safe_dump(config))
        (macros / "generate_alias_name.sql").write_text(
            "{% macro generate_alias_name(custom_alias_name=none, "
            "node=none) %}altered{% endmacro %}"
        )
    before = snapshot(root)
    outcome = run_templates("remove", root, "--json")
    assert outcome.exit_code == 1, outcome.output
    refusal = json.loads(outcome.stdout)["refusals"][0]
    assert refusal["code"] == "warehouse_drops.invalid"
    assert all(refusal[k] is not None for k in ("field", "value", "rule", "suggestion"))
    assert refusal["value"] != "function"
    expected_file = (
        "transform/models/staging/personal.sql"
        if case == "dynamic"
        else "transform/models/staging/invalid.yml"
        if case in ("models_list", "models_scalar", "dynamic_properties")
        else "transform/personal_macros/generate_alias_name.sql"
        if case == "alias_macro_custom"
        else "transform/macros/generate_alias_name.sql"
        if case == "alias_macro"
        else "transform/dbt_project.yml"
    )
    assert expected_file in refusal["suggestion"]
    assert snapshot(root) == before


def test_yaml_properties_alias_is_resolved(tmp_path: Path) -> None:
    from metrics_book.project.warehouse_drops import model_files

    root = testkit.project(tmp_path / "acme")
    model = root / "transform/models/staging/personal.sql"
    model.parent.mkdir(parents=True)
    model.write_text("select 1 as id")
    (model.parent / "properties.yaml").write_text(
        "models:\n  - name: personal\n    config: {alias: actual_relation}\n"
    )
    assert ("staging", "actual_relation") in model_files(root)
    assert ("staging", "personal") not in model_files(root)


def test_written_header_explains_replay_authority(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "acme")
    assert run_templates("install", root).exit_code == 0
    assert run_templates("remove", root).exit_code == 0
    text = (root / "warehouse_drops.yml").read_text()
    header = "\n".join(line for line in text.splitlines() if line.startswith("#"))
    assert "one shot by id" in header
    assert "Changing an id or losing history" in header
    assert "run-time names" in header
    assert "no warehouse backup" in header
    assert "lost for good" in header


def test_checked_inventory_reads_yaml_properties(tmp_path: Path) -> None:
    import shutil

    from metrics_book.templates.drops import checked_objects
    from metrics_book.templates.library import load_template

    source = Path(__file__).resolve().parents[4] / "templates/ecommerce"
    expected = checked_objects(load_template(source))
    root = tmp_path / "ecommerce"
    shutil.copytree(source, root)
    for path in (root / "transform/models").rglob("*.yml"):
        path.rename(path.with_suffix(".yaml"))
    assert checked_objects(load_template(root)) == expected


@pytest.mark.parametrize("case", ["empty", "raw_relation"])
def test_non_reloadable_drop_shape_refuses_with_next_step(
    tmp_path: Path, case: str, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "legacy")
    path = root / "warehouse_drops.yml"
    path.write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "drops": [
                    {
                        "id": "reviewed",
                        "reason": "review",
                        "schemas": [],
                        "relations": (
                            [{"schema": "raw_removed", "name": "orders"}]
                            if case == "raw_relation"
                            else []
                        ),
                    }
                ],
            }
        )
    )
    assert main([str(path)]) == 1
    refusal = json.loads(capsys.readouterr().out)
    assert refusal["code"] == "warehouse_drops.invalid"
    assert all(
        refusal[key] is not None for key in ("field", "value", "rule", "suggestion")
    )
    if case == "raw_relation":
        assert "schemas" in refusal["suggestion"]


@pytest.mark.parametrize("keep_data", [False, True])
def test_sample_drop_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, keep_data: bool
) -> None:
    from templates_support import sample_project

    from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops

    root = sample_project(tmp_path, monkeypatch)
    personal = DropEntry("personal", "review", ("raw_personal",), ())
    write_drops(root, (personal,))
    removed = run_templates(
        "remove", root, "--sample-only", *(["--keep-data"] if keep_data else [])
    )
    assert removed.exit_code == 0, removed.output
    entries = load_drops(root)
    assert entries[0] == personal
    assert len(entries) == (1 if keep_data else 2)
    if not keep_data:
        entry = entries[1]
        assert entry.id.startswith("ecommerce-sample-")
        assert entry.reason == "mb templates remove ecommerce --sample-only"
        assert entry.schemas == ("raw_pkg", "raw_pkg_staging")
        assert entry.relations == (
            ("staging", "stg_orders_base__sample_ecommerce_orders"),
        )
    assert run_templates("install", root).exit_code == 0
    assert load_drops(root) == entries
    assert not (root / "pipelines/pkg/a.py").exists()
    assert run_templates("remove", root).exit_code == 0
    assert len(load_drops(root)) == len(entries) + 1
    assert run_templates("install", root).exit_code == 0
    assert load_drops(root) == (personal,)
    assert (root / "pipelines/pkg/a.py").is_file()


def test_checked_inventory_reads_sample_yaml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from templates_support import small_library, with_sample

    from metrics_book.templates.drops import checked_objects
    from metrics_book.templates.library import load_template

    library = small_library(tmp_path, monkeypatch, {})
    with_sample(library)
    properties = next((library / "transform/sample_models").rglob("*.yml"))
    properties.write_text(
        properties.read_text() + "    config: {alias: actual_sample}\n"
    )
    expected = checked_objects(load_template(library))
    assert any(
        value["relations"] == [{"schema": "staging", "name": "actual_sample"}]
        for value in expected.values()
    )
    properties.rename(properties.with_suffix(".yaml"))
    assert checked_objects(load_template(library)) == expected


@pytest.mark.parametrize("kind", ["reason", "relations"])
def test_edited_sample_entry_stays_through_every_install_and_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    from dataclasses import replace

    from templates_support import sample_project

    from metrics_book.project.warehouse_drops import load_drops, write_drops

    root = sample_project(tmp_path, monkeypatch)
    assert run_templates("remove", root, "--sample-only").exit_code == 0
    (entry,) = load_drops(root)
    edited = (
        replace(entry, reason="reviewed by a person")
        if kind == "reason"
        else replace(entry, relations=())
    )
    write_drops(root, (edited,))
    outcome = run_templates("install", root, "--json")
    assert outcome.exit_code == 0, outcome.output
    assert load_drops(root) == (edited,)
    assert json.loads(outcome.stdout)["kept_drops"] == [entry.id]
    assert not (root / "pipelines/pkg/a.py").exists()
    assert run_templates("remove", root).exit_code == 0
    assert len(load_drops(root)) == 2
    outcome = run_templates("install", root, "--json")
    assert outcome.exit_code == 0, outcome.output
    assert (root / "pipelines/pkg/a.py").is_file()
    assert load_drops(root) == (edited,)
    assert json.loads(outcome.stdout)["kept_drops"] == [entry.id]


def test_install_never_cancels_an_entry_by_its_id_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from templates_support import sample_project

    from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops

    root = sample_project(tmp_path, monkeypatch)
    person = DropEntry("ecommerce-legacy-cleanup", "review", ("raw_legacy",), ())
    write_drops(root, (person,))
    outcome = run_templates("install", root, "--json")
    assert outcome.exit_code == 0, outcome.output
    assert load_drops(root) == (person,)
    assert json.loads(outcome.stdout)["kept_drops"] == []
    assert run_templates("remove", root, "--sample-only").exit_code == 0
    assert run_templates("install", root).exit_code == 0
    assert load_drops(root)[0] == person
    assert run_templates("remove", root).exit_code == 0
    assert run_templates("install", root).exit_code == 0
    assert load_drops(root) == (person,)


@pytest.mark.parametrize("flag", ["", " --sample-only"])
def test_entry_the_lock_does_not_record_stays_and_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flag: str
) -> None:
    from templates_support import sample_project

    from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops

    root = sample_project(tmp_path, monkeypatch)
    older = DropEntry(
        "ecommerce-20260101T000000Z-abcd1234",
        f"mb templates remove ecommerce{flag}",
        ("raw_older",),
        (),
    )
    write_drops(root, (older,))
    assert run_templates("remove", root, "--keep-data").exit_code == 0
    outcome = run_templates("install", root, "--json")
    assert outcome.exit_code == 0, outcome.output
    assert load_drops(root) == (older,)
    assert json.loads(outcome.stdout)["kept_drops"] == [older.id]


def test_lock_records_what_removal_wrote_and_outlives_the_template(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from templates_support import sample_project

    from metrics_book.project.warehouse_drops import load_drops
    from metrics_book.templates.drops import entry_digest
    from metrics_book.templates.lock import LOCK_FILE, read_drop_records, read_lock

    root = sample_project(tmp_path, monkeypatch)
    assert "drop_entries" not in (root / LOCK_FILE).read_text()
    assert run_templates("remove", root, "--sample-only").exit_code == 0
    (sample,) = load_drops(root)
    assert read_drop_records(root) == {"ecommerce": {sample.id: entry_digest(sample)}}
    assert run_templates("remove", root).exit_code == 0
    (_, full) = load_drops(root)
    assert read_lock(root) == {}
    assert read_drop_records(root) == {
        "ecommerce": {sample.id: entry_digest(sample), full.id: entry_digest(full)}
    }
    assert run_templates("install", root).exit_code == 0
    assert "drop_entries" not in (root / LOCK_FILE).read_text()
    assert load_drops(root) == ()


def test_full_removal_with_no_entry_still_deletes_the_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from templates_support import sample_project

    from metrics_book.templates.lock import LOCK_FILE

    root = sample_project(tmp_path, monkeypatch)
    assert run_templates("remove", root, "--keep-data").exit_code == 0
    assert not (root / LOCK_FILE).exists()


def test_checked_inventory_ignores_installed_dbt_packages(tmp_path: Path) -> None:
    import shutil

    from metrics_book.templates.drops import checked_objects
    from metrics_book.templates.library import load_template

    source = Path(__file__).resolve().parents[4] / "templates/ecommerce"
    expected = checked_objects(load_template(source))
    root = tmp_path / "ecommerce"
    shutil.copytree(source, root)
    package = root / "transform/dbt_packages/some_package"
    package.mkdir(parents=True)
    (package / "dbt_project.yml").write_text(
        "name: some_package\nmodels:\n  some_package:\n    +materialized: view\n"
    )
    assert checked_objects(load_template(root)) == expected
