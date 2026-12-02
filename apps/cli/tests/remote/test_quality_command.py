import json
import secrets
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app

DATASET = """@tag('domain:sales')
Dataset shop {
  label: 'Shop'
  description: '''What the shop sold.'''
  data_source_name: 'serve'
  models: [fct_orders]
  relationships: []

  @tag('domain:sales.orders')
  @tag('unit:count')
  @tag('importance:high')
  metric number_of_orders {
    label: 'Number of orders'
    type: 'number'
    description: '''
      **Definition:** How many orders.
    '''
    definition: @aql 1 ;;
  }
}
"""


def gap(kind: str, key: str, gain: float, who: str) -> dict[str, Any]:
    """One gap as GET /api/v1/quality replies: the key without its prefix."""
    return {
        "resource": {"kind": kind, "key": key, "label": key, "area": "sales"},
        "score": 40,
        "gain": gain,
        "checks": [
            {
                "dimension": "documentation",
                "check": "formula",
                "missing_points": 5,
                "who": who,
                "file": "semantic/shop.dataset.aml",
                "detail": "no **Formula:** line in the description",
            }
        ],
    }


def type_row(score: int) -> dict[str, Any]:
    return {
        "score": float(score),
        "documentation_score": float(score),
        "count": 2,
        "poor": 0,
        "history": [],
    }


def invoke(*arguments: str) -> Any:
    return CliRunner().invoke(app, ["quality", *arguments, "--json"])


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text("")
    folder = tmp_path / "semantic" / "datasets"
    folder.mkdir(parents=True)
    (folder / "shop.dataset.aml").write_text(DATASET)
    (tmp_path / "manifest.json").write_text(json.dumps({"nodes": {}, "sources": {}}))
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path))
    return tmp_path


def test_local_scores_the_working_tree_without_a_sign_in(project: Path) -> None:
    result = invoke("--local", "--manifest", str(project / "manifest.json"))

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["command"] == "quality" and document["mode"] == "local"
    assert set(document["project"]) == {"score", "documentation_score", "band"}
    assert set(document["types"]) == {"metric", "dataset"}
    assert document["not_measured_locally"]["who"] == ["app", "measured"]
    assert document["not_measured_locally"]["points"] == 15 + 15 + 10 + 20 + 20
    first = document["gaps"][0]
    assert first["gain"] >= document["gaps"][-1]["gain"]
    check = first["checks"][0]
    assert {
        "code",
        "field",
        "value",
        "rule",
        "suggestion",
        "who",
        "file",
        "missing_points",
        "gain",
    } <= set(check)
    assert check["who"] == "git"


def test_local_filters_by_type_and_area(project: Path) -> None:
    manifest = str(project / "manifest.json")
    by_type = json.loads(
        invoke("--local", "--manifest", manifest, "--type", "metric").stdout
    )
    assert {g["resource"]["kind"] for g in by_type["gaps"]} == {"metric"}
    nothing = json.loads(
        invoke("--local", "--manifest", manifest, "--area", "x").stdout
    )
    assert nothing["gaps"] == []
    fixable = json.loads(invoke("--local", "--manifest", manifest, "--fixable").stdout)
    assert all(c["who"] == "git" for g in fixable["gaps"] for c in g["checks"])


def test_a_bad_type_and_a_stray_manifest_are_misuse(project: Path) -> None:
    for arguments, field in (
        (["--local", "--type", "report"], "type"),
        (["--manifest", "m.json"], "manifest"),
    ):
        result = invoke(*arguments)
        assert result.exit_code == 2
        refusal = json.loads(result.stdout)["refusals"][0]
        assert (refusal["code"], refusal["field"]) == ("usage", field)


def test_a_manifest_that_is_not_there_is_refused(project: Path) -> None:
    result = invoke("--local", "--manifest", str(project / "missing.json"))
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "manifest"


def test_the_api_reply_is_followed_to_the_last_page_and_ranked() -> None:
    from transport_security_test import listener, send

    from metrics_book.remote.store import LoginToken, write_login

    pages = {
        None: {
            "gaps": [
                gap("source", "raw.t", 9.0, "git"),
                gap("model", "b", 3.25, "git"),
            ],
            "next_cursor": "second",
        },
        "second": {
            "gaps": [
                gap("metric", "d.a", 1.5, "git"),
                gap("dataset", "d", 0.5, "app"),
            ],
            "next_cursor": None,
        },
    }
    head = {
        "project": {
            "score": 61.2,
            "documentation_score": 55.0,
            "band": "fair",
            "history": [],
        },
        "types": {t: type_row(70) for t in ("metric", "model", "dataset", "source")},
        "areas": [{"area": "sales", "score": 70, "count": 2, "poor": 0}],
        "computed_at": "2026-11-30T10:00:00Z",
    }
    seen: list[tuple[str, dict[str, list[str]], str | None]] = []

    def respond(request: BaseHTTPRequestHandler) -> None:
        parts = urlsplit(request.path)
        query = parse_qs(parts.query)
        seen.append((parts.path, query, request.headers.get("Authorization")))
        cursor = query.get("cursor", [None])[0]
        send(request, json.dumps({**head, **pages[cursor]}).encode())

    with listener(respond) as origin:
        token = secrets.token_urlsafe(32)
        write_login(
            origin,
            LoginToken(token, secrets.token_urlsafe(32), 4_000_000_000, "metrics:read"),
        )
        result = invoke(
            "--url", origin, "--fixable", "--type", "metric", "--area", "sales"
        )
        everything = invoke("--url", origin)

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert [g["resource"]["key"] for g in document["gaps"]] == ["d.a"]
    assert everything.exit_code == 0, everything.stdout
    ranked = json.loads(everything.stdout)
    assert [(g["resource"]["kind"], g["resource"]["key"]) for g in ranked["gaps"]] == [
        ("source", "raw.t"),
        ("model", "b"),
        ("metric", "d.a"),
        ("dataset", "d"),
    ]
    assert ranked["next_cursor"] is None
    assert ranked["project"]["score"] == 61.2 and ranked["areas"][0]["area"] == "sales"
    refusal = ranked["gaps"][0]["checks"][0]
    assert refusal["code"] == "quality.documentation_missing"
    assert refusal["field"] == "semantic/shop.dataset.aml:formula"
    assert refusal["value"] == "no **Formula:** line in the description"
    assert refusal["rule"] and refusal["suggestion"]
    assert refusal["who"] == "git" and refusal["file"] == "semantic/shop.dataset.aml"
    path, query, authorization = seen[0]
    assert path == "/api/v1/quality"
    assert query["who"] == ["git"] and query["type"] == ["metric"]
    assert query["area"] == ["sales"] and "cursor" not in query
    assert authorization == f"Bearer {token}"
    assert seen[1][1]["cursor"] == ["second"]
    assert len(seen) == 4


def test_an_endless_cursor_is_refused() -> None:
    from transport_security_test import listener, send

    from metrics_book.remote.store import LoginToken, write_login

    def respond(request: BaseHTTPRequestHandler) -> None:
        body = {
            "project": {
                "score": None,
                "documentation_score": None,
                "band": None,
                "history": [],
            },
            "types": {t: type_row(0) for t in ("metric", "model", "dataset", "source")},
            "areas": [],
            "gaps": [],
            "computed_at": None,
            "next_cursor": "same",
        }
        send(request, json.dumps(body).encode())

    with listener(respond) as origin:
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(32),
                secrets.token_urlsafe(32),
                4_000_000_000,
                "metrics:read",
            ),
        )
        result = invoke("--url", origin)

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "quality.response_invalid"
    assert refusal["field"] == "next_cursor"


def test_without_a_sign_in_the_api_is_not_called() -> None:
    result = invoke("--url", "https://metrics.example.com")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "auth.missing"
