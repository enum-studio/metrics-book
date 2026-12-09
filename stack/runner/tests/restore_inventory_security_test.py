import json
import re

import pytest
from runner_support import REPOSITORY

from metrics_book_runner.restore import (
    FUNCTIONS,
    NOTIFICATION_TIMEZONE_PREDICATE,
    RestoreError,
    selected_toc,
)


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
        "action_send",
        "action_send_grant",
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
        "FUNCTION public policy_tag_lineage_record(uuid, boolean, jsonb, jsonb) "
        "migrator",
        "FUNCTION public publish_intent_record(uuid, uuid, "
        "timestamp with time zone) migrator",
        "FUNCTION public publish_intent_abandon(uuid, uuid, "
        "timestamp with time zone) migrator",
        "FUNCTION public connector_grant_live(text, text) migrator",
    ],
)
def test_known_executable_definitions_are_skipped(description: str) -> None:
    inventory = current_inventory()
    assert selected_toc(
        inventory + f"9999; 0 1 {description}\n".encode()
    ) == selected_toc(inventory)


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
        "TABLE public record migrator\t",
    ],
)
def test_forged_archive_inventory_still_fails_closed(description: str) -> None:
    with pytest.raises(RestoreError, match="restore_toc_refused"):
        selected_toc(current_inventory() + f"9999; 0 1 {description}\n".encode())


def test_timezone_check_uses_trusted_migration_body() -> None:
    migration = next((REPOSITORY / "apps/api/drizzle").glob("0049_*.sql"))
    assert (
        migration.read_text().split("\n--> statement-breakpoint", 1)[0]
        == NOTIFICATION_TIMEZONE_PREDICATE
    )


def test_every_migration_function_is_in_the_restore_inventory() -> None:
    created = {
        name.lower()
        for path in (REPOSITORY / "apps/api/drizzle").glob("*.sql")
        for name in re.findall(
            r"create\s+(?:or\s+replace\s+)?function\s+public\.([a-z_][a-z0-9_]*)",
            path.read_text(),
            flags=re.IGNORECASE,
        )
    }
    assert "usage_rollup" in created
    assert sorted(created - FUNCTIONS) == []
