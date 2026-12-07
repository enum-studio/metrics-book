from pathlib import Path

import testkit
import yaml
from upgrade_support import CORE, commit

from metrics_book.assets import ASSETS
from metrics_book.checks.syncs import check_catalog_root
from metrics_book.templates.lock import sha256
from metrics_book.upgrade import apply_upgrade, plan_upgrade


def test_schema_macro_changes_require_an_upgrade_migration() -> None:
    digest = sha256((ASSETS / "project/generate_schema_name.sql").read_bytes())
    assert digest == (
        "f210921b29b9e42edf4e249b77dd2ee4051719d6b231f4f823a6dc2757feec8c"
    ), (
        "The shipped generate_schema_name.sql is part of the project format. "
        "Before updating this digest, add an mb upgrade format migration and "
        "a real upgrade test from frozen previous content to the new asset; "
        "keep customised macros refused with project.unusable (AGENTS.md rule 16)."
    )


def sync_project(tmp_path: Path) -> Path:
    """A project on core 0.0.1 with one declared sync."""
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", "core: 0.0.1"))
    files = yaml.safe_load("""
access/service_accounts.yml:
  [{name: sync_contacts, owner: data@example.com, roles: [contacts_exporter],
    attributes: {}, credential_kinds: [key_pair], max_key_age_days: 90}]
secrets.yml:
  [{name: DESTINATION__CONTACTS__API_KEY, used_by: [jobs],
    description: Synthetic destination, required: true, rotate_days: 90}]
access/policies/sync.yaml:
  resourcePolicy:
    resource: sync
    version: default
    rules: [{actions: [send], effect: EFFECT_ALLOW, roles: [contacts_exporter]}]
syncs.yml:
  version: 1
  syncs:
    - {name: contacts, owner: '@example/data', principal: sync_contacts,
       model: model.upgrade_test.dim_contacts, columns: {contact_id: external_id},
       primary_key: [contact_id], trigger: after_publish,
       limits: {max_rows: 8},
       destination: {adapter: test_contacts, origin: https://recipient.example.com,
                     secret_names: [DESTINATION__CONTACTS__API_KEY]}}
""")
    for name, document in files.items():
        (root / name).write_text(yaml.safe_dump(document))
    return root


def test_upgrade_preserves_custom_schema_macro_and_sync_refusal(
    tmp_path: Path, registered_sync_adapter: None
) -> None:
    root = sync_project(tmp_path)
    stack = root / "stack.yml"
    macro = root / "transform/macros/generate_schema_name.sql"
    custom = macro.read_bytes() + b"\n{# Project customisation #}\n"
    macro.write_bytes(custom)
    commit(root)
    before = check_catalog_root(root)
    plan = plan_upgrade(
        root, CORE, changelog_text=f"## {CORE} (2026-11-18)\nInitial release\n"
    )
    apply_upgrade(root, plan)
    assert yaml.safe_load(stack.read_text())["core"] == CORE
    assert macro.read_bytes() == custom
    assert check_catalog_root(root) == before
    assert len(before) == 1
    assert (before[0]["code"], before[0]["field"], before[0]["value"]) == (
        "project.unusable",
        "model",
        "transform/macros/generate_schema_name.sql",
    )
    assert before[0]["suggestion"] == "Restore the shipped schema macro before syncing."


def test_upgrade_rewrites_an_edited_json_macro_file_the_sync_refused(
    tmp_path: Path, registered_sync_adapter: None
) -> None:
    root = sync_project(tmp_path)
    macro = root / "transform/macros/json_values.sql"
    macro.write_text(macro.read_text() + "\n{# Project customisation #}\n")
    commit(root)
    before = check_catalog_root(root)
    assert len(before) == 1
    assert (before[0]["code"], before[0]["field"], before[0]["value"]) == (
        "project.unusable",
        "model",
        "transform/macros/json_values.sql",
    )
    assert before[0]["suggestion"] == "Restore the shipped JSON macros before syncing."
    plan = plan_upgrade(
        root, CORE, changelog_text=f"## {CORE} (2026-11-18)\nInitial release\n"
    )
    apply_upgrade(root, plan)
    assert macro.read_bytes() == (ASSETS / "project/json_values.sql").read_bytes()
    assert "transform/macros/json_values.sql" not in {
        item["value"] for item in check_catalog_root(root)
    }
