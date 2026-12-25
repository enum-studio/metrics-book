import json
import subprocess
from pathlib import Path

import pytest
from secrets_support import Mb, write_access
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.checks.project_files import main, project_of
from metrics_book.cli import app
from metrics_book.dev.images import CoreImages, base_images, project_build_commands
from metrics_book.dev.workspace import Workspace
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project
from metrics_book.secrets import SopsProvider

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"


@pytest.mark.parametrize("gate", ["check", "project_files", "build"])
@pytest.mark.parametrize(
    "name", ["ALLOW_DEV_SIGN_IN", "DATABASE_ALLOWED_HOSTS", "OPENAI_API_KEY", NAME]
)
def test_check_and_build_refuse_stale_names_keylessly(
    project: Path,
    keys_dir: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    gate: str,
    name: str,
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", name, "made_up_stale_value")
    if name == NAME:
        file = project / "secrets.yml"
        file.write_text(file.read_text().replace(NAME, "SOURCES__SHOPIFY__NEW_TOKEN"))
    if name == "OPENAI_API_KEY":
        file = project / "stack.yml"
        file.write_text(
            file.read_text()
            .replace("provider: openai", "provider: gemini")
            .replace("text-embedding-3-large", "gemini-embedding-001")
        )
    monkeypatch.setenv("SOPS_AGE_KEY_FILE", str(project / "missing.key"))
    if gate == "check":
        subprocess.run(["git", "init", "--quiet", str(project)], check=True)
        result = CliRunner().invoke(app, ["check", "--staged", "--json"])
        assert result.exit_code == 1
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "secrets.check"
        assert refusal["field"] == f"secrets/jobs.enc.yaml.{name}"
        assert "mb secrets remove" in refusal["suggestion"]
        assert refusal["suggestion"].startswith(
            f"Ask a person to run mb secrets remove {name} --container jobs"
        )
    elif gate == "project_files":
        file = provider.file("jobs")
        assert project_of(file) == project
        assert main([str(file)]) == 1
        assert name in capsys.readouterr().out
    else:
        write_access(project)
        with pytest.raises(RefusalError, match=name):
            project_build_commands(
                Workspace(load_project(project), None),
                "abcdef0",
                CoreImages("x", "y"),
                base_images(ASSETS / "compose.yml"),
            )


def test_set_refuses_a_name_not_in_this_image(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    result = mb(
        "set", "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON", "--container", "jobs", "--json"
    )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == "name"
    assert "not active" in refusal["rule"]
    assert "warehouse" in refusal["suggestion"]


def test_remove_stored_name_is_atomic_and_preview_names_only(
    project: Path, keys_dir: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "ALLOW_DEV_SIGN_IN", "made_up_removed_value")
    provider.set("jobs", NAME, "made_up_kept_value")
    file = provider.file("jobs")
    before = file.read_bytes()
    monkeypatch.setenv("SOPS_AGE_KEY_FILE", str(project / "missing.key"))
    preview = mb(
        "remove", "ALLOW_DEV_SIGN_IN", "--container", "jobs", "--dry-run", "--json"
    )
    assert preview.exit_code == 0, preview.output
    assert json.loads(preview.stdout)["dry_run"] is True
    assert file.read_bytes() == before
    failed = mb("remove", "ALLOW_DEV_SIGN_IN", "--container", "jobs", "--json")
    assert failed.exit_code == 1
    assert file.read_bytes() == before
    monkeypatch.setenv("SOPS_AGE_KEY_FILE", str(keys_dir / "operator.key"))
    removed = mb("remove", "ALLOW_DEV_SIGN_IN", "--container", "jobs", "--json")
    assert removed.exit_code == 0, removed.output
    assert provider.names("jobs") == {NAME}
    assert provider.reveal("jobs", NAME) == "made_up_kept_value"
    assert "made_up_" not in preview.output + failed.output + removed.output


@pytest.mark.parametrize("gate", ["check", "build"])
def test_preflight_preserves_manifest_refusal_fields(project: Path, gate: str) -> None:
    (project / "secrets.yml").write_text(
        "- name: PUBLIC_BASE_URL\n  used_by: [jobs]\n  description: Core setting\n"
        "  required: true\n  rotate_days: 90\n"
    )
    if gate == "check":
        subprocess.run(["git", "init", "--quiet", str(project)], check=True)
        result = CliRunner().invoke(app, ["check", "--staged", "--json"])
        assert result.exit_code == 1
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "secrets.refused"
        assert refusal["field"] == "secrets.yml[0].name"
        assert refusal["value"] == "PUBLIC_BASE_URL"
    else:
        write_access(project)
        with pytest.raises(RefusalError) as caught:
            project_build_commands(
                Workspace(load_project(project), None),
                "abcdef0",
                CoreImages("x", "y"),
                base_images(ASSETS / "compose.yml"),
            )
        assert caught.value.refusals[0].field == "secrets.yml[0].name"
