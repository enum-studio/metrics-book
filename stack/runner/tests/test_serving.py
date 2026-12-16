"""mbr prepare-serving, as serve_init runs it before anfra starts."""

import json
import re
import subprocess
import sys
from pathlib import Path

import duckdb
import pytest
import yaml
from testkit.postgres import PASSWORDS
from typer.testing import CliRunner, Result

from metrics_book.project import Project
from metrics_book_runner.cli import app
from metrics_book_runner.serving import ANFRA_CONFIG
from metrics_book_runner.warehouses import DATA_SOURCES_FILE

FCT_ORDERS = {
    "resource_type": "model",
    "package_name": "acme",
    "name": "fct_orders",
    "alias": "fct_orders",
    "fqn": ["acme", "templates", "ecommerce", "orders_base", "marts", "fct_orders"],
    "config": {"materialized": "table"},
    "columns": {
        "order_id": {"name": "order_id", "data_type": "varchar"},
        "net_sales": {"name": "net_sales", "data_type": "decimal(18, 4)"},
    },
}


@pytest.fixture
def anfra_config(project: Project, tmp_path: Path) -> Path:
    """Where serve_init writes for anfra, beside a manifest as mb build parses it."""
    manifest = project.root / "transform" / "target" / "manifest.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(
        json.dumps(
            {
                "metadata": {"project_name": "acme"},
                "nodes": {"model.acme.fct_orders": FCT_ORDERS},
            }
        )
    )
    return tmp_path / "anfra_config"


def test_anfra_reads_its_data_sources_from_where_serve_init_writes_them() -> None:
    # anfra reads through a link its image makes. If the link's target, the
    # volume's mounts and the command's default name different folders, every
    # query fails.
    repository = Path(__file__).resolve().parents[3]
    dockerfile = (repository / "stack/project/anfra.Dockerfile").read_text()
    (target,) = re.findall(r"ln -s (\S+) /repo/\.anfra/data_sources\.yml", dockerfile)
    compose = yaml.safe_load((repository / "stack/compose.yml").read_text())
    mounts = {
        name: [
            mount["target"]
            for mount in compose["services"][name]["volumes"]
            if mount["source"] == "anfra_config"
        ]
        for name in ("anfra", "serve_init")
    }

    assert Path(target) == ANFRA_CONFIG / DATA_SOURCES_FILE
    assert mounts == {"anfra": [str(ANFRA_CONFIG)], "serve_init": [str(ANFRA_CONFIG)]}


def prepare_serving(anfra_config: Path) -> Result:
    return CliRunner().invoke(
        app, ["prepare-serving", "--anfra-config", str(anfra_config)]
    )


def data_source(anfra_config: Path) -> dict[str, object]:
    document = yaml.safe_load((anfra_config / "data_sources.yml").read_text())
    assert set(document["data_sources"]) == {"serve"}
    served: dict[str, object] = document["data_sources"]["serve"]
    return served


def use_warehouse(project: Project, kind: str) -> None:
    stack = yaml.safe_load((project.root / "stack.yml").read_text())
    stack["warehouse"]["type"] = kind
    (project.root / "stack.yml").write_text(yaml.safe_dump(stack, sort_keys=False))


def test_on_duckdb_it_writes_the_views_and_a_read_only_path_for_anfra(
    project: Project,
    anfra_config: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.setenv("MARTS_URI", f"file://{marts}")

    result = prepare_serving(anfra_config)

    assert result.exit_code == 0, result.output
    with duckdb.connect(
        str(anfra_config / "serve-.unpublished.duckdb"), read_only=True
    ) as served:
        # No run is published yet: the view reads the empty stand-in file.
        assert served.execute("select count(*) from marts.fct_orders").fetchone() == (
            0,
        )
    assert data_source(anfra_config) == {
        "type": "duckdb",
        "connection": {
            "path": (
                f"{anfra_config / 'serve-.unpublished.duckdb'}?access_mode=read_only"
            )
        },
    }


def test_on_postgres_anfra_logs_in_as_the_reader_and_its_file_holds_no_password(
    project: Project, anfra_config: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    use_warehouse(project, "postgres")
    owner, reader = PASSWORDS["warehouse"], PASSWORDS["warehouse_reader"]
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL",
        f"postgresql://warehouse:{owner}@postgres:5432/warehouse",
    )
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        f"postgresql://warehouse_reader:{reader}@postgres:5432/warehouse",
    )

    result = prepare_serving(anfra_config)

    assert result.exit_code == 0, result.output
    assert data_source(anfra_config) == {
        "type": "postgresql",
        "settings": {"statement_timeout_ms": 30_000},
        "connection": {
            "host": "postgres",
            "port": 5432,
            "user": "warehouse_reader",
            "dbname": "warehouse",
        },
    }
    written = (anfra_config / "data_sources.yml").read_text()
    assert owner not in written
    assert reader not in written


def test_without_the_readers_url_it_stops_and_writes_nothing(
    project: Project, anfra_config: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    use_warehouse(project, "postgres")
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL",
        f"postgresql://warehouse:{PASSWORDS['warehouse']}@postgres:5432/warehouse",
    )
    monkeypatch.delenv("WAREHOUSE_READER_DATABASE_URL", raising=False)

    result = prepare_serving(anfra_config)

    assert result.exit_code == 2
    assert "WAREHOUSE_READER_DATABASE_URL is not set" in result.output
    assert not (anfra_config / "data_sources.yml").exists()


@pytest.mark.parametrize("kind", ["duckdb", "postgres"])
def test_without_a_dbt_manifest_it_names_the_file_and_the_step_that_writes_it(
    project: Project,
    anfra_config: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    use_warehouse(project, kind)
    monkeypatch.setenv("MARTS_URI", f"file://{tmp_path}")
    server = "@postgres:5432/warehouse"
    monkeypatch.setenv(
        "WAREHOUSE_DATABASE_URL",
        f"postgresql://warehouse:{PASSWORDS['warehouse']}{server}",
    )
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        f"postgresql://warehouse_reader:{PASSWORDS['warehouse_reader']}{server}",
    )
    manifest = project.root / "transform" / "target" / "manifest.json"
    manifest.unlink()

    result = prepare_serving(anfra_config)

    assert result.exit_code == 2
    assert result.output == (
        f"mbr prepare-serving: {manifest} is missing; mb build parses it into the "
        "jobs image once transform/ has a dbt_project.yml\n"
    )
    assert not (anfra_config / "data_sources.yml").exists()


@pytest.mark.parametrize("kind", ["malformed", "legacy", "history"])
def test_real_prepare_serving_cli_prints_a_raw_refusal_and_exits_one(
    project: Project,
    anfra_config: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    anfra_config.mkdir()
    manifest = anfra_config / "data_sources.yml"
    manifest.write_text(
        "data_sources: ["
        if kind == "malformed"
        else "data_sources:\n  serve:\n    connection:\n      path: legacy.duckdb\n"
    )
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    if kind == "history":
        source = tmp_path / "source"
        source.mkdir()
        source.chmod(0o750)
        retired = source / "retired.json"
        retired.write_text("not json")
        retired.chmod(0o640)
        monkeypatch.setenv("ANFRA_CONFIG_URI", source.as_uri())
    else:
        monkeypatch.setenv("ANFRA_CONFIG_URI", anfra_config.as_uri())
    result = subprocess.run(
        [
            str(Path(sys.executable).with_name("mbr")),
            "prepare-serving",
            "--anfra-config",
            str(tmp_path / "target") if kind == "history" else str(anfra_config),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1, result.stderr
    assert result.stdout == ""
    refusal = json.loads(
        result.stderr.removeprefix(
            "mbr: prctl unavailable; process memory is not protected\n"
        )
    )
    assert refusal["code"] == (
        "serving_retirement_unreadable"
        if kind == "history"
        else "serving_manifest_unsupported"
    )
    if kind == "history":
        assert (refusal["field"], refusal["value"]) == ("retired.json", "parse")
    else:
        assert "remove" in refusal["suggestion"]


def test_an_unknown_contract_type_names_the_type_and_its_cause(
    project: Project,
    anfra_config: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    manifest = project.root / "transform/target/manifest.json"
    document = json.loads(manifest.read_text())
    document["nodes"]["model.acme.fct_orders"]["columns"]["order_id"]["data_type"] = (
        "nosuchtype"
    )
    manifest.write_text(json.dumps(document))
    result = prepare_serving(anfra_config)
    assert result.exit_code == 1, result.output
    refusal = json.loads(
        result.output.removeprefix(
            "mbr: prctl unavailable; process memory is not protected\n"
        )
    )
    assert refusal["code"] == "serving_contract_type_unknown"
    assert "nosuchtype" in refusal["value"]


def test_startup_recovery_offers_actions_that_work_before_jobs_can_start(
    project: Project,
    anfra_config: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    from uuid import uuid4

    from warehouses.warehouses_support import (
        PUBLISH_MANIFEST,
        forget_tables,
        write_duckdb_run,
    )

    from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    monkeypatch.setenv("ANFRA_CONFIG_URI", anfra_config.as_uri())
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=marts, anfra_config=anfra_config
    )
    run = str(uuid4())
    write_duckdb_run(warehouse, run, 7)
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    forget_tables(warehouse)
    (anfra_config / f"serve-{run}.duckdb").unlink()
    (marts / run / ".marts.json").unlink()
    before = (anfra_config / "data_sources.yml").read_bytes()
    result = prepare_serving(anfra_config)
    assert result.exit_code == 0, result.output
    assert "serving_catalog_missing" in caplog.text
    assert run in caplog.text
    assert (anfra_config / "data_sources.yml").read_bytes() == before
