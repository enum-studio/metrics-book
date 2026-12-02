import json
from importlib import resources
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from metrics_book.secrets import load_manifest
from metrics_book.secrets.manifest import ManifestNameError


def test_notification_schema_requires_sender_and_refuses_unreviewed_options() -> None:
    schema = json.loads(
        resources.files("metrics_book.schemas")
        .joinpath("stack.schema.json")
        .read_text()
    )
    validator = Draft202012Validator(schema["properties"]["notifications"])
    assert validator.is_valid(
        {"email": True, "email_from": "alerts@example.test", "slack": True}
    )
    for config in (
        {"email": True},
        {"email": True, "email_from": "a@example.test\r\nbcc: other@example.test"},
        {"host": "https://attacker.example"},
    ):
        assert not validator.is_valid(config)


def test_only_enabled_notification_secret_names_are_admitted_to_jobs(
    tmp_path: Path,
) -> None:
    (tmp_path / "stack.yml").write_text("notifications: {email: true}\n")
    declaration = (
        "- name: NOTIFY__EMAIL__API_KEY\n  used_by: [jobs]\n"
        "  description: Notification delivery\n"
        "  required: true\n  rotate_days: 90\n"
    )
    (tmp_path / "secrets.yml").write_text(declaration)
    manifest = load_manifest(tmp_path)
    assert "NOTIFY__EMAIL__API_KEY" in {
        item.name for item in manifest.for_container("jobs")
    }
    assert "NOTIFY__EMAIL__API_KEY" not in {
        item.name for item in manifest.for_container("api")
    }
    for changed in (
        declaration.replace("[jobs]", "[api]"),
        declaration.replace("EMAIL__API_KEY", "SLACK__TOKEN"),
    ):
        (tmp_path / "secrets.yml").write_text(changed)
        with pytest.raises(ManifestNameError):
            load_manifest(tmp_path)
