"""The API contract, apps/api/openapi.json, stays one the CLI can read.

These read two files and start nothing, so they run in the fast suite: in every
`mb check`, in the pull request gate and before a release. How the CLI treats a
reply or a request is tested in remote/test_remote_contracts.py.
"""

import json
from pathlib import Path

import pytest

from metrics_book.assets.public_documents import OPENAPI, public_document
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import contracts as wire

ROOT = Path(__file__).resolve().parents[4]


def test_every_phase_6_operation_has_a_response_contract() -> None:
    source = json.loads((ROOT / "apps/api/openapi.json").read_text())
    packaged = json.loads(public_document(OPENAPI).read_text())
    assert packaged == source
    operations = {
        entry["operationId"]
        for methods in source["paths"].values()
        for entry in methods.values()
    } - {
        "read_audit",
        "download_query_link",
        "get_me",
        "set_preferences",
        "exchange_page_export_render",
    }
    ops_operations = {name for name in operations if name.startswith("ops_")}
    assert ops_operations == {
        "ops_metrics",
        "ops_top",
        "ops_run",
        "ops_queries",
        "ops_diff",
        "ops_doctor",
        "ops_whoami",
        "ops_check",
        "ops_disk_report",
        "ops_enqueue_job",
        "ops_request",
        "ops_chain",
        "ops_start_chain",
        "ops_rollback_current",
        "ops_usage",
    }
    access_operations = {
        "change_access",
        "preview_access_change",
        "issue_password_link",
        "list_access_pauses",
        "pause_access",
        "resume_access",
        "list_access_assignments",
        "list_access_invitations",
        "list_access_roles",
        "access_test",
        "list_people",
        "get_person_access",
        "list_action_rights",
        "get_person_actions",
        "list_role_assistants",
        "get_person_assistants",
    }
    assert access_operations <= operations
    curation_operations = {
        "change_team_curation",
        "list_alert_editors",
        "set_alert_editors",
        "get_curated_team",
        "get_own_home",
        "list_curated_teams",
    }
    assert curation_operations <= operations
    screen_operations = {
        "approve_request",
        "decline_request",
        "list_own_requests",
        "choose_assistant_app",
        "context_impersonation",
        "list_own_connections",
        "list_service_accounts",
        "revoke_own_connection",
        "sign_out_everywhere",
        "start_impersonation",
        "stop_impersonation",
    }
    assert screen_operations <= operations
    assert wire.operation("ops_queries").method == "GET"
    sync_operations = {"list_syncs", "sync_status", "sync_run", "sync_discard"}
    assert sync_operations <= operations
    action_operations = {
        "get_request",
        "run_action",
        "get_action_limits",
        "get_action_send",
        "continue_action_send",
        "list_action_sends",
    }
    assert action_operations <= operations
    record_operations = {"list_records", "find_records", "get_record_history"}
    assert record_operations <= operations
    page_operations = {"get_page", "get_shell", "evaluate_alerts"}
    assert page_operations <= operations
    preview_operations = {"get_page_preview"}
    assert preview_operations <= operations
    export_operations = {"export_page", "get_page_export"}
    assert export_operations <= operations
    # mb pages plan asks the page read for its plan (JSON) and, measured, reads
    # its NDJSON stream.
    page_read_operations = {"read_page"}
    assert page_read_operations <= operations
    page_read = wire.operation("read_page")
    assert page_read.method == "POST"
    assert set(
        source["paths"][page_read.path]["post"]["responses"]["200"]["content"]
    ) == {"application/json", "application/x-ndjson"}
    assert wire.operation("export_page").method == "POST"
    assert wire.operation("get_page_export").method == "GET"
    owners_operations = {
        "get_metric_owners",
        "list_metric_owners",
        "set_metric_owner",
        "unset_metric_owner",
        "set_person_title",
        "follow_metric",
        "unfollow_metric",
        "list_metric_follows",
    }
    assert owners_operations <= operations
    assert wire.operation("set_metric_owner").method == "PUT"
    alert_operations = {
        "test_alert",
        "preview_alert",
        "list_alert_recipients",
        "find_alert_recipient",
        "list_personal_alerts",
        "create_personal_alert",
        "create_team_alert",
        "update_team_alert",
        "delete_team_alert",
        "team_alert_history",
        "mute_team_alert",
        "remove_personal_alert",
        "reset_personal_alert",
        "set_personal_alert_limit",
        "reset_team_alert",
    }
    inbox_operations = {
        "get_notification_settings",
        "set_notification_settings",
        "list_notifications",
        "read_notification",
        "read_notifications",
        "count_notifications",
    }
    assert alert_operations | inbox_operations <= operations
    personal_operations = {"my_metrics"}
    assert personal_operations <= operations
    goals_operations = {"get_goals"}
    assert goals_operations <= operations
    assert wire.operation("get_goals").method == "GET"
    assert wire.operation("get_goals").path == "/api/v1/goals"
    model_operations = {
        "get_model_sql",
        "get_model_tests",
        "get_model_preview",
        "get_model_profile",
        "request_model_profile",
    }
    assert model_operations <= operations
    # The web's dbt model pages read these; the CLI packages none.
    model_tree_operations = {"list_models", "list_model_folder", "list_model_pages"}
    assert model_tree_operations <= operations
    assert not model_tree_operations & wire._ALLOWED
    # The web's home records recents and saves its layout; the CLI packages neither.
    home_operations = {"record_visit", "set_home_preferences"}
    assert home_operations <= operations
    assert not home_operations & wire._ALLOWED
    # The web asks whether a tab's kept answers still hold; the CLI keeps none.
    cache_operations = {"get_cache"}
    assert cache_operations <= operations
    assert not cache_operations & wire._ALLOWED
    # The browser says which page it read ahead was opened; the CLI reads none ahead.
    opened_operations = {"open_prefetched_page"}
    assert opened_operations <= operations
    assert not opened_operations & wire._ALLOWED
    # mb secrets status reads the names the containers report on, with secrets:read.
    # Their hints are a browser session's alone: no token gets them.
    secret_operations = {"list_secrets", "read_secret_hints"}
    assert secret_operations <= operations
    assert secret_operations & wire._ALLOWED == {"list_secrets"}
    assert wire.operation("list_secrets").method == "GET"
    assert wire.operation("list_secrets").path == "/api/v1/admin/secrets"
    pipeline_operations = {
        "list_catalog_sources",
        "list_catalog_syncs",
        "get_raw_table_preview",
        "get_raw_table_profile",
    }
    assert pipeline_operations <= operations
    # mb labels reads and edits the project's own files, so the CLI packages
    # no label operation; the web and MCP read these routes.
    label_operations = {"list_labels", "get_label"}
    assert label_operations <= operations
    # mb tags reads and edits the project's own files too, where a policy tag
    # and what carries it are declared; the web and MCP read the published
    # catalog, as far as the caller may see it.
    policy_tag_operations = {
        "list_policy_tags",
        "get_policy_tag",
        "list_policy_tag_people",
    }
    assert policy_tag_operations <= operations
    pin_operations = {"list_pins", "add_pin", "remove_pin", "reorder_pins"}
    saved_operations = {
        "list_saved",
        "get_saved_state",
        "list_saved_views",
        "create_saved_view",
        "remove_saved_view",
        "create_saved_folder",
        "update_saved_folder",
        "delete_saved_folder",
        "restore_saved_folder",
        "save_item",
        "save_block",
        "update_saved_item",
        "remove_saved_item",
    }
    question_operations = {
        "list_questions",
        "get_question",
        "ask_question",
        "edit_question",
        "delete_question",
        "answer_question",
        "edit_answer",
        "delete_answer",
        "verify_answer",
        "unverify_answer",
        "request_question_docs",
        "close_question_docs",
        "list_question_docs_gaps",
        "question_summary",
        "list_resource_answers",
    }
    usage_operations = {"get_usage", "list_usage", "get_usage_report"}
    saved_usage_operations = (
        pin_operations | saved_operations | question_operations | usage_operations
    )
    assert saved_usage_operations <= operations
    warehouse_operations = {
        "get_warehouse_resources",
        "set_warehouse_resources",
        "reset_warehouse_resources",
    }
    assert warehouse_operations <= operations
    # A person's own use of Ask AI is the web app's; mb reads and sets the
    # limits, as an administrator.
    ask_operations = {
        "get_ask_use",
        "get_ask_limits",
        "set_ask_limits",
        "ask",
        "read_ask_block",
        "rate_ask",
        "get_prepared_questions",
    }
    assert ask_operations <= operations
    assert ask_operations & wire._ALLOWED == {"get_ask_limits", "set_ask_limits"}
    # The guides and quality reads are served to the web and MCP; the CLI
    # packages only get_quality, for mb quality.
    book_operations = {
        "get_book",
        "get_book_area",
        "get_metric_bridge",
        "get_metric_drivers",
    }
    assert book_operations <= operations
    quality_operations = {"get_quality", "get_resource_quality"}
    assert quality_operations <= operations
    # The contract itself: the OpenAPI document and the brand schema.
    contract_operations = {"get_openapi", "get_brand_schema"}
    assert contract_operations <= operations
    # A street map's tiles, which only a drawn map reads.
    map_operations = {"get_map_tile", "get_map_tiles"}
    assert map_operations <= operations
    saved_view_operations = {
        "create_saved_view",
        "list_saved_views",
        "remove_saved_view",
    }
    assert saved_view_operations <= operations
    rows_operations = {"list_metric_rows"}
    assert rows_operations <= operations
    # An app's own callers, never mb: a person's browser asks for the token that
    # says who they are to the app, and the app's page or server asks a read its
    # file declares, with the app's own account or the person's session, which also
    # asks for the words of those reads' metrics. A login
    # of the CLI is neither. The app's own account sets and ends work and reads
    # the app's people, and a person's browser reads what waits for them. Each
    # answers one JSON shape.
    app_operations = {
        "create_app_token",
        "read_app_data",
        "read_app_metrics",
        "set_app_work",
        "end_app_work",
        "list_app_people",
        "list_own_work",
    }
    assert app_operations <= operations
    assert not app_operations & wire._ALLOWED
    answers = {
        entry["operationId"]: [
            reply["content"]["application/json"]["schema"]
            for status, reply in entry["responses"].items()
            if status.startswith("2")
        ]
        for methods in source["paths"].values()
        for entry in methods.values()
        if entry["operationId"] in app_operations
    }
    assert {name: len(found) for name, found in answers.items()} == dict.fromkeys(
        app_operations, 1
    )
    phase_6_operations = (
        operations
        - rows_operations
        - app_operations
        - book_operations
        - quality_operations
        - map_operations
        - saved_view_operations
        - warehouse_operations
        - ask_operations
        - model_operations
        - model_tree_operations
        - home_operations
        - cache_operations
        - opened_operations
        - secret_operations
        - pipeline_operations
        - label_operations
        - policy_tag_operations
        - personal_operations
        - goals_operations
        - alert_operations
        - inbox_operations
        - owners_operations
        - page_operations
        - preview_operations
        - export_operations
        - page_read_operations
        - record_operations
        - action_operations
        - ops_operations
        - screen_operations
        - access_operations
        - curation_operations
        - sync_operations
        - saved_usage_operations
        - contract_operations
    )
    assert len(phase_6_operations) == 21
    for name in (
        phase_6_operations
        | rows_operations
        | warehouse_operations
        | {"get_ask_limits", "set_ask_limits"}
        | (ops_operations - {"ops_metrics"})
        | {"read_audit"}
        | access_operations
        | curation_operations
        | owners_operations
        | sync_operations
        | record_operations
        | action_operations
        | preview_operations
        | alert_operations
        | inbox_operations
        | model_operations
        | pipeline_operations
        | personal_operations
        | {"list_secrets"}
        | (saved_usage_operations & wire._ALLOWED)
    ):
        selected = wire.operation(name)
        definition = source["paths"][selected.path][selected.method.lower()]
        assert definition["operationId"] == name
        successes = [r for s, r in definition["responses"].items() if s.startswith("2")]
        # 200 is a dry run, or a press sent before; 202 a send that waits its turn.
        if name in {"run_action", "continue_action_send"}:
            assert {
                status for status in definition["responses"] if status.startswith("2")
            } == {"200", "202"}
        else:
            assert len(successes) == 1
        media = (
            "text/csv"
            if name == "download_query_result"
            else "image/png"
            if name in {"get_report_preview", "get_page_preview"}
            else "application/json"
        )
        for success in successes:
            assert success["content"][media]["schema"]
    for name in (
        "get_me",
        "set_preferences",
        "ops",
        "unknown",
        "device_code",
        "download_query_link",
        "ops_metrics",
        # mb quality --questions reads a page as its reader gets it.
        *sorted(page_operations - {"get_page"}),
        *sorted(screen_operations),
    ):
        with pytest.raises(RefusalError) as caught:
            wire.operation(name)
        assert caught.value.exit_code == 2
        assert caught.value.refusals[0].code == codes.USAGE


def test_only_a_download_refuses_a_json_call() -> None:
    refused = set()
    without_content = set()
    for name in wire._ALLOWED:
        for status, reply in wire._definition(name)["responses"].items():
            if status.startswith("2") and "content" not in reply:
                without_content.add((name, status))
        try:
            wire.operation(name, json_response=True)
        except RefusalError as error:
            assert error.refusals[0].code == codes.USAGE
            refused.add(name)
    assert refused == {
        "download_query_result",
        "get_page_export",
        "get_page_preview",
        "get_report_preview",
    }
    # A browser's read ahead of a click; mb never asks for one, so it refuses
    # this reply as remote.protocol. Decide the same for any name added here.
    assert without_content == {("read_page", "204")}
