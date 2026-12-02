"""The cloud warehouses bake a credential-free anfra data source into an image."""

from pathlib import Path
from uuid import uuid4

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.project import WarehouseConfig
from metrics_book_runner.cli import app
from metrics_book_runner.warehouses import (
    WarehouseError,
    load_warehouse,
    warehouse_module,
    write_image_data_sources,
)

BIGQUERY = {
    "project": "test",
    "location": "EU",
    "reader_service_account": "reader@test.iam.gserviceaccount.com",
    "max_bytes_billed_per_query": 123456,
    "max_chain_runs_per_day": 24,
}
SNOWFLAKE = {
    "account": "sample-org",
    "database": "analytics",
    "warehouse": "compute_wh",
    "owner_user": "loader",
    "owner_role": "builder",
    "reader_user": "reader",
    "reader_role": "served_reader",
    "statement_timeout_seconds": 60,
    "max_chain_runs_per_day": 24,
}
PROJECTS = {
    "bigquery": (
        BIGQUERY,
        (
            "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
            "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
        ),
        {
            "type": "bigquery",
            "settings": {"maximum_bytes_billed": 123456},
            "connection": {"project_id": "test"},
        },
    ),
    "snowflake": (
        SNOWFLAKE,
        ("WAREHOUSE_SNOWFLAKE_PRIVATE_KEY", "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY"),
        {
            "type": "snowflake",
            "settings": {"statement_timeout_ms": 60000},
            "connection": {
                "host": "sample-org.snowflakecomputing.com",
                "authenticator": "SNOWFLAKE_JWT",
                "port": 443,
                "user": "reader",
                "dbname": "analytics",
                "warehouse": "compute_wh",
            },
        },
    ),
}


def prepare(
    root: Path,
    kind: str,
    monkeypatch: pytest.MonkeyPatch,
    changes: dict[str, object] | None = None,
) -> tuple[str, ...]:
    testkit.project(root, "image_source_test")
    stack_path = root / "stack.yml"
    block, variables, _ = PROJECTS[kind]
    block = {**block, **(changes or {})}
    warehouse = yaml.safe_dump({"warehouse": {"type": kind, "settings": block}})
    text = stack_path.read_text()
    old = "warehouse:\n  type: duckdb\n  settings: {}\n"
    assert old in text
    stack_path.write_text(text.replace(old, warehouse))
    monkeypatch.chdir(root)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    for name in variables:
        monkeypatch.delenv(name, raising=False)
    return variables


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
def test_image_data_source_holds_no_credential(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    prepare(tmp_path, kind, monkeypatch)
    out = tmp_path / "out"
    result = CliRunner().invoke(app, ["write-data-source", "--out", str(out)])
    assert result.exit_code == 0, result.output
    path = out / "data_sources.yml"
    assert path.is_symlink()
    assert path.readlink() == Path("/run/anfra_credentials/data_sources.yml")
    document = yaml.safe_load((out / "data_sources.template.yml").read_text())
    assert document == {"data_sources": {"serve": PROJECTS[kind][2]}}
    key = "credentials_json" if kind == "bigquery" else "private_key"
    assert (out / "data_sources.credential").read_text() == (
        f"{key} {PROJECTS[kind][1][1]}\n"
    )


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
def test_image_writer_matches_serving_reader_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    from metrics_book.project import load_project

    prepare(tmp_path, kind, monkeypatch)
    config = load_project().stack.warehouse
    image, serving = tmp_path / "image", tmp_path / "serving"
    # The dispatcher must treat credential variable names as opaque metadata.
    monkeypatch.setattr(warehouse_module(config), "READER_VARIABLE", "IMAGE_CREDENTIAL")
    monkeypatch.delenv("IMAGE_CREDENTIAL", raising=False)
    write_image_data_sources(image, config)
    load_warehouse(config).prepare_serving(tmp_path / "manifest.json", serving)
    for name in ("data_sources.credential", "data_sources.template.yml"):
        assert (image / name).read_bytes() == (serving / name).read_bytes()
    assert (image / "data_sources.yml").readlink() == (
        serving / "data_sources.yml"
    ).readlink()


def test_unsupported_image_writer_preserves_refusal(tmp_path: Path) -> None:
    config = WarehouseConfig("duckdb", {})
    out = tmp_path / "out"
    assert not hasattr(warehouse_module(config), "write_image_data_source")
    with pytest.raises(WarehouseError, match="cannot bake a data source into an image"):
        write_image_data_sources(out, config)
    assert not out.exists()


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
@pytest.mark.parametrize("which", [0, 1])
def test_image_build_refuses_a_credential_without_echoing_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, which: int
) -> None:
    variables = prepare(tmp_path, kind, monkeypatch)
    secret = uuid4().hex
    monkeypatch.setenv(variables[which], secret)
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )
    assert result.exit_code == 1
    assert "image_build_holds_credential" in result.output
    assert variables[which] in result.output
    assert secret not in result.output
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
@pytest.mark.parametrize("which", [0, 1])
def test_image_build_refuses_an_empty_credential_variable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, which: int
) -> None:
    variables = prepare(tmp_path, kind, monkeypatch)
    monkeypatch.setenv(variables[which], "")
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )
    assert result.exit_code == 1
    assert "image_build_holds_credential" in result.output
    assert variables[which] in result.output
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
def test_image_build_writes_no_value_from_other_credential_variables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    prepare(tmp_path, kind, monkeypatch)
    secrets = {
        f"DBT_ENV_SECRET_{kind.upper()}_PRIVATE_KEY": uuid4().hex,
        f"DESTINATION__{kind.upper()}__CREDENTIALS__PRIVATE_KEY": uuid4().hex,
    }
    for name, value in secrets.items():
        monkeypatch.setenv(name, value)
    out = tmp_path / "out"
    result = CliRunner().invoke(app, ["write-data-source", "--out", str(out)])
    assert result.exit_code == 0, result.output
    written = "".join(
        path.read_text() for path in out.iterdir() if not path.is_symlink()
    )
    assert written
    for value in secrets.values():
        assert value not in written
        assert value not in result.output


def test_snowflake_image_build_refuses_a_reader_that_is_the_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prepare(tmp_path, "snowflake", monkeypatch, {"reader_user": "loader"})
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )
    assert result.exit_code == 1
    assert "warehouse_reader_is_owner" in result.output
    assert "Reader and owner identities must differ." in result.output
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("kind", ["bigquery", "snowflake"])
def test_image_build_refusal_says_to_unset_the_variable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    variables = prepare(tmp_path, kind, monkeypatch)
    monkeypatch.setenv(variables[0], "x")
    result = CliRunner().invoke(
        app, ["write-data-source", "--out", str(tmp_path / "out")]
    )
    assert (
        f"Unset {variables[0]}; an image build needs no warehouse credential."
        in result.output
    )
    assert "container start" not in result.output
