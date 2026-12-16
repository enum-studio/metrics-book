from pathlib import Path
from uuid import uuid4

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book_runner.cli import app


def prepare_project(root: Path, warehouse: str = "postgres") -> None:
    testkit.project(root, "image_source_test")
    stack_path = root / "stack.yml"
    stack_path.write_text(
        stack_path.read_text().replace("type: duckdb", f"type: {warehouse}")
    )


def test_writes_a_regular_password_free_data_source_from_project_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path / "project"
    prepare_project(root)
    monkeypatch.chdir(root)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        "postgres://warehouse_reader@postgres.railway.internal:5432/warehouse",
    )
    result = CliRunner().invoke(app, ["write-data-source", "--out", str(root / "out")])
    assert result.exit_code == 0, result.output
    path = root / "out/data_sources.yml"
    assert path.is_file() and not path.is_symlink()
    assert yaml.safe_load(path.read_text()) == {
        "data_sources": {
            "serve": {
                "type": "postgresql",
                "settings": {"statement_timeout_ms": 30_000},
                "connection": {
                    "host": "postgres.railway.internal",
                    "port": 5432,
                    "user": "warehouse_reader",
                    "dbname": "warehouse",
                },
            }
        }
    }


def test_refuses_a_warehouse_without_an_image_data_source_builder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prepare_project(tmp_path, "duckdb")
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )

    assert result.exit_code == 1
    assert (
        "the duckdb warehouse cannot bake a data source into an image" in result.output
    )
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("style", ["url", "conninfo", "invalid", "missing"])
def test_refuses_credentials_without_echoing_them_or_writing_a_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    style: str,
) -> None:
    password = uuid4().hex
    values = {
        "url": f"postgres://warehouse_reader:{password}@postgres:5432/warehouse",
        "conninfo": "host=postgres user=warehouse_reader dbname=warehouse "
        f"password={password}",
        "invalid": password,
    }
    prepare_project(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.delenv("WAREHOUSE_READER_DATABASE_URL", raising=False)
    if style != "missing":
        monkeypatch.setenv("WAREHOUSE_READER_DATABASE_URL", values[style])
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )
    assert result.exit_code == 1
    assert "WAREHOUSE_READER_DATABASE_URL" in result.output
    assert password not in result.output
    assert not (tmp_path / "out").exists()
