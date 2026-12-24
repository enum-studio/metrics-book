"""`mb connections test` shows what a connection sends, and sends nothing."""

import hashlib
import hmac
import json
import re
import socket
from pathlib import Path
from typing import Any, NoReturn

import pytest
from typer.testing import CliRunner
from writes_support import write

from metrics_book import help_topics
from metrics_book.cli import app
from metrics_book.output.result import REFUSAL_CODES
from metrics_book.project.connection_sign_in import EXAMPLES
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes

ID, SECRET, SIGNING = (
    f"CONNECTION__SHOP__{name}" for name in ("CLIENT_ID", "CLIENT_SECRET", "SIGNING")
)
SHOP: dict[str, Any] = {
    "kind": "http",
    "origin": "https://shop.example.com",
    "secret_names": [ID, SECRET, SIGNING],
    "auth": {
        "client_credentials": {
            "url": "https://login.example.com/oauth/token",
            "client_id": ID,
            "client_secret": SECRET,
            "send": "basic",
            "header": "X-Shop-Token",
        },
        "sign": {"scheme": "hmac_sha256", "secret": SIGNING, "header": "X-Signature"},
    },
    "allow": [
        {"operation": "create", "method": "POST", "path": "/products/{entity_key}"}
    ],
}
REQUESTS: dict[str, Any] = {
    "token_request": {
        "url": "https://login.example.com/oauth/token",
        "headers": {"Authorization": f"Basic {{{ID}}}:{{{SECRET}}}"},
        "form": {"grant_type": "client_credentials"},
    },
    "request": {
        "method": "POST",
        "url": "https://shop.example.com/products/1001",
        "headers": {
            "X-Signature": hmac.new(
                b"made-up-key", b'{"action": "create"}', hashlib.sha256
            ).hexdigest(),
            "X-Shop-Token": "{token}",
        },
        "body": '{"action": "create"}',
    },
}
CASE: dict[str, Any] = {
    "name": "a new product",
    "operation": "create",
    "secrets": {ID: "made-up-id", SECRET: "made-up/secret+", SIGNING: "made-up-key"},
    "time": "2026-01-01T09:00:00Z",
    "send_id": "send-1",
    "entity_key": "1001",
    "body": '{"action": "create"}',
    "token_answer": {"access_token": "made-up-token"},
    "expect": REQUESTS,
}


@pytest.fixture(autouse=True)
def offline(monkeypatch: pytest.MonkeyPatch) -> None:
    def refused(*arguments: object, **options: object) -> NoReturn:
        raise AssertionError("mb connections test opens no connection")

    monkeypatch.setattr(socket, "create_connection", refused)
    monkeypatch.setattr(socket, "getaddrinfo", refused)


def run(root: Path, name: str = "shop") -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(
        app, ["connections", "test", name, "--project", str(root), "--json"]
    )
    return result.exit_code, json.loads(result.stdout)


def shop(root: Path, case: dict[str, Any], connection: dict[str, Any] = SHOP) -> Path:
    write(root, "connections/shop.yml", connection)
    write(root, "tests/connections/shop.yml", [case])
    return root


def test_each_request_is_shown_with_its_secrets_as_names(declared: Path) -> None:
    exit_code, document = run(shop(declared, CASE))
    assert exit_code == 0, document
    [test] = document["tests"]
    assert test == {"name": "a new product", "passed": True, **REQUESTS}
    assert not [value for value in CASE["secrets"].values() if value in str(document)]
    assert "made-up-token" not in str(document)


def test_a_request_that_differs_names_the_part_and_what_left(declared: Path) -> None:
    changed = json.loads(json.dumps(CASE))
    del changed["expect"]["request"]["headers"]["X-Shop-Token"]
    changed["expect"]["request"]["url"] = "https://shop.example.com/products/7"
    exit_code, document = run(shop(declared, changed))
    assert exit_code == 1
    assert [
        (each["code"], each["field"].rpartition("product.")[2], each["value"])
        for each in document["refusals"]
    ] == [
        ("connections.test_failed", "request.headers.x-shop-token", "{token}"),
        (
            "connections.test_failed",
            "request.url",
            "https://shop.example.com/products/1001",
        ),
    ]
    # The answer still holds the whole request, to copy where it is right.
    assert document["tests"][0]["request"] == REQUESTS["request"]


def test_a_signing_key_is_made_by_the_command(declared: Path) -> None:
    account = "CONNECTION__SHOP__ACCOUNT"
    connection = {
        **SHOP,
        "secret_names": [account],
        "auth": {
            "jwt": {
                "algorithm": "RS256",
                "key": account,
                "key_field": "private_key",
                "issuer": {"field": "client_email"},
                "claims": {"aud": "https://shop.example.com"},
            }
        },
    }
    case = {
        **{key: CASE[key] for key in ("name", "operation", "time", "send_id")},
        "entity_key": "1001",
        "secrets": {account: {"client_email": "robot@example.com"}},
        "expect": {
            "request": {
                "method": "POST",
                "url": "https://shop.example.com/products/1001",
                "headers": {"Authorization": "Bearer {jwt}"},
                "jwt": {
                    "header": {"alg": "RS256", "typ": "JWT"},
                    "claims": {
                        "aud": "https://shop.example.com",
                        "iss": "robot@example.com",
                        "iat": 1767257970,
                        "exp": 1767258270,
                    },
                },
            }
        },
    }
    exit_code, document = run(shop(declared, case, connection))
    assert exit_code == 0, document
    # A key written into the test would be a private key in git.
    exit_code, document = run(
        shop(declared, {**case, "secrets": {account: "a-private-key"}}, connection)
    )
    assert exit_code == 1
    assert document["refusals"][0]["code"] == "connections.test_invalid"


@pytest.mark.parametrize(
    "change,field",
    [
        ({"operation": "creat"}, "operation"),
        ({"secrets": {ID: "made-up-id"}}, "secrets"),
        ({"secrets": {**CASE["secrets"], "OTHER": "made-up-value"}}, "secrets"),
        ({"time": "2026-02-31T09:00:00Z"}, "time"),
        ({"token_answer": None}, "token_answer"),
    ],
)
def test_a_test_that_cannot_run_says_what_to_write(
    declared: Path, change: dict[str, Any], field: str
) -> None:
    case = {k: v for k, v in {**CASE, **change}.items() if v is not None}
    exit_code, document = run(shop(declared, case))
    [refusal] = document["refusals"]
    assert (exit_code, refusal["code"]) == (1, "connections.test_invalid")
    assert refusal["field"].endswith(f".{field}")
    assert refusal["suggestion"]


def test_what_the_sender_refuses_fails_the_test(declared: Path) -> None:
    case = {**CASE, "token_answer": {"error": "invalid_client"}}
    exit_code, document = run(shop(declared, case))
    [refusal] = document["refusals"]
    assert (exit_code, refusal["code"], refusal["value"]) == (
        1,
        "connections.test_failed",
        "connection_token_answer",
    )


def test_a_connection_that_is_missing_untested_or_unsound(declared: Path) -> None:
    write(declared, "connections/shop.yml", SHOP)
    for name, code in (
        ("../stack", "connections.unknown"),
        ("sho", "connections.unknown"),
        ("shop", "connections.test_missing"),
    ):
        exit_code, document = run(declared, name)
        assert (exit_code, document["refusals"][0]["code"]) == (1, code)
        assert document["refusals"][0]["suggestion"]
    for auth, code in (
        ({"oauth": {}}, "connections.auth_unknown"),
        ({"client_credentials": {}}, "connections.auth_incomplete"),
    ):
        exit_code, document = run(shop(declared, CASE, {**SHOP, "auth": auth}))
        assert (exit_code, document["refusals"][0]["code"]) == (1, code)


@pytest.mark.parametrize(
    "change",
    [
        {"auth": {"oauth": {}}},
        {"auth": {"client_credentials": {}}},
        {"kind": "grpc"},
        {"origin": "http://shop.example.com"},
        {"secret_names": [ID, SECRET]},
        {
            "allow": [
                {"operation": "create", "method": "POST", "path": "/a/./{entity_key}"}
            ]
        },
    ],
)
def test_the_command_refuses_what_check_refuses_in_the_same_words(
    declared: Path, change: dict[str, Any]
) -> None:
    _, document = run(shop(declared, CASE, {**SHOP, **change}))
    checked = [
        problem
        for problem in check_writes(
            declared / "semantic", read_repo(declared / "semantic")
        )
        if problem.path.name == "shop.yml"
        and problem.code.startswith("connections.")
        and problem.code != "connections.secret_undeclared"
    ]
    assert checked
    assert [
        (each["code"], each["field"], each["rule"], each["suggestion"])
        for each in document["refusals"]
    ] == [
        (p.code, f"connections/shop.yml:{p.field}", p.rule, p.suggestion)
        for p in checked
    ]
    # mb connections test --help and the reference name every code it answers.
    assert {p.code for p in checked} <= set(REFUSAL_CODES["connections test"])


def test_the_help_topic_shows_every_way_to_sign_in_and_its_examples_pass(
    declared: Path,
) -> None:
    body = help_topics.read("connections").body
    for name in EXAMPLES:
        assert f"`{name}`" in body, name
    blocks = re.findall(r"```yaml\n(.*?)```", body, re.S)
    named = {text: re.match(r"# (\S+)", text) for text in blocks}
    files = {name[1]: text for text, name in named.items() if name is not None}
    # A block that names no file is a piece of one, and only `allow` is shown so.
    pieces = [text for text, name in named.items() if name is None]
    assert [text.splitlines()[0] for text in pieces] == ["allow:"]
    # As a reader copies them: YAML written anew would hold another time.
    for path, text in files.items():
        (declared / path).parent.mkdir(parents=True, exist_ok=True)
        (declared / path).write_text(text)
    names = [Path(path).stem for path in files if path.startswith("connections/")]
    assert names
    for name in names:
        exit_code, document = run(declared, name)
        assert exit_code == 0, document


@pytest.mark.parametrize("value", ["shop=https://shop.staging.example.com", "nonsense"])
def test_a_set_connection_origins_is_not_read(
    declared: Path, monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("CONNECTION_ORIGINS", value)
    exit_code, document = run(shop(declared, CASE))
    assert exit_code == 0, document
    assert document["tests"][0]["request"] == REQUESTS["request"]
