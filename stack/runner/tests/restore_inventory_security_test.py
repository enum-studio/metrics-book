import json
import re

import pytest
from runner_support import REPOSITORY

from metrics_book_runner.restore import (
    CONSTRAINTS,
    FUNCTIONS,
    NOTIFICATION_TIMEZONE_PREDICATE,
    VIEWS,
    RestoreError,
    selected_toc,
)


def created(kind: str) -> set[str]:
    """Every name a migration creates of this kind, read from the migration
    files alone, so the check needs no Postgres and runs in the light gate."""
    return {
        name.lower()
        for path in (REPOSITORY / "apps/api/drizzle").glob("*.sql")
        for name in re.findall(
            r"create\s+(?:or\s+replace\s+)?" + kind + r"\s+public\.([a-z_][a-z0-9_]*)",
            path.read_text(),
            flags=re.IGNORECASE,
        )
    }


MIGRATION_FUNCTIONS = created("function")
MIGRATION_VIEWS = created(r"(?:materialized\s+)?view")


def current_inventory() -> bytes:
    snapshot = sorted((REPOSITORY / "apps/api/drizzle/meta").glob("*_snapshot.json"))[
        -1
    ]
    tables = json.loads(snapshot.read_text())["tables"].values()
    descriptions = ["TABLE drizzle __drizzle_migrations migrator"]
    for table in tables:
        name = table["name"]
        descriptions.extend(
            [f"TABLE public {name} migrator", f"TABLE DATA public {name} migrator"]
        )
        descriptions.extend(f"INDEX public {key} migrator" for key in table["indexes"])
        for group in ("foreignKeys", "uniqueConstraints", "compositePrimaryKeys"):
            descriptions.extend(
                f"CONSTRAINT public {name} {key} migrator" for key in table[group]
            )
    return "".join(
        f"{number}; 0 1 {description}\n"
        for number, description in enumerate(descriptions, 1)
    ).encode()


def test_current_schema_preserves_pages_history_and_deployment_identity() -> None:
    selected = selected_toc(current_inventory())
    for table in (
        "record_type",
        "team_alert_rule",
        "team_alert_change",
        "team_alert_mute",
        "team_alert_editor",
        "team_alert_editor_set",
        "record",
        "record_version",
        "alert_check",
        "alert_follow_up",
        "notification",
        "notification_delivery",
        "notification_setting",
        "alert_message",
        "alert_message_event",
        "alert_channel_event",
        "alert_channel_refusal",
        "chain_limit",
        "installation",
        "action_send",
        "action_send_grant",
        "action_total",
        "app_work",
        "paused",
        "sensitive_role",
        "sensitive_holder",
        "delivery_configuration",
        "policy_tag_lineage",
        "policy_tag_lineage_column",
        "policy_tag_lineage_flag",
        "publish_intent",
    ):
        assert f"TABLE DATA public {table} migrator\n".encode() in selected
    assert b"TABLE DATA public session migrator\n" not in selected
    assert b"TABLE DATA public sync_caller migrator\n" not in selected
    assert b"TABLE DATA public password_link migrator\n" not in selected
    assert b"TABLE DATA public password_credential migrator\n" not in selected
    assert b"TABLE public password_credential migrator\n" in selected


def test_model_folder_readmes_restore_with_their_primary_key() -> None:
    pkey = (
        b"9999; 0 1 CONSTRAINT public catalog_model_folder "
        b"catalog_model_folder_pkey migrator\n"
    )
    selected = selected_toc(current_inventory() + pkey)
    assert b"TABLE public catalog_model_folder migrator\n" in selected
    assert b"TABLE DATA public catalog_model_folder migrator\n" in selected
    assert pkey in selected


def test_declared_labels_restore_with_their_primary_key() -> None:
    pkey = b"9999; 0 1 CONSTRAINT public catalog_label catalog_label_pkey migrator\n"
    selected = selected_toc(current_inventory() + pkey)
    assert b"TABLE public catalog_label migrator\n" in selected
    assert b"TABLE DATA public catalog_label migrator\n" in selected
    assert pkey in selected


def test_quality_history_restores_with_its_keys_and_index() -> None:
    # The quality score's daily history cannot be recomputed from git.
    extra = [
        "CONSTRAINT public quality_score quality_score_pkey migrator",
        "CONSTRAINT public quality_score_day quality_score_day_pkey migrator",
        "CONSTRAINT public quality_project_day quality_project_day_pkey migrator",
        "INDEX public quality_score_day_resource_idx migrator",
    ]
    selected = selected_toc(
        current_inventory()
        + "".join(
            f"{number}; 0 1 {line}\n" for number, line in enumerate(extra, 9990)
        ).encode()
    )
    for table in ("quality_score", "quality_score_day", "quality_project_day"):
        assert f"TABLE public {table} migrator\n".encode() in selected
        assert f"TABLE DATA public {table} migrator\n".encode() in selected
    for line in extra:
        assert any(row.endswith(line) for row in selected.decode().splitlines())


@pytest.mark.parametrize(
    "description",
    [
        "VIEW public record_published migrator",
        "VIEW public action_send_pending migrator",
        "FUNCTION public record_apply(text, text) migrator",
        "FUNCTION public action_send_take(uuid, text, text, text, text) migrator",
        "FUNCTION public notification_timezone_valid(text) migrator",
        "FUNCTION public delivery_reconcile(text, text) migrator",
        "FUNCTION public action_send_recover() migrator",
        "FUNCTION public page_export_claim(uuid) migrator",
        "FUNCTION public sync_masks_valid(jsonb, text[]) migrator",
        "FUNCTION public sync_refusal(uuid) sync_owner",
        "FUNCTION public page_export_answer() migrator",
        "FUNCTION public catalog_policy_tag_names(jsonb) migrator",
        "FUNCTION public catalog_policy_tag_maps(jsonb) migrator",
        "FUNCTION public catalog_policy_tag_keys(jsonb) migrator",
        "FUNCTION public alert_filters_valid(jsonb) migrator",
        "FUNCTION public alert_field_valid(text) migrator",
        "FUNCTION public alert_max_messages_valid(jsonb) migrator",
        "FUNCTION public alert_message_limit_valid(jsonb) migrator",
        "FUNCTION public alert_limit_start(jsonb, text, timestamp with time zone) "
        "migrator",
        "FUNCTION public alert_personal_limit(text, text, text, text, uuid, uuid, "
        "jsonb, text) migrator",
        "FUNCTION public alert_channel_unsent(text) migrator",
        "FUNCTION public policy_tag_lineage_record(uuid, boolean, jsonb, jsonb) "
        "migrator",
        "FUNCTION public publish_intent_record(uuid, uuid, "
        "timestamp with time zone) migrator",
        "FUNCTION public publish_intent_abandon(uuid, uuid, "
        "timestamp with time zone) migrator",
        "FUNCTION public connector_grant_live(text, text) migrator",
        "FUNCTION public page_export_note_masking(uuid, jsonb) migrator",
        "FUNCTION public catalog_change_notify() migrator",
        "FUNCTION public job_request_api_guard() migrator",
        "FUNCTION public request_chain(uuid, text, uuid) chain_owner",
    ],
)
def test_known_executable_definitions_are_skipped(description: str) -> None:
    inventory = current_inventory()
    assert selected_toc(
        inventory + f"9999; 0 1 {description}\n".encode()
    ) == selected_toc(inventory)


NOT_VALID_CHECK = re.compile(
    r'alter\s+table\s+(?:public\.)?"?([a-z_]+)"?\s+add\s+constraint\s+"?([a-z_]+)"?'
    r"\s+check\s*\((?:[^;]*?)\)\s*not\s+valid",
    re.IGNORECASE,
)


def test_every_not_valid_check_of_a_migration_is_restored() -> None:
    # pg_dump writes a NOT VALID check as its own entry, which restore refuses
    # unless it names the check: the next such migration fails here, not in
    # the Docker restore suite.
    checks = {
        (table.lower(), name.lower())
        for path in sorted((REPOSITORY / "apps/api/drizzle").glob("*.sql"))
        for table, name in NOT_VALID_CHECK.findall(path.read_text())
    }
    assert ("audit_event", "audit_event_open_prefetch_check") in checks
    for table, name in sorted(checks):
        entry = f"9999; 2606 1 CHECK CONSTRAINT public {table} {name} migrator"
        assert name in CONSTRAINTS, name
        assert (
            entry in selected_toc(current_inventory() + f"{entry}\n".encode()).decode()
        )


def test_a_not_valid_check_is_selected() -> None:
    # pg_dump writes a NOT VALID check as its own entry, not inside its table.
    entry = (
        "9999; 2606 1 CHECK CONSTRAINT public audit_event "
        "audit_event_open_prefetch_check migrator"
    )
    assert entry in selected_toc(current_inventory() + f"{entry}\n".encode()).decode()


@pytest.mark.parametrize(
    "description",
    [
        "TABLE public forged migrator",
        "TABLE DATA public record postgres",
        "VIEW public record_published_extra migrator",
        "VIEW public record_published postgres",
        "VIEW public record_published migrator injected",
        "MATERIALIZED VIEW public record_published migrator",
        "FUNCTION public record_apply_extra(text) migrator",
        "FUNCTION other record_apply(text) migrator",
        "INDEX public notification_injected migrator",
        "CONSTRAINT public record injected_check migrator",
        "CHECK CONSTRAINT public record injected_check migrator",
        "CHECK CONSTRAINT public audit_event audit_event_open_prefetch_check postgres",
        "CHECK CONSTRAINT drizzle __drizzle_migrations "
        "__drizzle_migrations_pkey migrator",
        "TABLE public record migrator\t",
    ],
)
def test_forged_archive_inventory_still_fails_closed(description: str) -> None:
    with pytest.raises(RestoreError, match="restore_toc_refused"):
        selected_toc(current_inventory() + f"9999; 0 1 {description}\n".encode())


def test_timezone_check_uses_trusted_migration_body() -> None:
    migration = next((REPOSITORY / "apps/api/drizzle").glob("*_utc_zone.sql"))
    # The latest body. A restore creates it in an empty database, so it replaces none.
    replaced = migration.read_text()
    body = replaced[replaced.index("create or replace function") :].rstrip("\n")
    assert (
        body.replace("create or replace function", "create function", 1)
        == NOTIFICATION_TIMEZONE_PREDICATE
    )


def test_every_migration_function_is_in_the_restore_inventory() -> None:
    assert "usage_rollup" in MIGRATION_FUNCTIONS
    missing = sorted(MIGRATION_FUNCTIONS - FUNCTIONS)
    assert missing == [], (
        f"Restore refuses every backup that holds {missing}: a migration creates "
        "them and restore.py's FUNCTIONS does not name them. Add each name to "
        "FUNCTIONS in stack/runner/src/metrics_book_runner/restore.py, and its "
        "signature to test_known_executable_definitions_are_skipped."
    )


def test_every_migration_view_is_in_the_restore_inventory() -> None:
    assert "record_published" in MIGRATION_VIEWS
    missing = sorted(MIGRATION_VIEWS - VIEWS)
    assert missing == [], (
        f"Restore refuses every backup that holds {missing}: a migration creates "
        "them and restore.py's VIEWS does not name them. Add each name to VIEWS "
        "in stack/runner/src/metrics_book_runner/restore.py."
    )


@pytest.mark.parametrize("name", sorted(MIGRATION_FUNCTIONS))
def test_every_migration_function_is_skipped_on_restore(name: str) -> None:
    inventory = current_inventory()
    entry = f"9999; 0 1 FUNCTION public {name}(text) migrator\n".encode()
    assert selected_toc(inventory + entry) == selected_toc(inventory)


@pytest.mark.parametrize("name", sorted(MIGRATION_VIEWS))
def test_every_migration_view_is_skipped_on_restore(name: str) -> None:
    inventory = current_inventory()
    entry = f"9999; 0 1 VIEW public {name} migrator\n".encode()
    assert selected_toc(inventory + entry) == selected_toc(inventory)
