import json
import secrets
import threading
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes

ID = "4fca0f3e-4b1c-4d63-9d3c-0d7c5a3b9f10"
ROWS = {
    "total": 2,
    "listed": 2,
    "left_out": 0,
    "sum": "900719925474.0993",
    "share": None,
    "columns": [
        {
            "name": name,
            "label": name,
            "field": f"orders.{name}",
            "type": "text",
            "role": role,
            "mask": None,
            "shown": True,
            "link": None,
        }
        for name, role in (("order_id", "key"), ("amount", "value"))
    ],
    "hidden_columns": [],
    "dropped_columns": [],
    "unchecked_columns": [],
    "records": [["A\x1b[31m1", "900719925474.0992"], ["A2", "0.0001"]],
    "result_id": ID,
    "next_cursor": None,
    "csv_url": "https://metrics.example.com/api/v1/downloads/link",
    "csv_expires_at": "2026-12-16T12:00:00.000Z",
    "aql": "explore {}",
}
ANSWER: dict[str, object] = {
    "metric": {
        "id": "metric:shop.sales",
        "name": "sales",
        "label": "Sales",
        "dataset": "shop",
        "format": None,
    },
    "value": "900719925474.0993",
    "parts": [{"name": "sales", "label": "Sales", "listed": True}],
    "part": {
        "name": "sales",
        "label": "Sales",
        "format": None,
        "value": "900719925474.0993",
        "how": "sum",
    },
    "status": "adds_up",
    "reason": None,
    "held_to": None,
    "rows": ROWS,
}
NO_LIST: dict[str, object] = {
    **ANSWER,
    "status": "none",
    "rows": None,
    "reason": {
        "code": "masked_value",
        "message": "This number is worked out from values you may not see.",
        "suggestion": "Ask for a role that may see pii.",
        "tag": {"name": "pii", "description": None},
    },
}
CSV = b"order_id,amount\nA1,900719925474.0992\nA2,0.0001\n"

Asked = list[tuple[str, str, object]]
Run = Callable[..., tuple[int, str, Asked]]


@pytest.fixture
def run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Run]:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in ("MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))
    asked: Asked = []
    answer: dict[str, object] = {}

    class Handler(BaseHTTPRequestHandler):
        def reply(self, content_type: str, body: bytes) -> None:
            self.send_response(200)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(body)))
            self.send_header("x-request-id", "req")
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            size = int(self.headers["content-length"])
            asked.append(("POST", self.path, json.loads(self.rfile.read(size))))
            self.reply("application/json", json.dumps(answer).encode())

        def do_GET(self) -> None:
            asked.append(("GET", self.path, None))
            self.reply("text/csv; charset=utf-8", CSV)

        def log_message(self, format: str, *values: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("MB_URL", f"http://127.0.0.1:{server.server_address[1]}")

    def invoke(
        *arguments: str, body: dict[str, object] = ANSWER
    ) -> tuple[int, str, Asked]:
        answer.clear()
        answer.update(body)
        result = CliRunner().invoke(app, ["metric", "rows", *arguments])
        return result.exit_code, result.stdout, asked

    yield invoke
    server.shutdown()
    server.server_close()


def test_rows_sends_the_numbers_period_and_filters_and_hides_the_bearer_link(
    run: Run,
) -> None:
    filters = ("channel=Web", "channel=App", "market!=DK", "store=")
    code, stdout, asked = run(
        "shop.sales",
        *("--from", "2026-11-09", "--to", "2026-11-15"),
        *(word for each in filters for word in ("--filter", f"orders.{each}")),
        "--json",
    )
    assert code == 0, stdout
    ((method, path, body),) = asked
    assert (method, path) == ("POST", "/api/v1/metrics/shop.sales/rows")
    assert isinstance(body, dict)
    assert (body["from"], body["to"]) == ("2026-11-09", "2026-11-15")
    assert body["filters"] == [
        {"field": "orders.channel", "operator": "is", "values": ["Web", "App"]},
        {"field": "orders.market", "operator": "is_not", "values": ["DK"]},
        {"field": "orders.store", "operator": "is_null"},
    ]
    data = json.loads(stdout)["data"]
    assert data["status"] == "adds_up"
    assert data["rows"]["sum"] == "900719925474.0993"
    assert data["rows"]["result_id"] == ID
    assert "csv_url" not in data["rows"]


def test_rows_text_prints_every_digit_and_no_control_characters(run: Run) -> None:
    code, stdout, _ = run("shop.sales")
    assert code == 0
    assert "adds_up" in stdout and "900719925474.0992" in stdout
    assert "\x1b" not in stdout


def test_rows_text_writes_a_number_in_its_fields_format(run: Run) -> None:
    columns = ROWS["columns"]
    assert isinstance(columns, list)
    key, value = columns
    number = {**key, "role": "other", "type": "number"}
    rows = {
        **ROWS,
        "columns": [
            {**number, "name": "quantity", "format": "#,##0"},
            {**number, "name": "price", "format": "[$€]#,##0.00"},
            {**number, "name": "weight", "format": None},
            # An api older than the field sends none.
            {**number, "name": "year"},
            {**value, "type": "number", "format": "0"},
        ],
        "records": [
            ["40.0000", "12.5000", "40.0000", "2026", "5.1000"],
            ["1200.0000", "1200.0000", "12.5000", None, "0.0001"],
        ],
    }
    body = {**ANSWER, "rows": rows}
    _, stdout, _ = run("shop.sales", body=body)
    assert '"40" | "€12.50" | "40" | "2026" | "5.1000"' in stdout
    assert '"1,200" | "€1,200.00" | "12.5" | none | "0.0001"' in stdout
    _, stdout, _ = run("shop.sales", "--json", body=body)
    assert json.loads(stdout)["data"]["rows"]["records"] == rows["records"]


def test_rows_of_a_deployment_older_than_this_mb_are_refused(run: Run) -> None:
    """0.5.23 answers without left_out. The wire contract says so, not a crash."""
    older = {key: value for key, value in ROWS.items() if key != "left_out"}
    code, stdout, _ = run("shop.sales", "--json", body={**ANSWER, "rows": older})
    assert code == 1
    [refusal] = json.loads(stdout)["refusals"]
    assert refusal["code"] == "remote.protocol"
    assert "versions" in refusal["suggestion"]


def test_rows_text_names_the_part_its_rows_come_to(run: Run) -> None:
    part = {
        "name": "discount",
        "label": "Average of Discount",
        "format": None,
        "value": "0.15",
        "how": "average",
    }
    listed = {"name": "discount", "label": "Average of Discount", "listed": True}
    body = {**ANSWER, "value": "0.85", "part": part, "parts": [listed]}
    _, stdout, _ = run("shop.sales", body=body)
    assert stdout.splitlines()[:3] == [
        'sales: "0.85"',
        'part: discount (Average of Discount): "0.15"',
        "status: adds_up",
    ]
    other = {"name": "sales_2", "label": "Sales", "listed": True}
    _, stdout, _ = run("shop.sales", body={**body, "parts": [listed, other]})
    assert '(Average of Discount): "0.15" of discount, sales_2\n' in stdout
    # A metric that is its own one part has no line of its own for it.
    _, stdout, _ = run("shop.sales")
    assert "part:" not in stdout


def test_rows_text_prints_what_a_person_sees_and_names_what_was_left_out(
    run: Run,
) -> None:
    columns = ROWS["columns"]
    assert isinstance(columns, list)
    key, value = columns
    rows = {
        **ROWS,
        "columns": [value, {**key, "shown": False}],
        "records": [["5.00", "A1"]],
        "dropped_columns": ["City"],
        "unchecked_columns": ["Store"],
    }
    _, stdout, _ = run("shop.sales", body={**ANSWER, "rows": rows})
    assert "dropped_columns: City" in stdout
    assert "unchecked_columns: Store" in stdout
    assert "5.00" in stdout
    assert "order_id" not in stdout and "A1" not in stdout
    _, stdout, _ = run("shop.sales", "--json", body={**ANSWER, "rows": rows})
    assert json.loads(stdout)["data"]["rows"]["records"] == [["5.00", "A1"]]


def test_rows_refuses_a_filter_that_is_not_a_field_and_a_value(run: Run) -> None:
    code, stdout, asked = run("shop.sales", "--filter", "channel", "--json")
    assert code == 2
    assert json.loads(stdout)["refusals"][0]["code"] == codes.USAGE
    assert asked == []


def test_rows_refuses_an_empty_value_beside_a_value_of_one_field(run: Run) -> None:
    filters = ("--filter", "orders.store=", "--filter", "orders.store=DK")
    code, stdout, asked = run("shop.sales", *filters, "--json")
    assert code == 2
    (refusal,) = json.loads(stdout)["refusals"]
    assert (refusal["code"], refusal["field"]) == (codes.USAGE, "--filter")
    assert "--filter orders.store=DK" in refusal["suggestion"]
    assert asked == []


def test_rows_csv_downloads_the_stored_rows_with_the_cli_credential(
    run: Run, tmp_path: Path
) -> None:
    target = tmp_path / "rows.csv"
    code, stdout, asked = run("shop.sales", "--csv", str(target), "--json")
    assert code == 0, stdout
    assert target.read_bytes() == CSV
    assert asked[-1][:2] == ("GET", f"/api/v1/query-results/{ID}.csv")
    assert json.loads(stdout)["changed"] == [str(target)]


def test_no_list_answers_with_the_reason_and_writes_no_csv(
    run: Run, tmp_path: Path
) -> None:
    code, stdout, _ = run("shop.sales", "--json", body=NO_LIST)
    assert code == 0, stdout
    data = json.loads(stdout)["data"]
    assert data["rows"] is None
    assert data["reason"]["tag"]["name"] == "pii"
    target = tmp_path / "rows.csv"
    code, stdout, _ = run("shop.sales", "--csv", str(target), "--json", body=NO_LIST)
    assert code == 1
    refusal = json.loads(stdout)["refusals"][0]
    assert refusal["code"] == codes.REMOTE_REFUSED
    assert "values you may not see" in json.dumps(refusal)
    assert not target.exists()
