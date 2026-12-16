"""How a connection authenticates is declared, checked and bound, never guessed."""

import base64
import hashlib
import hmac
from pathlib import Path
from typing import Any

import pytest
import yaml
from writes_support import write

from metrics_book.page_catalog import bound_connection
from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    connection_problems,
    load_connection_operation,
)
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes

TOKEN = "synthetic-token"
SIGNING_KEY = "whsec_" + base64.b64encode(b"k" * 32).decode()


def connection(**changes: Any) -> dict[str, Any]:
    document: dict[str, Any] = {
        "kind": "http",
        "origin": "https://crm.example.com",
        "secret_names": ["CONNECTION__CRM__TOKEN"],
        "allow": [
            {"operation": "create_task", "method": "POST", "path": "/tasks/{note}"}
        ],
    }
    document.update(changes)
    return document


def load(root: Path, document: dict[str, Any]) -> ConnectionOperation:
    write(root, "connections/crm.yml", document)
    return load_connection_operation(root, "crm", "create_task")


def request(
    operation: ConnectionOperation, secrets: dict[str, str], body: bytes = b"{}"
) -> tuple[str, dict[str, str]]:
    target, headers = operation.request(
        secrets,
        body,
        fields={"note": "a/b", "entity_key": "row 1"},
        send_id="send-1",
        timestamp=1700000000,
    )
    assert len({name.lower() for name, _ in headers}) == len(headers)
    return target, dict(headers)


def test_named_headers_and_a_public_header_carry_their_values(declared: Path) -> None:
    operation = load(
        declared,
        connection(
            secret_names=["CONNECTION__CRM__TOKEN", "CONNECTION__CRM__APP_KEY"],
            auth={
                "headers": [
                    {
                        "name": "Authorization",
                        "prefix": "Token ",
                        "secret": "CONNECTION__CRM__TOKEN",
                    },
                    {"name": "X-App-Key", "secret": "CONNECTION__CRM__APP_KEY"},
                ]
            },
            headers={"Idempotency-Key": "{send_id}", "X-Api-Version": "2"},
        ),
    )
    _, headers = request(
        operation,
        {"CONNECTION__CRM__TOKEN": TOKEN, "CONNECTION__CRM__APP_KEY": "app"},
    )
    assert headers == {
        "Idempotency-Key": "send-1",
        "X-Api-Version": "2",
        "Authorization": "Token " + TOKEN,
        "X-App-Key": "app",
    }


@pytest.mark.parametrize(
    "name,header,value",
    [
        ("CONNECTION__CRM__TOKEN", "Authorization", "Bearer " + TOKEN),
        ("CONNECTION__CRM__API_KEY", "X-API-Key", TOKEN),
    ],
)
def test_one_credential_without_auth_keeps_its_header(
    declared: Path, name: str, header: str, value: str
) -> None:
    operation = load(declared, connection(secret_names=[name]))
    assert request(operation, {name: TOKEN})[1] == {header: value}


@pytest.mark.parametrize("password", [None, "CONNECTION__CRM__PASSWORD"])
def test_basic_auth(declared: Path, password: str | None) -> None:
    basic = {"username": "CONNECTION__CRM__TOKEN"}
    secrets = {"CONNECTION__CRM__TOKEN": "user"}
    if password:
        basic["password"] = password
        secrets[password] = "pa:ss"
    operation = load(
        declared, connection(secret_names=list(secrets), auth={"basic": basic})
    )
    expected = "user:pa:ss" if password else "user:"
    assert request(operation, secrets)[1] == {
        "Authorization": "Basic " + base64.b64encode(expected.encode()).decode()
    }


def test_basic_username_cannot_hold_the_separator(declared: Path) -> None:
    operation = load(
        declared,
        connection(auth={"basic": {"username": "CONNECTION__CRM__TOKEN"}}),
    )
    with pytest.raises(ValueError, match="connection_secret_value"):
        request(operation, {"CONNECTION__CRM__TOKEN": "a:b"})


@pytest.mark.parametrize("encoding", ["hex", "base64"])
def test_hmac_signature_covers_the_exact_body(declared: Path, encoding: str) -> None:
    operation = load(
        declared,
        connection(
            auth={
                "sign": {
                    "scheme": "hmac_sha256",
                    "secret": "CONNECTION__CRM__TOKEN",
                    "header": "X-Signature",
                    "prefix": "sha256=",
                    "encoding": encoding,
                }
            }
        ),
    )
    _, headers = request(operation, {"CONNECTION__CRM__TOKEN": TOKEN}, b'{"a":1}')
    mac = hmac.new(TOKEN.encode(), b'{"a":1}', hashlib.sha256)
    signature = (
        mac.hexdigest()
        if encoding == "hex"
        else base64.b64encode(mac.digest()).decode()
    )
    assert headers == {"X-Signature": "sha256=" + signature}


def test_standard_webhooks_signs_the_id_time_and_body(declared: Path) -> None:
    operation = load(
        declared,
        connection(
            auth={
                "sign": {
                    "scheme": "standard_webhooks",
                    "secret": "CONNECTION__CRM__TOKEN",
                }
            }
        ),
    )
    _, headers = request(operation, {"CONNECTION__CRM__TOKEN": SIGNING_KEY}, b"{}")
    expected = hmac.new(b"k" * 32, b"send-1.1700000000.{}", hashlib.sha256)
    assert headers == {
        "webhook-id": "send-1",
        "webhook-timestamp": "1700000000",
        "webhook-signature": "v1," + base64.b64encode(expected.digest()).decode(),
    }
    with pytest.raises(ValueError, match="connection_secret_value"):
        request(operation, {"CONNECTION__CRM__TOKEN": TOKEN})


def url_connection() -> dict[str, Any]:
    return connection(
        secret_names=["CONNECTION__CRM__URL"],
        auth={"url": "CONNECTION__CRM__URL"},
        allow=[{"operation": "create_task", "method": "POST"}],
    )


@pytest.mark.parametrize(
    "value,target",
    [
        ("https://crm.example.com/services/T0/B0/xyz", "/services/T0/B0/xyz"),
        ("https://CRM.example.com:443/hook?sig=a%2Fb&v=1", "/hook?sig=a%2Fb&v=1"),
        ("https://crm.example.com", "/"),
    ],
)
def test_secret_url_gives_only_its_path_and_query(
    declared: Path, value: str, target: str
) -> None:
    operation = load(declared, url_connection())
    assert request(operation, {"CONNECTION__CRM__URL": value}) == (target, {})


@pytest.mark.parametrize(
    "value",
    [
        "http://crm.example.com/hook",
        "https://other.example.com/hook",
        "https://crm.example.com.evil.test/hook",
        "https://user@crm.example.com/hook",
        "https://crm.example.com@evil.test/hook",
        "https://crm.example.com:8443/hook",
        "https://crm.example.com/hook#part",
        "https://crm.example.com/a b",
        "/services/hook",
    ],
)
def test_secret_url_off_the_declared_origin_is_refused(
    declared: Path, value: str
) -> None:
    operation = load(declared, url_connection())
    with pytest.raises(ValueError, match="connection_secret_url"):
        request(operation, {"CONNECTION__CRM__URL": value})


def test_path_takes_the_row_key(declared: Path) -> None:
    operation = load(
        declared,
        connection(
            allow=[
                {
                    "operation": "create_task",
                    "method": "DELETE",
                    "path": "/tasks/{entity_key}",
                }
            ]
        ),
    )
    assert request(operation, {"CONNECTION__CRM__TOKEN": TOKEN})[0] == "/tasks/row%201"


@pytest.mark.parametrize(
    "changes,code",
    [
        ({"headers": {"Host": "other.test"}}, "header_invalid"),
        ({"headers": {"content-length": "1"}}, "header_invalid"),
        ({"headers": {"Proxy-Authorization": "x"}}, "header_invalid"),
        ({"headers": {"X Bad": "x"}}, "header_invalid"),
        ({"headers": {"authorization": "x"}}, "header_invalid"),
        ({"headers": {"X-Auth-Token": "literal"}}, "header_invalid"),
        ({"headers": {"X-Client-Secret": "literal"}}, "header_invalid"),
        ({"headers": {"X_API_KEY": "literal"}}, "header_invalid"),
        ({"headers": {"Ocp-Apim-Subscription-Key": "literal"}}, "header_invalid"),
        ({"headers": {"X-Tenant": "Bearer literal"}}, "header_invalid"),
        ({"headers": {"X-HTTP-Method-Override": "DELETE"}}, "header_invalid"),
        ({"headers": {"X-Forwarded-Host": "other.test"}}, "header_invalid"),
        ({"headers": {"X-A": ""}}, "header_invalid"),
        ({"headers": {"X-A": "trailing "}}, "header_invalid"),
        ({"headers": {"X-A": "line\r\nbreak"}}, "header_invalid"),
        ({"headers": {"X-A": "{entity_key}"}}, "header_invalid"),
        (
            {
                "auth": {
                    "headers": [{"name": "X-A", "secret": "CONNECTION__CRM__TOKEN"}]
                },
                "headers": {"x-a": "1"},
            },
            "header_invalid",
        ),
        (
            {"auth": {"basic": {"username": "CONNECTION__CRM__OTHER"}}},
            "secrets_invalid",
        ),
        (
            {
                "secret_names": [
                    "CONNECTION__CRM__TOKEN",
                    "CONNECTION__CRM__UNUSED",
                ],
                "auth": {"basic": {"username": "CONNECTION__CRM__TOKEN"}},
            },
            "secrets_invalid",
        ),
        ({"secret_names": ["CONNECTION__CRM__PASSWORD"]}, "secret_name_invalid"),
        (
            {
                "secret_names": ["CONNECTION__OTHER__TOKEN"],
                "auth": {"basic": {"username": "CONNECTION__OTHER__TOKEN"}},
            },
            "secret_name_invalid",
        ),
        (
            {
                "auth": {
                    "sign": {
                        "scheme": "hmac_sha256",
                        "secret": "CONNECTION__CRM__TOKEN",
                    }
                }
            },
            "auth_invalid",
        ),
        (
            {
                "auth": {
                    "sign": {
                        "scheme": "standard_webhooks",
                        "secret": "CONNECTION__CRM__TOKEN",
                        "header": "X-Signature",
                    }
                }
            },
            "auth_invalid",
        ),
        (
            {"auth": {"url": "CONNECTION__CRM__TOKEN"}},
            "path_invalid",
        ),
        (
            {"allow": [{"operation": "create_task", "method": "POST"}]},
            "path_invalid",
        ),
    ],
)
def test_unsound_connections_are_refused_by_check_and_by_the_sender(
    declared: Path, changes: dict[str, Any], code: str
) -> None:
    document = connection(**changes)
    assert code in {p.code for p in connection_problems("crm", document)}
    write(declared, "connections/crm.yml", document)
    found = check_writes(declared / "semantic", read_repo(declared / "semantic"))
    assert f"connections.{code}" in {problem.code for problem in found}
    with pytest.raises((ValueError, ProjectError)):
        load_connection_operation(declared, "crm", "create_task")


def test_an_action_that_deletes_asks_for_confirmation(declared: Path) -> None:
    document = connection(
        allow=[
            {
                "operation": "create_task",
                "method": "DELETE",
                "path": "/tasks/{entity_key}",
            }
        ]
    )
    write(declared, "connections/crm.yml", document)
    action = yaml.safe_load((declared / "actions/create_task.yml").read_text())

    def codes() -> set[str]:
        found = check_writes(declared / "semantic", read_repo(declared / "semantic"))
        return {problem.code for problem in found}

    assert "actions.confirm_required" in codes()
    write(declared, "actions/create_task.yml", {**action, "confirm": True})
    assert "actions.confirm_required" not in codes()


@pytest.mark.parametrize(
    "changes",
    [
        {"headers": {"X-Api-Version": "2"}},
        {"auth": {"basic": {"username": "CONNECTION__CRM__TOKEN"}}},
        {
            "auth": {
                "headers": [
                    {
                        "name": "Authorization",
                        "prefix": "Token ",
                        "secret": "CONNECTION__CRM__TOKEN",
                    }
                ]
            }
        },
    ],
)
def test_changing_how_it_authenticates_changes_what_a_send_is_bound_to(
    declared: Path, changes: dict[str, Any]
) -> None:
    before = load(declared, connection())
    after = load(declared, connection(**changes))
    assert before.digest != after.digest
    # The api reads this digest rather than computing its own.
    assert bound_connection(connection(**changes))["allow"][0]["digest"] == after.digest
    assert "digest" not in bound_connection(connection())["allow"][0]


def test_a_refused_header_value_is_not_repeated_in_the_refusal() -> None:
    document = connection(headers={"X-A": "synthetic\r\nvalue"})
    problems = connection_problems("crm", document)
    assert [p.value for p in problems] == ["X-A"]


def test_no_field_takes_the_name_of_the_row_key(declared: Path) -> None:
    action = yaml.safe_load((declared / "actions/create_task.yml").read_text())
    action["fields"] = [{"name": "entity_key", "type": "text", "max": 100}]
    write(declared, "actions/create_task.yml", action)
    write(declared, "connections/crm.yml", connection())
    found = check_writes(declared / "semantic", read_repo(declared / "semantic"))
    assert "actions.field_reserved" in {problem.code for problem in found}
