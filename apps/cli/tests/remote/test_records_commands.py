import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import records
from metrics_book.commands.records import orphans_data, orphans_text, records_text
from metrics_book.output.refusal import RefusalError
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
    named = records_text({"records": [{**RECORD, "author_name": "Ada | Byron"}]})
    assert 'Author: "Ada | Byron" ("a\\"b")' in named
    note = records_text(
        {"records": [{**NOTE, "author_name": None, "author": "account-1"}]}
    )
    assert note.endswith('Black week\nAuthor: "account-1"')
    assert "called | twice" in text
    assert records_text({"records": []}) == "No records."


@pytest.mark.parametrize(
    "operation", ["list_records", "find_records", "get_record_history"]
)
def test_a_record_from_an_api_without_author_names_is_read(operation: str) -> None:
    older = {
        "records": [{**RECORD, "attach_grain": None}],
        **({"next_cursor": None} if operation == "find_records" else {}),
    }
    contracts.validate_response(operation, 200, older)
    assert 'Author: "a\\"b"' in records_text(older)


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
    refused = runner.invoke(
        app, ["records", "list", "partner_note", "--narrow", "a=b", "--json"]
    )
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


NOTE = {
    "id": "6f1c2d3e-0000-4000-8000-000000000001",
    "metric": "revenue",
    "from": "2026-11-01",
    "to": "2026-11-03",
    "narrow": {"channel": "web"},
    "fields": {"text": "Black week"},
    "author": "a",
    "author_name": "Sam Reyes",
    "version": 1,
}


def run_list(
    monkeypatch: pytest.MonkeyPatch, *arguments: str
) -> tuple[int, dict[str, object], str]:
    seen: dict[str, object] = {}

    def read(operation: str, **options: object) -> Result:
        seen.update(options)
        return Result(details={"data": {"records": [NOTE]}})

    monkeypatch.setattr(records, "execute_read", read)
    result = CliRunner().invoke(app, ["records", "list", "annotation", *arguments])
    return result.exit_code, seen, result.stdout


def test_records_list_reads_an_attach_type_by_metric_and_range(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    code, seen, out = run_list(
        monkeypatch,
        *("--metric", "revenue", "--from", "2026-01-01", "--to", "2026-12-31"),
        *("--narrow", "channel=web", "--include-narrower"),
    )
    assert code == 0, out
    assert seen["parameters"] == {
        "metric": "revenue",
        "from": "2026-01-01",
        "to": "2026-12-31",
        "narrow.channel": "web",
        "include_narrower": "true",
    }
    assert (
        f"Id: {NOTE['id']}\n2026-11-01 to 2026-11-03 [channel=web]: Black week\n"
        'Author: "Sam Reyes" ("a")' in out
    )


def test_records_list_refuses_mixed_or_malformed_options(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for arguments in (
        ["--key", "a", "--metric", "revenue"],
        ["--metric", "revenue", "--from", "2026-01-01"],
        ["--metric", "m", "--from", "2026-01-01", "--to", "2026-01-02", "--narrow=c"],
        ["--from", "2026-01-01", "--key", "a"],
    ):
        code, _, out = run_list(monkeypatch, *arguments, "--json")
        assert code == 2, arguments
        assert json.loads(out)["refusals"][0]["code"] == "usage"


def test_list_records_accepts_narrow_keys_only_in_their_shape() -> None:
    base = {"metric": "m", "from": "2026-01-01", "to": "2026-01-02"}
    for good in ("narrow.channel_2", "narrow.orders.country"):
        contracts.validate_request(
            "list_records",
            parameters={**base, good: "web", "include_narrower": "true"},
        )
    for bad in ("narrow.", "narrow.a-b", "narrow.a..b", "narrow.a.", "other"):
        with pytest.raises(RefusalError):
            contracts.validate_request("list_records", parameters={**base, bad: "x"})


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


def run_find(
    monkeypatch: pytest.MonkeyPatch, *arguments: str
) -> tuple[int, dict[str, object], str, str]:
    seen: dict[str, object] = {}
    operations: list[str] = []

    def read(operation: str, **options: object) -> Result:
        operations.append(operation)
        seen.update(options)
        return Result(
            details={"data": {"records": [NOTE], "next_cursor": "2026-12-01_x"}}
        )

    monkeypatch.setattr(records, "execute_read", read)
    result = CliRunner().invoke(app, ["records", "list", "follow_up", *arguments])
    return result.exit_code, seen, result.stdout, ",".join(operations)


def test_records_list_filters_and_pages_through_the_find_route(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    code, seen, out, operation = run_find(
        monkeypatch,
        *("--where", "status=open", "--where", "kind=gap", "--page-size", "50"),
        *("--metric", "revenue", "--from", "2026-01-01", "--to", "2026-12-31"),
        *(
            "--cursor",
            "2026-12-01T00:00:00.000000Z_6f1c2d3e-0000-4000-8000-000000000000",
        ),
    )
    assert code == 0, out
    assert operation == "find_records"
    assert seen["path_parameters"] == {"type": "follow_up"}
    assert seen["parameters"] == {
        "where.status": "open",
        "where.kind": "gap",
        "metric": "revenue",
        "from": "2026-01-01",
        "to": "2026-12-31",
        "page_size": "50",
        "cursor": "2026-12-01T00:00:00.000000Z_6f1c2d3e-0000-4000-8000-000000000000",
    }
    assert "Next page: --cursor 2026-12-01_x" in out


def test_records_list_without_keys_or_metric_lists_the_whole_type(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    code, seen, out, operation = run_find(monkeypatch)
    assert (code, operation, seen["parameters"]) == (0, "find_records", {}), out
    code, seen, out, operation = run_find(monkeypatch, "--key", "P-1")
    assert operation == "list_records", out


def test_records_list_refuses_malformed_filters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for arguments in (
        ["--where", "status"],
        ["--where", "Status=open"],
        ["--where", "status=open", "--where", "status=done"],
        ["--where", "status=open", "--key", "a", "--key", "b"],
        ["--where", "status=open", "--from", "2026-01-01"],
        ["--where", "status=open", "--narrow", "c=d"],
    ):
        code, _, out, _ = run_find(monkeypatch, *arguments, "--json")
        assert code == 2, arguments
        assert json.loads(out)["refusals"][0]["code"] == "usage"


def test_find_records_accepts_where_keys_only_in_their_shape() -> None:
    contracts.validate_request(
        "find_records", parameters={"where.status": "open", "page_size": "5"}
    )
    for bad in ("where.", "where.Status", "where.a-b", "other"):
        with pytest.raises(RefusalError):
            contracts.validate_request("find_records", parameters={bad: "x"})
