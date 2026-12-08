"""anfra 0.25.0 expands ${NAME} in data_sources.yml from its own environment,
so no value the runner writes there may hold `${`."""

from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.output.codes import DATA_SOURCE_ENVIRONMENT_REFERENCE
from metrics_book_runner.cli import app
from metrics_book_runner.warehouses import WarehouseRefusal, write_data_sources
from metrics_book_runner.warehouses.run_schemas import write_credentialed_data_source


@pytest.mark.parametrize(
    ("connection", "field"),
    [
        ({"dbname": "a${PGPASSWORD}b"}, "data_sources.serve.connection.dbname"),
        ({"user": "$${HOME}"}, "data_sources.serve.connection.user"),
        ({"options": ["x", "${READER"]}, "data_sources.serve.connection.options[1]"),
        ({"options": ("x", "${READER")}, "data_sources.serve.connection.options[1]"),
        ({"${KEY}": "x"}, "data_sources.serve.connection.${KEY}"),
    ],
)
def test_a_value_holding_an_environment_reference_is_refused_unwritten(
    tmp_path: Path, connection: dict[str, object], field: str
) -> None:
    with pytest.raises(WarehouseRefusal) as refused:
        write_data_sources(
            tmp_path / "out", {"type": "postgresql", "connection": connection}
        )
    assert refused.value.code == DATA_SOURCE_ENVIRONMENT_REFERENCE
    assert refused.value.field == field
    # The value may come from a connection URL: the refusal never quotes it.
    assert "PGPASSWORD" not in str(refused.value)
    assert "READER" not in str(refused.value)
    assert not (tmp_path / "out").exists()


def test_the_credential_template_refuses_an_environment_reference_unwritten(
    tmp_path: Path,
) -> None:
    # BigQuery and Snowflake bake this template into the anfra image.
    source = {"type": "bigquery", "connection": {"project_id": "p${HOME}"}}
    with pytest.raises(WarehouseRefusal) as refused:
        write_credentialed_data_source(
            tmp_path / "out", source, "credentials_json", "TEST_CREDENTIALS"
        )
    assert refused.value.code == DATA_SOURCE_ENVIRONMENT_REFERENCE
    assert refused.value.field == "data_sources.serve.connection.project_id"
    assert not (tmp_path / "out").exists()


def test_write_data_source_refuses_a_reader_url_naming_a_variable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "project"
    testkit.project(root, "data_source_reference")
    stack_path = root / "stack.yml"
    stack_path.write_text(
        stack_path.read_text().replace("type: duckdb", "type: postgres")
    )
    monkeypatch.chdir(root)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.setenv(
        "WAREHOUSE_READER_DATABASE_URL",
        "postgres://warehouse_reader@postgres.internal:5432/%24%7BPGPASSWORD%7D",
    )
    result = CliRunner().invoke(app, ["write-data-source", "--out", str(root / "out")])
    assert result.exit_code != 0
    assert "data_source_environment_reference" in result.output
    assert "data_sources.serve.connection.dbname" in result.output
    assert "PGPASSWORD" not in result.output
    assert not (root / "out/data_sources.yml").exists()
