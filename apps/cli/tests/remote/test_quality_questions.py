"""mb quality --questions asks each question of the project's own search."""

import json
import secrets
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
import yaml
from transport_security_test import listener, send
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote.store import LoginToken, active_origin, write_login

FOUND = "Where do our orders come from?"
MISSED = "Who sells the most?"
# A layout as mb build writes one, which the page answer must carry.
LAYOUT = json.loads(
    (Path(__file__).parents[4] / "apps/api/test/every-page-key.json").read_text()
)[0]["layout_definition"]


def write(root: Path, path: str, blocks: list[dict[str, Any]], **keys: Any) -> None:
    target = root / f"pages/{path}.yml"
    target.parent.mkdir(parents=True, exist_ok=True)
    document = {"page": "Sales", "sections": [{"blocks": blocks}], **keys}
    target.write_text(yaml.safe_dump(document))


def block(*questions: str, **keys: Any) -> dict[str, Any]:
    about = [{"question": question} for question in questions]
    return {
        "table": {"rows": "orders.country", "columns": ["n"], "about": about}
    } | keys


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    # The sign-in is kept outside a project's tree, so the project has its own.
    root = tmp_path / "project"
    root.mkdir()
    (root / "stack.yml").write_text("")
    write(root, "sales", [block(FOUND, MISSED)])
    # Search looks in neither, so neither is read.
    write(root, "hidden", [block("Is it searched?")], search=False)
    write(root, "how", [block("Is a guide?")], kind="guide")
    monkeypatch.setenv("PROJECT_ROOT", str(root))
    return root


def served(*questions: str) -> dict[str, Any]:
    """The page as this reader gets it: its block stands second."""
    rows = [
        [{"section": "question", "name": "Question", "origin": "core", "text": text}]
        for text in questions
    ]
    return {
        "path": "sales",
        "title": "Sales",
        "family": None,
        "subtitle": "",
        "kind": "dashboard",
        "layout_definition": LAYOUT,
        "parameter": None,
        "days": {"today": "2026-10-25", "through": "2026-10-24"},
        "filters": [],
        "exports": [],
        "csv": False,
        "sections": [
            {
                "blocks": [
                    {"prose": {"text": "Words."}},
                    {"table": {"title": "Countries", "about": rows}},
                ]
            }
        ],
    }


def test_each_question_says_where_its_block_came(project: Path) -> None:
    asked: list[dict[str, list[str]]] = []
    limited = [True]

    def respond(request: BaseHTTPRequestHandler) -> None:
        parts = urlsplit(request.path)
        if parts.path == "/api/v1/pages/sales":
            send(request, json.dumps(served(FOUND, MISSED)).encode())
            return
        if parts.path.startswith("/api/v1/pages/"):
            send(request, b'{"error": "page_not_found"}', status=404)
            return
        if limited.pop() if limited else False:
            request.send_response(429)
            request.send_header("Retry-After", "1")
            request.send_header("Content-Type", "application/json")
            request.send_header("Content-Length", "2")
            request.end_headers()
            request.wfile.write(b"{}")
            return
        query = parse_qs(parts.query)
        asked.append(query)
        place = "0.1" if query["q"] == [FOUND] else "0.0"
        hit = {
            "kind": "block",
            "id": f"block:sales/{place}-0123456789ab",
            "name": "Countries",
            "summary": query["q"][0],
            "aliases": [],
            "score": 1,
            "from_template": False,
        }
        answer = {"anchors": [hit], "mode": "words", "truncated": False}
        send(request, json.dumps(answer).encode())

    with listener(respond) as origin:
        token = secrets.token_urlsafe(32)
        write_login(
            origin,
            LoginToken(token, secrets.token_urlsafe(32), 4_000_000_000, "metrics:read"),
        )
        result = CliRunner().invoke(
            app, ["quality", "--questions", "--url", origin, "--json"]
        )

    assert result.exit_code == 0, result.stdout
    assert "Asking search 2 questions." in result.stderr
    document = json.loads(result.stdout)
    assert (document["asked"], document["found"]) == (2, 1)
    where = {"page": "sales", "block": "0.1", "name": "Countries"}
    assert document["results"] == [
        {**where, "question": FOUND, "rank": 1},
        {
            **where,
            "question": MISSED,
            "rank": None,
            "found_instead": ["block:sales/0.0-0123456789ab"],
        },
    ]
    assert [each["q"] for each in asked] == [[FOUND], [MISSED]]
    assert asked[0]["kinds"] == ["block"] and asked[0]["limit"] == ["5"]


def test_a_sign_in_while_it_runs_moves_no_question(project: Path) -> None:
    """Without --url the address is the active sign-in's, read once: the next
    `mb login` must not send the rest of the questions to that stack."""
    asked: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        if request.path.startswith("/api/v1/pages/"):
            send(request, json.dumps(served(FOUND, MISSED)).encode())
            return
        asked.append(request.path)
        other = secrets.token_urlsafe(32)
        write_login(
            "https://bi.example.com",
            LoginToken(other, other, 4_000_000_000, "metrics:read"),
        )
        answer = {"anchors": [], "mode": "words", "truncated": False}
        send(request, json.dumps(answer).encode())

    with listener(respond) as origin:
        token = secrets.token_urlsafe(32)
        write_login(
            origin,
            LoginToken(token, secrets.token_urlsafe(32), 4_000_000_000, "metrics:read"),
        )
        result = CliRunner().invoke(app, ["quality", "--questions", "--json"])

    assert result.exit_code == 0, result.stdout
    assert active_origin() == "https://bi.example.com"
    assert len(asked) == 2


@pytest.mark.parametrize("missing", ["page", "question"])
def test_a_question_that_is_not_served_is_refused(project: Path, missing: str) -> None:
    """A block its reader does not get would read as one search cannot find."""
    searched: list[str] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        if not request.path.startswith("/api/v1/pages/"):
            searched.append(request.path)
        if missing == "page":
            send(request, b'{"error": "page_not_found"}', status=404)
            return
        send(request, json.dumps(served(FOUND)).encode())

    with listener(respond) as origin:
        token = secrets.token_urlsafe(32)
        write_login(
            origin,
            LoginToken(token, secrets.token_urlsafe(32), 4_000_000_000, "metrics:read"),
        )
        result = CliRunner().invoke(
            app, ["quality", "--questions", "--url", origin, "--json"]
        )

    assert result.exit_code == 1, result.stdout
    [refusal] = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "quality.questions_not_all_served"
    assert refusal["value"] == "sales"
    assert searched == []


@pytest.mark.parametrize(
    "address",
    ["https://bi.example.com", "https://localhost.example.com", "https://192.0.2.7"],
)
def test_only_a_stack_on_this_machine_is_asked(project: Path, address: str) -> None:
    result = CliRunner().invoke(
        app, ["quality", "--questions", "--url", address, "--json"]
    )
    assert result.exit_code == 2, result.stdout
    [refusal] = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "quality.questions_not_local"
    assert "mb dev" in refusal["suggestion"]


@pytest.mark.parametrize("flag", ["--local", "--fixable"])
def test_asking_takes_no_scoring_flag(project: Path, flag: str) -> None:
    result = CliRunner().invoke(app, ["quality", "--questions", flag, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "questions"
