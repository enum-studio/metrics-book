import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import contracts as wire

OPS_PATHS = {
    "ops_top": ("GET", "/api/v1/ops/top"),
    "ops_run": ("GET", "/api/v1/ops/runs/{id}"),
    "ops_queries": ("GET", "/api/v1/ops/queries"),
    "ops_diff": ("GET", "/api/v1/ops/diff/{sha}"),
    "ops_doctor": ("GET", "/api/v1/ops/doctor"),
    "ops_whoami": ("GET", "/api/v1/ops/whoami"),
    "ops_check": ("GET", "/api/v1/ops/check"),
    "ops_disk_report": ("GET", "/api/v1/ops/disk/{request_id}"),
    "ops_enqueue_job": ("POST", "/api/v1/ops/jobs/{job}"),
    "ops_request": ("GET", "/api/v1/ops/requests/{id}"),
    "read_audit": ("GET", "/api/v1/admin/audit"),
}
PHASE_6 = {
    "search",
    "get_metric",
    "get_dataset",
    "get_term",
    "trace_lineage",
    "query",
    "read_query_result",
    "download_query_result",
    "list_reports",
    "get_report",
    "get_report_definition",
    "list_connections",
    "revoke_connection",
    "add_service_account_key",
    "revoke_service_account_key",
    "create_service_account_api_key",
    "revoke_service_account_api_key",
}


def test_ops_request_and_audit_are_packaged_operations() -> None:
    for name, (method, path) in OPS_PATHS.items():
        selected = wire.operation(name, json_response=True)
        assert (selected.method, selected.path) == (method, path)
    assert {wire.operation(name).operation_id for name in PHASE_6} == PHASE_6
    with pytest.raises(RefusalError):
        wire.operation("ops_metrics")
    # These wire shapes are also validated with live replies by the API tests.
    report = wire.json_value(
        {
            "as_of": "2026-10-28T12:00:00Z",
            "git_sha": "ece2a54d",
            "items": [],
            "checks": [],
            "next_cursor": None,
        }
    )
    request = wire.json_value(
        {
            "request_id": "50f0d235-7495-4000-8000-000000000002",
            "run_id": None,
            "status": "queued",
            "result": None,
        }
    )
    for name in OPS_PATHS:
        if name == "read_audit":
            answer = wire.json_value({"events": [], "next_cursor": None})
        elif name == "ops_queries":
            answer = {**report, "window": {"count": 0, "p95_ms": None}}
        elif name == "ops_whoami":
            answer = {"id": "agent_readonly", "kind": "service_account", "roles": []}
        elif name == "ops_run":
            answer = {**report, "started_at": "2026-10-28T11:00:00.000Z"}
        elif name in {"ops_request", "ops_enqueue_job"}:
            answer = request
        else:
            answer = report
        wire.validate_response(name, 202 if name == "ops_enqueue_job" else 200, answer)
        with pytest.raises(RefusalError) as caught:
            wire.validate_response(name, 200, {"unexpected": True})
        assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
    wire.validate_response(
        "ops_enqueue_job",
        403,
        {
            "error": "ops_scope_required",
            "message": "Queuing a job requires ops:write.",
            "field": "scope",
            "value": "metrics:read",
            "rule": "Require ops:write.",
            "suggestion": "Run mb login --scope 'metrics:read ops:write'.",
        },
    )


@pytest.mark.parametrize(
    "time",
    [
        "2026-10-28T12:00Z",
        "2026-10-28T12:00:01.123456+01:00",
        "2024-02-29T00:00:00Z",
    ],
)
def test_audit_accepts_zoned_times(time: str) -> None:
    wire.validate_request("read_audit", parameters={"from": time, "to": time})


@pytest.mark.parametrize(
    "parameters",
    [
        {"from": "2026-10-28T12:00:00"},
        {"to": "2026-02-30T00:00:00Z"},
        {"from": "2026-02-29T00:00:00Z"},
        {"limit": "201"},
        {"limit": "0"},
        {"decision": "unknown"},
        {"extra": "hidden"},
    ],
)
def test_audit_packaged_parameters_refuse_misuse(parameters: dict[str, str]) -> None:
    with pytest.raises(RefusalError) as caught:
        wire.validate_request("read_audit", parameters=parameters)
    assert caught.value.exit_code == 2
    assert caught.value.refusals[0].field in (*parameters, "parameters")


def test_ops_result_codes_are_published() -> None:
    from pathlib import Path

    from metrics_book.assets.public_documents import OPENAPI, public_document

    document = (
        Path(__file__).resolve().parents[4]
        / "apps/docs/src/content/docs/reference/cli/refusal-codes.md"
    ).read_text()
    assert public_document(OPENAPI).is_file()
    for name, code in {
        "OPS_PENDING": "ops.pending",
        "OPS_CHECK": "ops.check_failed",
        "OPS_REQUEST_FAILED": "ops.request_failed",
        "OPS_WRITE_UNCERTAIN": "ops.write_uncertain",
    }.items():
        assert getattr(codes, name) == code
        assert f"`{code}`" in document
