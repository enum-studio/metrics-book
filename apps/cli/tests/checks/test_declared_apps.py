"""access/apps.yml: mb check refuses every unsafe declaration with its own code,
and passes a safe one. The api refuses the same at start
(apps/api/src/access/declared-apps.test.ts)."""

import json
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.apps import apps_findings, main
from metrics_book.checks.registry import checks_for
from metrics_book.output import codes
from metrics_book.project import FORMAT, ProjectError, load_project

SAFE = {
    "name": "portal",
    "redirect_uris": [
        "https://portal.example.com/auth/callback",
        "http://localhost:5173/auth/callback",
        "http://127.0.0.1:8080/callback",
    ],
    "origins": ["https://portal.example.com", "http://localhost:5173"],
    "scopes": ["metrics:read", "offline_access", "profile"],
}


def declare(home: Path, *apps: dict[str, object]) -> Path:
    (home / "access").mkdir(parents=True, exist_ok=True)
    if not (home / "stack.yml").exists():
        (home / "stack.yml").write_text(f"format: {FORMAT}\n")
    (home / "access/apps.yml").write_text(yaml.safe_dump({"apps": list(apps)}))
    return home


def with_(**changes: object) -> dict[str, object]:
    return {**SAFE, **changes}


def test_a_safe_declaration_passes_the_check_and_the_loader(tmp_path: Path) -> None:
    home = declare(
        testkit.project(tmp_path / "project", "registry_fixture"),
        SAFE,
        with_(name="server_side", origins=[]),
    )
    assert apps_findings(home) == []
    load_project(home)


@pytest.mark.parametrize(
    ("app", "code", "field", "suggestion"),
    [
        (
            with_(redirect_uris=["http://portal.example.com/cb"]),
            codes.APPS_NOT_HTTPS,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/cb",
        ),
        (
            with_(origins=["http://portal.example.com"]),
            codes.APPS_NOT_HTTPS,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(redirect_uris=["http://localhost.example.com/cb"]),
            codes.APPS_NOT_HTTPS,
            "apps[0].redirect_uris[0]",
            "https://localhost.example.com/cb",
        ),
        (
            with_(redirect_uris=["portal://callback"]),
            codes.APPS_NOT_HTTPS,
            "apps[0].redirect_uris[0]",
            "https://callback",
        ),
        (
            with_(redirect_uris=["https://*.example.com/cb"]),
            codes.APPS_WILDCARD,
            "apps[0].redirect_uris[0]",
            "Name each one, like https://portal.example.com",
        ),
        (
            with_(origins=["https://*.example.com"]),
            codes.APPS_WILDCARD,
            "apps[0].origins[0]",
            "Name each one, like https://portal.example.com",
        ),
        (
            with_(origins=["*"]),
            codes.APPS_WILDCARD,
            "apps[0].origins[0]",
            "Name each one, like https://portal.example.com",
        ),
        (
            with_(origins=["https://portal.example.com/app"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https://portal.example.com/"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https://portal.example.com?a=1"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https://portal.example.com#top"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https://Portal.example.com:443"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(redirect_uris=["https://portal.example.com/cb#done"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        (
            with_(redirect_uris=["https://user:pw@portal.example.com/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        # Taken exactly as written: a value a browser reads as another URL is
        # refused, as the api refuses it (apps/api/src/access/
        # declared-apps.test.ts holds the same cases).
        (
            with_(redirect_uris=["https://evil.example\\@portal.example.com/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        (
            with_(redirect_uris=["https:portal.example.com/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        (
            with_(redirect_uris=["https://Portal.example.com:443/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/cb",
        ),
        (
            with_(redirect_uris=["https://portal.example.com"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/",
        ),
        (
            with_(redirect_uris=["https://portal.example.com/a/../cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        (
            with_(redirect_uris=["https://bücher.example/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://xn--bcher-kva.example/cb",
        ),
        (
            # A browser writes an IPv4-mapped host in hex, so the api refuses
            # this dotted form; mb check must not pass it.
            with_(redirect_uris=["https://[::ffff:1.2.3.4]/cb"]),
            codes.APPS_REDIRECT_INVALID,
            "apps[0].redirect_uris[0]",
            "https://portal.example.com/auth/callback",
        ),
        (
            with_(origins=["https://evil.example\\@portal.example.com"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https:portal.example.com"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://portal.example.com",
        ),
        (
            with_(origins=["https://bücher.example"]),
            codes.APPS_ORIGIN_NOT_BARE,
            "apps[0].origins[0]",
            "https://xn--bcher-kva.example",
        ),
        (
            with_(scopes=["metrics:read", "access:write"]),
            codes.APPS_SCOPE_NOT_ALLOWED,
            "apps[0].scopes[1]",
            "scopes: [metrics:read]",
        ),
        (
            with_(scopes=["metrics:read", "ops:write"]),
            codes.APPS_SCOPE_NOT_ALLOWED,
            "apps[0].scopes[1]",
            "scopes: [metrics:read]",
        ),
        (
            with_(scopes=["metrics:read", "alerts:write"]),
            codes.APPS_SCOPE_NOT_ALLOWED,
            "apps[0].scopes[1]",
            "scopes: [metrics:read]",
        ),
    ],
)
def test_each_unsafe_declaration_is_refused_with_its_code(
    tmp_path: Path, app: dict[str, object], code: str, field: str, suggestion: str
) -> None:
    [finding] = apps_findings(declare(tmp_path, app))

    assert finding["code"] == code
    assert finding["field"] == field
    assert finding["suggestion"] == suggestion
    assert finding["rule"]
    assert finding["value"] is not None


def test_an_international_host_passes_in_punycode_and_loopback_passes(
    tmp_path: Path,
) -> None:
    # mb check cannot know where the stack runs, so it passes plain http on
    # loopback; the api refuses it when PUBLIC_BASE_URL is https.
    app = with_(
        redirect_uris=[
            "https://xn--bcher-kva.example/cb",
            "https://portal.example.com:8443/cb?next=1",
            "http://localhost:5173/auth/callback",
            "http://[::1]:5173/auth/callback",
        ],
        origins=[
            "https://xn--bcher-kva.example",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
        ],
    )
    assert apps_findings(declare(tmp_path, app)) == []
    [refused] = apps_findings(
        declare(tmp_path, with_(redirect_uris=["http://portal.example.com/cb"]))
    )
    assert "PUBLIC_BASE_URL is https" in str(refused["rule"])


def test_a_repeated_name_is_refused(tmp_path: Path) -> None:
    [finding] = apps_findings(declare(tmp_path, SAFE, SAFE))

    assert finding["code"] == codes.APPS_NAME_REPEATED
    assert finding["field"] == "apps[1].name"
    assert finding["value"] == "portal"


def test_the_suggestion_of_a_refusal_passes(tmp_path: Path) -> None:
    refused = with_(origins=["https://Portal.example.com/"])
    [finding] = apps_findings(declare(tmp_path, refused))

    fixed = with_(origins=[finding["suggestion"]])
    assert apps_findings(declare(tmp_path, fixed)) == []


def test_the_check_prints_json_findings_and_exits_1(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    home = declare(tmp_path, with_(scopes=["access:write"]))

    assert main([str(home / "access/apps.yml")]) == 1
    [line] = capsys.readouterr().out.splitlines()
    assert json.loads(line)["code"] == codes.APPS_SCOPE_NOT_ALLOWED
    declare(tmp_path, SAFE)
    assert main([str(home / "access/apps.yml")]) == 0


def test_the_loader_refuses_a_file_outside_the_schema(tmp_path: Path) -> None:
    home = testkit.project(tmp_path / "project", "registry_fixture")
    declare(home, with_(client_secret="no"))

    with pytest.raises(ProjectError, match=r"access/apps\.yml"):
        load_project(home)
    assert apps_findings(home) == []


def test_a_project_that_declares_apps_runs_the_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = declare(testkit.project(tmp_path / "project", "registry_fixture"), SAFE)
    monkeypatch.chdir(home)

    assert "declared_apps" in {check.name for check in checks_for([], all=False)}
    (home / "access/apps.yml").unlink()
    assert "declared_apps" not in {check.name for check in checks_for([], all=False)}
