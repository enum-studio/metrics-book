import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import records
from metrics_book.commands.records import orphans_data, orphans_text, records_text
from metrics_book.output.result import Result
from metrics_book.remote import contracts

RECORD = {
    "id": "6f1c2d3e-0000-4000-8000-000000000000",
    "key": "P-1",
    "fields": {"text": "called | twice"},
    "author": 'a"b',
    "version": 2,
    "hidden": True,
    "metric": None,
    "from": None,
    "to": None,
    "narrow": {},
    "created_at": "2026-11-24T10:00:00.000Z",
    "updated_at": "2026-11-24T11:00:00.000Z",
}


def test_orphan_report_shows_checked_and_unpublished_types() -> None:
    detail = {
        "types": {
            "customer_note": {"count": 2, "keys": ["C-2", "C-9"]},
            "private_note": {"not_checked": "publish is off"},
        }
    }
    values = {"status": "passed", "detail": json.dumps(detail)}
    data = orphans_data({"items": [{"kind": "records_orphans", "values": values}]})
    text = orphans_text(data)
    assert "customer_note: 2" in text and "C-9" in text
    assert "private_note: not checked (publish is off)" in text
    assert orphans_data({"items": []}) is None
    assert contracts.operation_path("ops_run", {"id": "last_passed"}).endswith(
        "/last_passed"
    )
    result = CliRunner().invoke(app, ["records", "orphans", "--help"])
    assert result.exit_code == 0


def test_records_text_marks_hidden_versions_and_escapes_values() -> None:
    text = records_text({"records": [RECORD]})
    assert "Version: 2 (hidden)" in text
    assert 'Author: "a\\"b"' in text
    assert "called | twice" in text
    assert records_text({"records": []}) == "No records."


def test_record_operations_are_packaged_with_their_paths() -> None:
    listing = contracts.operation("list_records", json_response=True)
    assert (listing.method, listing.path) == ("GET", "/api/v1/records/{type}")
    history = contracts.operation("get_record_history", json_response=True)
    assert history.path == "/api/v1/records/{type}/{id}/history"
    contracts.validate_request("list_records", parameters={"keys": "a,b"})


def test_records_commands_show_their_usage() -> None:
    runner = CliRunner()
    for command in (["list", "--help"], ["history", "--help"]):
        result = runner.invoke(app, ["records", *command])
        assert result.exit_code == 0, result.output
    refused = runner.invoke(app, ["records", "list", "partner_note", "--json"])
    assert refused.exit_code == 2
    assert json.loads(refused.stdout)["refusals"][0]["code"] == "usage"


def test_records_list_preserves_commas_inside_entity_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def read(operation: str, **options: object) -> Result:
        assert operation == "list_records"
        assert options["parameters"] == {"keys_json": '["a,b", "a"]'}
        return Result(details={"data": {"records": []}})

    monkeypatch.setattr(records, "execute_read", read)
    result = CliRunner().invoke(
        app, ["records", "list", "partner_note", "--key", "a,b", "--key", "a", "--json"]
    )
    assert result.exit_code == 0, result.output


def test_orphan_report_can_hold_counts_without_visible_keys() -> None:
    assert (
        orphans_text({"status": "passed", "types": {"customer_note": {"count": 2}}})
        == "Check: passed\ncustomer_note: 2"
    )
    text = orphans_text(
        {
            "status": "failed",
            "types": {"error": {"code": "warehouse_unavailable"}},
            "error": {"code": "records.orphans_failed"},
        }
    )
    assert "error: failed (warehouse_unavailable)" in text
    assert "records.orphans_failed" in text


def test_records_orphans_runs_through_the_real_parser(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def read(operation: str, **options: object) -> Result:
        assert operation == "ops_run"
        assert options["path_parameters"] == {"id": "last_passed"}
        return Result(
            details={
                "data": {
                    "items": [
                        {
                            "kind": "records_orphans",
                            "values": {
                                "status": "passed",
                                "detail": '{"types":{"customer_note":{"count":1}}}',
                            },
                        }
                    ]
                }
            }
        )

    monkeypatch.setattr(records, "execute_read", read)
    result = CliRunner().invoke(app, ["records", "orphans", "--json"])
    assert result.exit_code == 0, result.output
    answer = json.loads(result.stdout)
    assert answer["command"] == "records orphans"
    assert answer["data"]["types"]["customer_note"] == {"count": 1}
