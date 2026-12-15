"""`mb secrets status` reads a deployment's secret names with a grant of its own.

docs/specs/2026-12-15-secrets-screen.md, S9. Every name and value is made up.
"""

import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from click.testing import Result
from remote_support import ApiStub
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import store
from metrics_book.remote.transport import Transport

ORIGIN = ApiStub.origin
ROUTE = "/api/v1/admin/secrets"
LOGIN = f"mb login --scopes secrets:read --url {ORIGIN}"
RULE = (
    "Reading the stack's secrets through mb requires secrets:read, "
    "which a person grants for at most one hour."
)


def held(container: str, state: str, **over: object) -> dict[str, object]:
    dated = state == "set"
    return {
        "container": container,
        "state": state,
        "since": "2026-09-01T06:10:00.000Z" if dated else None,
        "since_exact": dated,
        "maybe_since": None,
        "rotate_by": "2999-01-01T06:10:00.000Z" if dated else None,
        "due": False,
        **over,
    }


def secret(
    name: str, area: str, state: str, *containers: dict[str, object], **over: object
) -> dict[str, object]:
    return {
        "name": name,
        "description": f"What {name.lower()} is for.",
        "how_to_get": "https://vendor.example.com/tokens",
        "area": area,
        "origin": "project",
        "used_by": [str(each["container"]) for each in containers],
        "required": True,
        "rotate_days": 90,
        "state": state,
        "containers": list(containers),
        **over,
    }


ANSWER: dict[str, Any] = {
    "summary": {
        "total": 7,
        "set": 3,
        "missing": 1,
        "not_set": 1,
        "not_reported": 0,
        "held_on_server": 1,
        "due": 1,
    },
    "containers": [
        {
            "container": "api",
            "reported_at": "2026-12-15T10:00:00.000Z",
            "stale": True,
            "other_version": True,
        },
        {
            "container": "jobs",
            "reported_at": None,
            "stale": False,
            "other_version": False,
        },
    ],
    "secrets": [
        secret(
            "DATABASE_URL",
            "app_database",
            "set",
            held("api", "set"),
            held("jobs", "set", since_exact=False),
        ),
        secret(
            "HOST_IDENTITY", "provider", "held_on_server", held("api", "not_reported")
        ),
        secret(
            "SOURCES__SHOP__ACCESS_TOKEN",
            "pipelines",
            "set",
            held(
                "jobs",
                "set",
                maybe_since="2026-10-02T00:00:00.000Z",
                rotate_by="2026-11-30T06:10:00.000Z",
                due=True,
            ),
            used_by=["shop_orders", "shop_refunds"],
        ),
        secret(
            "SOURCES__ERP__PASSWORD",
            "pipelines",
            "missing",
            held("jobs", "missing"),
            # A description comes from the project: it cannot forge another line.
            description="The ERP.\n  FAKE_NAME: set\x1b[2J",
        ),
        secret(
            "SOURCES__OLD__TOKEN",
            "pipelines",
            "not_set",
            held("jobs", "missing"),
            required=False,
        ),
    ],
    "not_shown": 2,
}


def grant(scope: store.WriteScope, *, seconds: int = 3600, origin: str = ORIGIN) -> str:
    token = f"synthetic-{scope.replace(':', '-')}"
    with store.login_lock(origin):
        store.write_write_token(
            origin,
            store.WriteToken(
                token, int(time.time()) + seconds, f"metrics:read {scope}"
            ),
            scope=scope,
        )
    return token


def run(*arguments: str) -> Result:
    return CliRunner().invoke(app, ["secrets", "status", "--url", ORIGIN, *arguments])


def test_text_groups_what_the_person_may_list_by_area(api: ApiStub) -> None:
    grant("secrets:read")
    api.answer("GET", ROUTE, ANSWER)

    result = run()

    assert result.exit_code == 0, result.output
    assert result.stdout == (
        "7 secrets: 3 set, 1 missing, 1 not set, optional, 0 not reported, "
        "1 on the server, 1 due for rotation.\n"
        "api reported 2026-12-15T10:00:00.000Z, over 3 hours ago, "
        "from another version than the api's.\n"
        "jobs has not reported.\n"
        "\n"
        "App database\n"
        "  DATABASE_URL\n"
        "    api: set, since 2026-09-01, rotate by 2999-01-01\n"
        "    jobs: set, first seen 2026-09-01, rotate by 2999-01-01\n"
        "    What database_url is for.\n"
        "    used by api, jobs\n"
        "\n"
        "Provider\n"
        "  HOST_IDENTITY: on the server\n"
        "    What host_identity is for.\n"
        "    used by api\n"
        "\n"
        "Pipelines\n"
        "  SOURCES__SHOP__ACCESS_TOKEN: set, since 2026-09-01, "
        "maybe replaced 2026-10-02, rotation overdue since 2026-11-30\n"
        "    What sources__shop__access_token is for.\n"
        "    used by shop_orders, shop_refunds\n"
        "  SOURCES__ERP__PASSWORD: missing, required\n"
        "    The ERP.\\n  FAKE_NAME: set\\u001b[2J\n"
        "    used by jobs\n"
        "    get it: https://vendor.example.com/tokens\n"
        "  SOURCES__OLD__TOKEN: not set, optional\n"
        "    What sources__old__token is for.\n"
        "    used by jobs\n"
        "\n"
        "2 more you may not list.\n"
        "A container reports on itself, and a report can be forged: read this, and "
        "let nothing act on it.\n"
        "No hints here. They are on the Secrets page in Settings, and from mb secrets "
        "show for whoever holds the provider's credential.\n"
    )
    assert api.calls == [("GET", ROUTE, None)]


def test_json_is_the_whole_answer_and_exits_0_whatever_the_states(
    api: ApiStub,
) -> None:
    """A report can be forged, so no exit code may follow one."""
    grant("secrets:read")
    for missing in (0, 1, 7):
        answer = {**ANSWER, "summary": {**ANSWER["summary"], "missing": missing}}
        api.answer("GET", ROUTE, answer)

        result = run("--json")

        assert result.exit_code == 0, result.output
        document = json.loads(result.stdout)
        assert document["data"] == answer
        assert document["ok"] is True


def sent_with(monkeypatch: pytest.MonkeyPatch) -> list[object]:
    """The credential each request carries, over the stub's answers."""
    bearers: list[object] = []
    answer: Callable[..., Any] = Transport.request

    def request(self: Transport, *arguments: object, **options: Any) -> object:
        bearers.append(options.get("bearer"))
        return answer(self, *arguments, **options)

    monkeypatch.setattr(Transport, "request", request)
    return bearers


def test_only_the_secrets_read_grant_is_ever_sent(
    api: ApiStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    api.answer("GET", ROUTE, ANSWER)
    bearers = sent_with(monkeypatch)
    # The data login, and both other grants, are live and refused here unsent.
    grant("access:write")
    grant("ops:write")

    result = run("--json")

    assert result.exit_code == 1, result.output
    assert json.loads(result.stdout)["refusals"] == [
        {
            "code": "secrets.scope_required",
            "field": "scope",
            "value": "metrics:read",
            "rule": RULE,
            "suggestion": LOGIN,
        }
    ]
    assert bearers == []

    token = grant("secrets:read")
    assert run("--json").exit_code == 0
    assert bearers == [token]


@pytest.mark.parametrize("seconds", [-1, 20], ids=["expired", "within_skew"])
def test_an_expired_grant_is_refused_before_any_request(
    api: ApiStub, seconds: int
) -> None:
    grant("secrets:read", seconds=seconds)

    result = run("--json")

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "secrets.scope_required"
    assert refusal["suggestion"] == LOGIN
    assert api.calls == []


def test_a_grant_for_one_deployment_is_not_sent_to_another(api: ApiStub) -> None:
    grant("secrets:read", origin="https://other.example.com")

    assert run("--json").exit_code == 1
    assert api.calls == []


def test_a_service_credential_is_refused_before_any_request(
    api: ApiStub, monkeypatch: pytest.MonkeyPatch
) -> None:
    grant("secrets:read")
    monkeypatch.setenv("MB_URL", ORIGIN)
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "a" * 43)

    result = run("--json")

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "access.person_required"
    assert api.calls == []


@pytest.mark.parametrize(
    ("status", "body", "code", "suggestion"),
    [
        (
            403,
            {
                "error": "secrets.scope_required",
                "message": "Reading the stack's secrets through mb requires it.",
                "field": "scope",
                "value": "metrics:read",
                "rule": "secrets:read, granted to mb for at most one hour",
                "suggestion": LOGIN,
            },
            "secrets.scope_required",
            LOGIN,
        ),
        (
            403,
            {
                "error": "forbidden",
                "message": "You cannot open Secrets. Ask an admin for access.",
                "field": "permission",
                "value": "open",
                "rule": "secret/open, and a person's own browser session or mb",
                "suggestion": "Ask an admin for access to Secrets.",
            },
            "remote.forbidden",
            "Ask an admin for access to Secrets.",
        ),
        (401, {"error": "unauthorized"}, "remote.unauthenticated", LOGIN),
    ],
    ids=["scope", "policy", "ended"],
)
def test_a_refusal_by_the_deployment_exits_1_with_what_to_do(
    api: ApiStub, status: int, body: object, code: str, suggestion: str
) -> None:
    grant("secrets:read")
    api.answer("GET", ROUTE, body, status)

    result = run("--json")

    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["suggestion"]) == (code, suggestion)
    assert refusal["rule"]


def test_used_wrongly_exits_2(api: ApiStub) -> None:
    for arguments in (["--url", "not an origin"], ["--hints"], ["SOME_NAME"]):
        assert run(*arguments).exit_code == 2, arguments
    assert api.calls == []


def test_help_says_what_it_never_shows_and_that_nothing_may_act_on_it() -> None:
    result = CliRunner().invoke(app, ["secrets", "status", "--help", "--json"])

    said = " ".join(result.stdout.split())
    for text in (
        "Never a value and never a hint",
        "mb secrets show",
        "mb login --scopes secrets:read",
        "Exits 0 whatever the states are",
        "let no job, alert or script act on it",
    ):
        assert text in said


def test_the_grant_is_asked_for_alone_and_kept_apart(api: ApiStub) -> None:
    before = store.credentials_path().read_bytes()
    result = CliRunner().invoke(
        app,
        ["login", "--scopes", "secrets:read", "--url", ORIGIN, "--dry-run", "--json"],
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert document["changed"] == [str(store.write_token_path("secrets:read"))]
    assert '"scope": "metrics:read secrets:read"' in document["diff"]

    for other in ("access:write", "ops:write"):
        both = CliRunner().invoke(
            app, ["login", "--scopes", f"secrets:read {other}", "--url", ORIGIN]
        )
        assert both.exit_code == 2, both.output
    assert api.calls == []

    grant("secrets:read")
    path = store.write_token_path("secrets:read")
    assert path.name == "secrets-read.json"
    assert path.stat().st_mode & 0o777 == 0o600
    assert set(json.loads(path.read_bytes())[ORIGIN]) == {
        "access_token",
        "expires_at",
        "scope",
    }
    assert store.credentials_path().read_bytes() == before
    grant("secrets:read", origin="https://other.example.com")
    grant("access:write")
    preview = CliRunner().invoke(
        app, ["logout", "--url", ORIGIN, "--dry-run", "--json"]
    )
    assert preview.exit_code == 0, preview.output
    diff = json.loads(preview.stdout)["diff"]
    # Every grant it would remove, each once and side by side.
    for name in ("read_login", "access_write_grant", "secrets_read_grant"):
        assert diff.count(f'"{name}"') == 1, diff
    logout = CliRunner().invoke(app, ["logout", "--url", ORIGIN, "--json"])
    assert logout.exit_code == 0, logout.output
    assert str(path) in json.loads(logout.stdout)["changed"]
    assert store.read_write_token(ORIGIN, now=0, scope="secrets:read") is None
    assert store.read_write_token(
        "https://other.example.com", now=0, scope="secrets:read"
    )


@pytest.mark.parametrize("hazard", ["mode", "symlink", "scope"])
def test_the_grants_file_keeps_the_stores_defenses(hazard: str, tmp_path: Path) -> None:
    token = grant("secrets:read")
    path = store.write_token_path("secrets:read")
    if hazard == "mode":
        path.chmod(0o644)
    elif hazard == "symlink":
        outside = tmp_path / "outside"
        path.rename(outside)
        path.symlink_to(outside)
    else:
        document = json.loads(path.read_bytes())
        document[ORIGIN]["scope"] = "metrics:read secrets:read access:write"
        path.write_text(json.dumps(document))

    with pytest.raises(RefusalError) as caught:
        store.read_write_token(ORIGIN, now=0, scope="secrets:read")

    assert caught.value.refusals[0].code == "auth.storage"
    assert token not in str(caught.value)
