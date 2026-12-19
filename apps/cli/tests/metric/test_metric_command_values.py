import json
import secrets
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands.metric import _values_text
from metrics_book.output import codes

ANSWER = {
    "metric": "ecommerce_sales.average_order_value_excl_vat",
    "through": "2026-10-24",
    "period": "28d",
    "from": "2026-09-27",
    "to": "2026-10-24",
    "grain": "week",
    "compare": "last_year",
    "headline": {
        "value": "12345678901234.5678",
        "comparison": "900719925474.0993",
        "change": 0.149,
        "verdict": "better",
    },
    "series": [
        {
            "name": "current",
            "points": [{"start": "2026-10-19", "value": "1.5", "partial": True}],
        }
    ],
    "breakdown": {
        "field": "channel",
        "members": ["web\x1b[31m"],
        "rows": [
            {
                "member": "web\x1b[31m",
                "value": "900719925474.0993",
                "share": None,
                "comparison": None,
                "change": None,
            }
        ],
    },
    "aql": "explore { measures { value: average_order_value_excl_vat } }",
    "aql_exact": True,
    "csv_url": "https://metrics.example.com/api/v1/metrics/x/values?format=csv",
}
PNG = b"\x89PNG\r\n\x1a\n" + b"chart" * 100


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in ("MB_URL", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + secrets.token_urlsafe(32))


@contextmanager
def deployment(
    status: int, content_type: str, body: bytes
) -> Iterator[tuple[str, list[str]]]:
    asked: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            asked.append(self.path)
            self.send_response(status)
            self.send_header("content-type", content_type)
            self.send_header("content-length", str(len(body)))
            self.send_header("x-request-id", "req")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *values: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", asked
    finally:
        server.shutdown()
        server.server_close()


Run = Callable[..., tuple[int, str, list[str]]]


@pytest.fixture
def run(monkeypatch: pytest.MonkeyPatch) -> Run:
    def invoke(
        *arguments: str,
        status: int = 200,
        content_type: str = "application/json",
        body: bytes = json.dumps(ANSWER).encode(),
    ) -> tuple[int, str, list[str]]:
        with deployment(status, content_type, body) as (origin, asked):
            monkeypatch.setenv("MB_URL", origin)
            result = CliRunner().invoke(app, ["metric", "values", *arguments])
        return result.exit_code, result.stdout, asked

    return invoke


def commands() -> dict[str, dict[str, object]]:
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0
    return {each["name"]: each for each in json.loads(result.stdout)["commands"]}


def test_both_leaves_publish_the_agent_contract() -> None:
    listed = commands()
    assert listed["metric"]["arguments"] == [
        {"name": "name", "required": True, "many": False}
    ]
    values = listed["metric values"]
    assert values["arguments"] == [{"name": "name", "required": True, "many": False}]
    flags = {flag for option in values["options"] for flag in option["names"]}
    assert flags >= {
        "--period",
        "--grain",
        "--breakdown",
        "--member",
        "--compare",
        "--png",
        "--url",
        "--json",
    }
    assert "mb metric values " in str(values["example"])
    assert {codes.REMOTE_URL, codes.FILESYSTEM} <= set(values["refusal_codes"])


def test_mb_metric_name_is_still_the_read_it_was() -> None:
    result = CliRunner().invoke(
        app, ["metric", "sales.net", "--url", "http://metrics.example.com", "--json"]
    )
    assert result.exit_code == 2
    document = json.loads(result.stdout)
    assert document["command"] == "metric"
    assert document["refusals"][0]["code"] == codes.REMOTE_URL
    shown = CliRunner().invoke(app, ["metric", "--help"])
    assert shown.exit_code == 0
    assert "--url" in shown.stdout and "Example:" in shown.stdout
    assert "mb metric values" in shown.stdout


def test_values_refuses_a_bad_origin_before_any_credential() -> None:
    result = CliRunner().invoke(
        app,
        [
            "metric",
            "values",
            "sales.net",
            "--url",
            "http://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 2
    document = json.loads(result.stdout)
    assert document["command"] == "metric values"
    assert document["refusals"][0]["code"] == codes.REMOTE_URL


def test_values_calls_the_route_with_only_what_was_asked_and_keeps_numbers_exact(
    run: Run,
) -> None:
    code, stdout, asked = run(
        "ecommerce_sales.aov",
        "--period",
        "28d",
        "--grain",
        "week",
        "--breakdown",
        "channel",
        "--json",
    )
    assert code == 0
    url = urlsplit(asked[0])
    assert url.path == "/api/v1/metrics/ecommerce_sales.aov/values"
    assert parse_qs(url.query) == {
        "period": ["28d"],
        "grain": ["week"],
        "breakdown": ["channel"],
    }
    document = json.loads(stdout)
    assert document["command"] == "metric values" and document["ok"] is True
    data = document["data"]
    assert data["through"] == "2026-10-24"
    assert data["headline"]["value"] == "12345678901234.5678"
    assert data["headline"]["comparison"] == "900719925474.0993"
    assert data["series"][0]["points"][0]["value"] == "1.5"
    assert data["breakdown"]["rows"][0]["value"] == "900719925474.0993"
    assert data["csv_url"] == ANSWER["csv_url"]


def test_values_escapes_data_in_text_and_prints_every_digit(run: Run) -> None:
    code, stdout, _ = run("ecommerce_sales.aov")
    assert code == 0
    assert "12345678901234.5678" in stdout
    assert "900719925474.0993" in stdout
    assert "better" in stdout
    assert "\x1b" not in stdout


def test_values_passes_on_the_offered_list_when_a_parameter_is_refused(
    run: Run,
) -> None:
    code, stdout, _ = run(
        "sales.net",
        "--period",
        "1y",
        "--json",
        status=400,
        body=json.dumps(
            {
                "error": "metric_values.not_offered",
                "message": "This metric's Values do not offer that period.",
                "field": "period",
                "value": "1y",
                "rule": "Offered: 28d, 12m.",
                "suggestion": "Use one of: 28d, 12m.",
            }
        ).encode(),
    )
    assert code == 1
    refusal = json.loads(stdout)["refusals"][0]
    assert refusal["field"] == "period"
    assert refusal["value"] == "1y"
    assert "28d, 12m" in refusal["rule"]
    assert "28d, 12m" in refusal["suggestion"]


def test_values_png_writes_the_file_and_reports_it(run: Run, tmp_path: Path) -> None:
    target = tmp_path / "chart.png"
    code, stdout, asked = run(
        "sales.net",
        "--png",
        str(target),
        "--json",
        content_type="image/png",
        body=PNG,
    )
    assert code == 0
    assert parse_qs(urlsplit(asked[0]).query) == {"format": ["png"]}
    assert target.read_bytes() == PNG
    document = json.loads(stdout)
    assert document["changed"] == [str(target)]
    assert document["bytes"] == len(PNG)
    assert sorted(path.name for path in tmp_path.iterdir()) == ["chart.png", "home"]


def test_values_png_replaces_a_link_itself_and_never_what_it_points_at(
    run: Run, tmp_path: Path
) -> None:
    victim = tmp_path / "victim"
    victim.write_text("keep")
    target = tmp_path / "chart.png"
    target.symlink_to(victim)
    code, _, _ = run(
        "sales.net", "--png", str(target), content_type="image/png", body=PNG
    )
    assert code == 0
    assert victim.read_text() == "keep"
    assert not target.is_symlink() and target.read_bytes() == PNG


@pytest.mark.parametrize(
    ("status", "content_type", "body", "expected"),
    [
        (
            404,
            "application/json",
            json.dumps({"error": "metric_not_found", "message": "Not found."}).encode(),
            codes.REMOTE_NOT_FOUND,
        ),
        (200, "text/html", b"<html></html>", codes.REMOTE_PROTOCOL),
    ],
)
def test_values_png_writes_nothing_when_the_reply_is_not_a_picture(
    run: Run,
    tmp_path: Path,
    status: int,
    content_type: str,
    body: bytes,
    expected: str,
) -> None:
    target = tmp_path / "chart.png"
    code, stdout, _ = run(
        "sales.net",
        "--png",
        str(target),
        "--json",
        status=status,
        content_type=content_type,
        body=body,
    )
    assert code == 1
    assert json.loads(stdout)["refusals"][0]["code"] == expected
    assert not target.exists()
    assert sorted(path.name for path in tmp_path.iterdir()) == ["home"]


def test_values_png_refuses_a_folder_it_cannot_write(run: Run, tmp_path: Path) -> None:
    target = tmp_path / "missing" / "chart.png"
    code, stdout, _ = run(
        "sales.net",
        "--png",
        str(target),
        "--json",
        content_type="image/png",
        body=PNG,
    )
    assert code == 1
    refusal = json.loads(stdout)["refusals"][0]
    assert refusal["code"] == codes.FILESYSTEM
    assert refusal["field"] == "--png"


def test_values_png_takes_no_stdout_dash(tmp_path: Path) -> None:
    result = CliRunner().invoke(
        app, ["metric", "values", "sales.net", "--png", "-", "--json"]
    )
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["code"] == codes.USAGE


def test_mine_reads_the_signed_in_person_without_a_target(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    answer = {"metrics": [], "next_cursor": None, "alerts_truncated": False}
    with deployment(200, "application/json", json.dumps(answer).encode()) as (
        origin,
        asked,
    ):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(app, ["metric", "mine", "--json"])
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["data"] == answer
    assert asked == ["/api/v1/me/metrics"]


def test_mine_explains_an_empty_check_in(monkeypatch: pytest.MonkeyPatch) -> None:
    with deployment(
        200,
        "application/json",
        b'{"metrics":[],"next_cursor":null,"alerts_truncated":false}',
    ) as (origin, asked):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(app, ["metric", "mine"])
    assert result.exit_code == 0, result.stdout
    assert "own or follow" in result.stdout
    assert asked == ["/api/v1/me/metrics"]


def test_mine_can_read_the_next_bounded_page(monkeypatch: pytest.MonkeyPatch) -> None:
    body = b'{"metrics":[],"next_cursor":null,"alerts_truncated":false}'
    with deployment(200, "application/json", body) as (origin, asked):
        monkeypatch.setenv("MB_URL", origin)
        result = CliRunner().invoke(
            app, ["metric", "mine", "--limit", "1", "--cursor", "25", "--json"]
        )
    assert result.exit_code == 0, result.stdout
    assert parse_qs(urlsplit(asked[0]).query) == {"limit": ["1"], "cursor": ["25"]}


NOTE = {
    "id": "6f1c2d3e-0000-4000-8000-000000000000",
    "metric": "average_order_value_excl_vat",
    "from": "2026-10-20",
    "to": "2026-10-22",
    "narrow": {"channel": "web"},
    "fields": {"text": "Launch week"},
    "author": "account-1",
    "author_name": "Sam Reyes",
}


def test_values_text_shows_notes_and_how_many_more_exist() -> None:
    text = _values_text(
        {
            **ANSWER,
            "from": "2026-10-01",
            "to": "2026-10-24",
            "annotations": [NOTE],
            "annotations_truncated": 3,
        }
    )
    assert "Notes:" in text
    assert "2026-10-20 to 2026-10-22 [channel=web]: Launch week" in text
    assert 'Author: "Sam Reyes" ("account-1")' in text
    assert (
        "3 more notes. Read them with: mb records list annotation "
        "--metric average_order_value_excl_vat --from 2026-10-01 --to 2026-10-24"
    ) in text
    assert "Notes" not in _values_text(ANSWER)
    assert "more notes" not in _values_text(
        {**ANSWER, "annotations": [NOTE], "annotations_truncated": 0}
    )
