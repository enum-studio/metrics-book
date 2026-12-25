"""catalog/secrets.json: the api reports on the names it holds, gives a hint only
where the manifest says last4, and audit rows name a secret by its position (S3, S5
and S8 of docs/specs/2026-12-15-secrets-screen.md)."""

import json
from pathlib import Path

import pytest
import yaml
from secrets_support import stack_yml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.project import load_project
from metrics_book.secret_catalog import secret_catalog, secret_catalog_json
from metrics_book.secrets import load_manifest

pytestmark = pytest.mark.usefixtures("registered_sync_adapter")

# Each project name, and the area and users its place in the project gives it.
PROJECT = {
    "DESTINATION__DUCKDB__CREDENTIALS__TOKEN": ("warehouse", ["shop", "shop_eu"]),
    "SOURCES__SHOP__TOKEN": ("pipelines", ["shop"]),
    "SOURCES__SHOP_EU__TOKEN": ("pipelines", ["shop_eu"]),
    "SOURCES__LEFTOVER__TOKEN": ("pipelines", []),
    "DESTINATION__CONTACTS__TOKEN": ("syncs", ["contacts"]),
    "CONNECTION__CRM_EU__TOKEN": ("connections", ["crm_eu"]),
    "DBT_ENV_SECRET_PACKAGE_TOKEN": ("dbt", ["dbt models"]),
    "NOTIFY__SLACK__TOKEN": ("notifications", ["slack"]),
}
SYNC = {
    "name": "contacts",
    "owner": "@example/data",
    "principal": "sync_contacts",
    "model": "model.test.dim_contacts",
    "columns": {"contact_id": "external_id"},
    "primary_key": ["contact_id"],
    "trigger": "after_publish",
    "destination": {
        "adapter": "test_contacts",
        "origin": "https://recipient.example.com",
        "secret_names": ["DESTINATION__CONTACTS__TOKEN"],
    },
}


@pytest.fixture
def root(tmp_path: Path) -> Path:
    (tmp_path / "stack.yml").write_text(
        stack_yml(
            "infisical",
            project_id="made-up",
            environment="prod",
            domain="https://infisical.example.com",
        )
        + "notifications: {slack: true}\n"
    )
    entries = [
        {
            "name": name,
            "used_by": ["jobs"],
            "description": f"Made up for {area}",
            "required": area != "dbt",
            "rotate_days": 90,
            "how_to_get": "https://vendor.example.com/tokens",
        }
        for name, (area, _) in PROJECT.items()
    ]
    entries[1]["hint"] = "last4"
    entries[2]["hint"] = "none"
    (tmp_path / "secrets.yml").write_text(yaml.safe_dump(entries))
    (tmp_path / "syncs.yml").write_text(yaml.safe_dump({"version": 1, "syncs": [SYNC]}))
    for package in ("shop_eu", "shop"):
        (tmp_path / "pipelines" / package).mkdir(parents=True)
        (tmp_path / "pipelines" / package / "__init__.py").touch()
    (tmp_path / "connections").mkdir()
    (tmp_path / "connections/crm_eu.yml").write_text(
        "kind: http\norigin: https://crm.example.com\n"
        "secret_names: [CONNECTION__CRM_EU__TOKEN]\n"
        "allow: [{operation: create_task, method: POST, path: /tasks}]\n"
    )
    return tmp_path


def test_each_secret_has_its_area_and_what_uses_it(root: Path) -> None:
    catalog = secret_catalog(load_project(root))
    project = [secret for secret in catalog if secret["origin"] == "project"]
    assert {each["name"]: (each["area"], each["used_by"]) for each in project} == (
        PROJECT
    )
    assert project[1] == {
        "position": len(catalog) - len(PROJECT) + 2,
        "name": "SOURCES__SHOP__TOKEN",
        "description": "Made up for pipelines",
        "how_to_get": "https://vendor.example.com/tokens",
        "required": True,
        "rotate_days": 90,
        "containers": ["jobs"],
        "held_by": "",
        "hint_allowed": True,
        "origin": "project",
        "area": "pipelines",
        "used_by": ["shop"],
    }
    core = {each["name"]: each for each in catalog if each["origin"] == "core"}
    assert core["DATABASE_URL"]["area"] == "app_database"
    assert core["DATABASE_URL"]["used_by"] == ["api", "jobs"]
    assert core["INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET"]["area"] == "provider"
    assert core["INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET"]["held_by"] == "host"


def test_a_position_is_the_place_in_the_manifest_that_applies(root: Path) -> None:
    project = load_project(root)
    catalog = secret_catalog(project)
    applying = load_manifest(root).applying_to(project.stack)
    # The core's names that apply, then the project's, each in file order.
    assert [(each["position"], each["name"]) for each in catalog] == list(
        enumerate((secret.name for secret in applying.secrets), start=1)
    )
    # duckdb has no server, so no warehouse credential applies.
    assert not [each for each in catalog if each["name"].startswith("WAREHOUSE_")]


def test_the_list_prints_the_position_an_audit_row_names_a_secret_by(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "stack.yml").write_text(stack_yml("env") + "notifications: {slack: true}\n")
    monkeypatch.chdir(root)
    listed = CliRunner().invoke(app, ["secrets", "list", "--json"])
    assert listed.exit_code == 0, listed.output
    printed = {
        (entry["position"], entry["name"])
        for entries in json.loads(listed.stdout)["containers"].values()
        for entry in entries
    }
    assert printed == {
        (each["position"], each["name"]) for each in secret_catalog(load_project(root))
    }


def test_the_api_reads_the_same_names_as_its_entrypoint_and_the_same_hints(
    root: Path,
) -> None:
    project = load_project(root)
    applying = load_manifest(root).applying_to(project.stack)
    catalog = json.loads(secret_catalog_json(project))["secrets"]
    assert tuple(
        each["name"]
        for each in catalog
        if "api" in each["containers"] and not each["held_by"]
    ) == applying.environment_names("api")
    assert {each["name"] for each in catalog if each["hint_allowed"]} == {
        "SOURCES__SHOP__TOKEN",
        "OPENAI_API_KEY",
        "GITHUB_REVIEW_TOKEN",
        "GOOGLE_CLIENT_SECRET",
        "MICROSOFT_CLIENT_SECRET",
    }
