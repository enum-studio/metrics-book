"""Sync activation never broadens a container's credential custody."""

from pathlib import Path

import yaml

from metrics_book.secrets import load_manifest


def test_review_token_is_optional_and_api_only(tmp_path: Path) -> None:
    (tmp_path / "secrets.yml").write_text("")
    manifest = load_manifest(tmp_path)
    token = manifest.get("GITHUB_REVIEW_TOKEN")
    assert token is not None
    assert token.used_by == ("api",) and not token.required
    for name in (
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
    ):
        secret = manifest.get(name)
        assert secret is not None
        assert secret.used_by == ("jobs",) and not secret.required


def test_compose_passes_review_credentials_only_to_api(repo_root: Path) -> None:
    services = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"]
    assert "GITHUB_REVIEW_TOKEN" in services["api"]["environment"]
    for name, service in services.items():
        environment = service.get("environment", {})
        assert not any(key.startswith("DESTINATION__") for key in environment), name
        if name != "api":
            assert "GITHUB_REVIEW_TOKEN" not in environment, name
