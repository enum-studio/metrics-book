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
from metrics_book.remote.store import LoginToken, write_login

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
    write(root, "new", [block("Is it deployed?")])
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


def test_the_questions_that_miss_their_block_are_listed(project: Path) -> None:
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
    document = json.loads(result.stdout)
    assert (document["asked"], document["found"]) == (2, 1)
    assert document["missed"] == [
        {
            "page": "sales",
            "block": "0.1",
            "name": "Countries",
            "question": MISSED,
            "found_instead": ["block:sales/0.0-0123456789ab"],
        }
    ]
    assert document["pages_not_served"] == ["new"]
    assert [each["q"] for each in asked] == [[FOUND], [MISSED]]
    assert asked[0]["kinds"] == ["block"] and asked[0]["limit"] == ["5"]


@pytest.mark.parametrize("flag", ["--local", "--fixable"])
def test_asking_takes_no_scoring_flag(project: Path, flag: str) -> None:
    result = CliRunner().invoke(app, ["quality", "--questions", flag, "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "questions"
