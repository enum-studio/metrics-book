import http.server
import json
import secrets
import shutil
import subprocess
import sys
import threading
from dataclasses import FrozenInstanceError
from pathlib import Path
from urllib.parse import quote

import pytest

from metrics_book.assets.public_documents import CHANGELOG, OPENAPI, public_document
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
        "ops_rollback_current",
        "ops_usage",
    }
    access_operations = {
        "change_access",
        "issue_password_link",
        "list_access_assignments",
        "list_access_invitations",
        "access_test",
        "list_people",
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
    action_operations = {"run_action", "get_action_send"}
    assert action_operations <= operations
    record_operations = {"list_records", "get_record_history"}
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
        "list_alert_recipients",
        "list_personal_alerts",
        "create_personal_alert",
        "create_team_alert",
        "update_team_alert",
        "delete_team_alert",
        "team_alert_history",
        "mute_team_alert",
        "remove_personal_alert",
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
    # The web's dbt model folder tree reads these; the CLI packages neither.
    model_tree_operations = {"list_models", "list_model_folder"}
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
    saved_view_operations = {
        "create_saved_view",
        "list_saved_views",
        "remove_saved_view",
    }
    assert saved_view_operations <= operations
    phase_6_operations = (
        operations
        - book_operations
        - quality_operations
        - saved_view_operations
        - warehouse_operations
        - model_operations
        - model_tree_operations
        - home_operations
        - cache_operations
        - opened_operations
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
        | warehouse_operations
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
        | (saved_usage_operations & wire._ALLOWED)
    ):
        selected = wire.operation(name)
        definition = source["paths"][selected.path][selected.method.lower()]
        assert definition["operationId"] == name
        successes = [r for s, r in definition["responses"].items() if s.startswith("2")]
        if name == "run_action":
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
        *sorted(page_operations),
        *sorted(screen_operations),
    ):
        with pytest.raises(RefusalError) as caught:
            wire.operation(name)
        assert caught.value.exit_code == 2
        assert caught.value.refusals[0].code == codes.USAGE


# Recorded wire answers use the API's spelling, including anfra column keys.
ANSWERS = json.loads("""{
  "get_metric": {"id":"metric:sales.total","name":"sales.total","label":null,
    "summary":"Sales","definition":"Sales","when_to_use":null,
    "formula":"Sum order totals.","aql":"sum(total)","dataset":"sales",
    "format":null,"owner":null,
    "tags":[],"built_from":{"anchors":[],"truncated":false},"used_by":{"anchors":[],"truncated":false},"mentions":{"anchors":[],"truncated":false},"mentioned_by":{"anchors":[],"truncated":false},
    "related_terms":[],"reports":[],
    "lineage_summary":{"marts":[],"root_columns":[],"truncated":false},
    "freshness":null,"from_template":false},
  "get_dataset": {"id":"dataset:sales","name":"sales","label":null,
    "description":null,"tags":[],"models":[],"relationships":[],"dimensions":[],
    "metrics":[],"marts":[],"truncated":false,"from_template":false},
  "get_term": {"id":"term:sales","kind":"term","name":"sales","label":null,
    "summary":null,"definition":"Sales","aliases":[],"related_metrics":[],
    "from_template":false},
  "trace_lineage": {"node":"metric:sales.total","direction":"up","level":"column",
    "depth":3,"nodes":[],"edges":[],"hidden_count":0,"truncated":false},
  "search": {"anchors":[{"kind":"metric","id":"metric:sales.total",
    "name":"sales.total","summary":"Sales","aliases":[],"from_template":false,
    "score":1.0}],"mode":"words","truncated":false},
  "query": {"result_id":"stored", "total_rows":1, "next_cursor":null,
    "csv_url":"/api/v1/downloads/synthetic.csv",
    "csv_expires_at":"2026-10-28T00:15:00Z",
    "request_id":"7c1f0a52-3a43-4c2a-9a39-5f0b8d5f2a11",
    "sql_hash":"sample","columns":[{"name":"total","fieldName":"total",
    "label":"Sales","adhoc":false,"isMeasure":true,"modelId":"sales",
    "arrow_type":{"type":"decimal","label":"Decimal","precision":38,"scale":2}}],
    "result":{"fields":["total"],"records":[["12345678901234567890.01",
    {"nested":[true,null]}]]},"has_more":false,"timings":{"steps":[],"end_ms":1},
    "link":null,"link_target":{"kind":"dataset","key":{"name":"sales"}},
    "warnings":[]}
}""")
for name in ("get_metric", "get_dataset", "get_term", "trace_lineage"):
    ANSWERS[name]["catalog"] = {
        "git_sha": "sample",
        "synced_at": "2026-10-28T00:00:00Z",
    }
# Regenerate through the real API with cli-report-contracts.test.ts --update.
ANSWERS.update(
    json.loads((Path(__file__).parent / "fixtures/reports.json").read_text())
)
ANSWERS["create_service_account_api_key"] = {
    "id": "sample",
    "account": "sample",
    "expires_at": "tomorrow",
    "key": secrets.token_urlsafe(32),
}


ANSWERS["list_catalog_tree"] = {
    "domains": [],
    "datasets": [],
    "terms": [],
    "bridge": None,
    "truncated": False,
    "catalog": {"git_sha": "sample", "synced_at": "2026-11-02T00:00:00Z"},
}


@pytest.mark.parametrize("name", ANSWERS)
def test_recorded_answers_follow_the_wire_schema(name: str) -> None:
    status = 201 if name == "create_service_account_api_key" else 200
    answer = wire.json_value(ANSWERS[name])
    before = json.dumps(answer)
    wire.validate_response(name, status, answer)
    assert json.dumps(answer) == before
    reply = wire.WireReply(status, answer, "sample", None)
    assert reply.data == answer
    assert "12345678901234567890.01" not in repr(reply)
    assert ANSWERS["create_service_account_api_key"]["key"] not in repr(reply)
    with pytest.raises(FrozenInstanceError):
        reply.__setattr__("status_code", 500)
    for invalid in (None, {"unexpected": True}, 1):
        with pytest.raises(RefusalError) as caught:
            wire.validate_response(name, status, wire.json_value(invalid))
        assert caught.value.exit_code == 1
        assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL


def test_recursive_query_values_and_camel_case_are_preserved() -> None:
    answer = json.loads(json.dumps(ANSWERS["query"]))
    assert answer["result"]["records"][0][0] == "12345678901234567890.01"
    answer["columns"][0]["field_name"] = answer["columns"][0].pop("fieldName")
    with pytest.raises(RefusalError):
        wire.validate_response("query", 200, answer)
    answer = json.loads(json.dumps(ANSWERS["query"]))
    answer["result"]["records"] = [[12.5]]
    with pytest.raises(RefusalError):
        wire.validate_response("query", 200, answer)


def test_refusal_contracts_do_not_echo_bad_data() -> None:
    wire.validate_response("search", 401, {"error": "unauthorized"})
    for status in (504, 599):
        wire.validate_response("search", status, "<html>proxy error</html>")
    with pytest.raises(RefusalError) as undocumented_success:
        wire.validate_response("search", 202, {})
    assert undocumented_success.value.refusals[0].code == codes.REMOTE_PROTOCOL
    for status in (200, 401, 302):
        with pytest.raises(RefusalError) as caught:
            wire.validate_response("search", status, {"untrusted": "do not echo this"})
        assert "do not echo this" not in str(caught.value)
        assert "do not echo this" not in repr(caught.value.refusals)


def _contract_load_probe(tmp_path: Path, reference: str, target: str = "") -> None:
    isolated = tmp_path / "isolated"
    package = isolated / "metrics_book"
    shutil.copytree(ROOT / "apps/cli/src/metrics_book", package)
    contract = package / "remote/openapi.json"
    document = json.loads((ROOT / "apps/api/openapi.json").read_text())
    document["paths"]["/api/v1/search"]["get"]["responses"]["200"]["content"][
        "application/json"
    ]["schema"] = {"$ref": reference}
    contract.write_text(json.dumps(document))
    probe = "\n".join(
        (
            "import sys",
            "target = sys.argv[1]",
            "def audit(event, args):",
            "    if event == 'open' and str(args[0]) == target:",
            "        raise RuntimeError('external reference file was opened')",
            "sys.addaudithook(audit)",
            "from metrics_book.remote.contracts import operation, validate_response",
            "from metrics_book.output.refusal import RefusalError",
            "try:",
            "    operation('search')",
            "except RefusalError:",
            "    raise SystemExit(0)",
            "validate_response('search', 200, {})",
            "raise SystemExit(1)",
        )
    )
    result = subprocess.run(
        [sys.executable, "-c", probe, target],
        cwd=isolated,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_http_references_refuse_at_load_without_requesting_them(tmp_path: Path) -> None:
    requests: list[str] = []

    class Listener(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(self.path)
            body = b'{"type":"object"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Listener)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        reference = f"http://127.0.0.1:{server.server_port}/schema"
        _contract_load_probe(tmp_path, reference)
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
    assert requests == []


def test_file_references_refuse_at_load_without_opening_the_file(
    tmp_path: Path,
) -> None:
    target = tmp_path / "external-schema.json"
    target.write_text('{"type":"object"}')
    _contract_load_probe(tmp_path, target.as_uri(), str(target))


@pytest.mark.parametrize(
    "value",
    [
        "a b",
        "a%b",
        "a?b",
        "a#b",
        "a/b",
        "template:shop@1/metric:sales.total",
        "%2F",
        "%252e%252e",
    ],
)
def test_path_segments_are_encoded_once(value: str) -> None:
    assert wire.operation_path(
        "get_metric", {"name": value}
    ) == "/api/v1/metrics/" + quote(value, safe="")
    assert wire.operation_path(
        "trace_lineage", {"node": value}
    ) == "/api/v1/lineage/" + quote(value, safe="")


def test_report_folders_and_multiple_parameters() -> None:
    assert (
        wire.operation_path("get_report_definition", {"path": "sales/daily %?#.html"})
        == "/api/v1/reports/sales/daily%20%25%3F%23.html/definition"
    )
    assert (
        wire.operation_path("revoke_service_account_key", {"name": "a/b", "kid": "x%y"})
        == "/api/v1/admin/service-accounts/a%2Fb/keys/x%25y"
    )
    assert wire.operation_path("search") == "/api/v1/search"


@pytest.mark.parametrize(
    "value",
    [
        "",
        ".",
        "..",
        "/absolute.html",
        "//host/x",
        "a//b",
        "a/./b",
        "a/../b",
        "a/",
        "a\\b",
        "a\x00b",
        "C:/x.html",
        "\ud800",
    ],
)
def test_report_traversal_refuses(value: str) -> None:
    with pytest.raises(RefusalError) as caught:
        wire.operation_path("get_report", {"path": value})
    assert caught.value.exit_code == 2


@pytest.mark.parametrize(
    "parameters",
    [
        None,
        {},
        {"wrong": "x"},
        {"name": "x", "extra": "y"},
        {"name": "."},
        {"name": "x" * 1025},
    ],
)
def test_path_parameters_must_match_exactly(parameters: dict[str, str] | None) -> None:
    with pytest.raises(RefusalError):
        wire.operation_path("get_metric", parameters)


def test_request_validation_uses_documented_wire_types() -> None:
    wire.validate_request(
        "search",
        parameters={
            "q": "sales",
            "limit": "50",
            "kinds": "metric,dataset",
            "include_templates": "false",
        },
    )
    wire.validate_request(
        "trace_lineage",
        parameters={"direction": "up", "level": "column", "depth": "10"},
    )
    wire.validate_request(
        "query", body={"dataset": "sales", "aql": "sales", "limit": 50000}
    )
    wire.validate_request("create_service_account_api_key")
    wire.validate_request(
        "create_service_account_api_key", body={"expires_in_days": 91}
    )
    wire.validate_request(
        "add_service_account_key", body={"kty": "OKP", "crv": "Ed25519", "x": "public"}
    )
    for parameters in (
        {},
        {"q": ""},
        {"q": "x", "limit": "51"},
        {"q": "x", "limit": "true"},
        {"q": "x", "include_templates": "yes"},
        {"q": "x", "extra": "x"},
    ):
        with pytest.raises(RefusalError) as caught:
            wire.validate_request("search", parameters=parameters)
        refusal = caught.value.refusals[0]
        assert caught.value.exit_code == 2
        assert refusal.code == codes.USAGE and refusal.field and refusal.suggestion
    for body in (
        None,
        {"dataset": "sales", "aql": "x", "limit": True},
        {"dataset": "sales", "aql": "x", "limit": 50001},
    ):
        with pytest.raises(RefusalError):
            wire.validate_request("query", body=wire.json_value(body))
    with pytest.raises(RefusalError):
        wire.validate_request("list_reports", body={})


@pytest.mark.parametrize(
    "value",
    [object(), {1: "x"}, (1,), float("nan"), float("inf"), {"nested": [object()]}],
)
def test_json_edge_rejects_non_json(value: object) -> None:
    with pytest.raises(RefusalError) as caught:
        wire.json_value(value)
    assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
    assert wire.json_value(True) is True


def test_checkout_reads_both_canonical_public_documents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in (OPENAPI, CHANGELOG):
        embedded = tmp_path / name
        embedded.parent.mkdir(parents=True)
        embedded.write_text("stale package copy")
    monkeypatch.setattr(
        "metrics_book.assets.public_documents.files", lambda _: tmp_path
    )
    assert (
        public_document(OPENAPI).read_text()
        == (ROOT / "apps/api/openapi.json").read_text()
    )
    assert (
        public_document(CHANGELOG).read_text()
        == (ROOT / "apps/docs/src/content/docs/changelog.md").read_text()
    )


def test_stored_operations_are_exact_and_unknown_still_refuses() -> None:
    for name, suffix in (("read_query_result", ""), ("download_query_result", ".csv")):
        selected = wire.operation(name)
        assert selected.method == "GET"
        assert selected.path == "/api/v1/query-results/{id}" + suffix
        assert wire.operation_path(name, {"id": "stored"}) == (
            "/api/v1/query-results/stored" + suffix
        )
    with pytest.raises(RefusalError) as caught:
        wire.operation("download_query_result_link")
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
