"""CONNECTION_ORIGINS moves where a connection's requests go, never what a queued
send is bound to. A value that cannot be read gives no operation at all: never the
file's origin in its place."""

import json
from pathlib import Path
from typing import Any

import pytest
from connection_auth_security_test import connection, request
from writes_support import write

from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    load_connection_operation,
)
from metrics_book.project.connection_origins import (
    bound_digest,
    deployed_connection_origins,
)
from metrics_book.project.connection_sign_in import moved_sign_in

CASES: list[dict[str, Any]] = json.loads(
    (
        Path(__file__).resolve().parents[4]
        / "stack/tests/fixtures/connection_origins.json"
    ).read_text()
)
VARIABLE = "CONNECTION_ORIGINS"
FILE = "https://crm.example.com"
STAGING = "https://crm.staging.example.com"
MOVED = {VARIABLE: f"crm={STAGING}"}
NAMES = ("CONNECTION__CRM__CLIENT_ID", "CONNECTION__CRM__CLIENT_SECRET")


def load(
    root: Path, document: dict[str, Any], environ: dict[str, str] | None = None
) -> ConnectionOperation:
    write(root, "connections/crm.yml", document)
    return load_connection_operation(root, "crm", "create_task", environ)


def client_credentials(url: str) -> dict[str, Any]:
    settings = {"url": url, "client_id": NAMES[0], "client_secret": NAMES[1]}
    return connection(secret_names=list(NAMES), auth={"client_credentials": settings})


def token_address(operation: ConnectionOperation) -> tuple[str, str]:
    asked = operation.token_request(
        dict.fromkeys(NAMES, "synthetic"), send_id="s", timestamp=1700000000
    )
    assert asked is not None
    return asked.host, asked.target


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_the_shared_cases(case: dict[str, Any]) -> None:
    def signed_in(origins: dict[str, str]) -> None:
        for name, auth in case.get("auth", {}).items():
            document = {
                "origin": case["connections"][name],
                "auth": auth,
                "allow": case["allow"][name],
            }
            moved_sign_in(document, origins[name])

    if case.get("refused") == "connection_token_url":
        found = deployed_connection_origins(case["connections"], case["value"])
        with pytest.raises(ValueError, match="connection_token_url"):
            signed_in(found)
        return
    if "origins" in case:
        found = deployed_connection_origins(case["connections"], case["value"])
        assert {**case["connections"], **found} == case["origins"]
        signed_in(case["origins"])
        return
    with pytest.raises(ProjectError) as refused:
        deployed_connection_origins(case["connections"], case["value"])
    assert case["refused"] in str(refused.value)


@pytest.mark.parametrize(
    "value", ["crm=https://user:synthetic-pass@crm.example.com", "synthetic-pass"]
)
def test_a_refusal_never_repeats_the_address(value: str) -> None:
    with pytest.raises(ProjectError) as refused:
        deployed_connection_origins(["crm"], value)
    assert "synthetic-pass" not in str(refused.value)


def test_the_origin_moves_and_the_digest_stays(
    declared: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(VARIABLE, raising=False)
    files = load(declared, connection())
    monkeypatch.setenv(VARIABLE, MOVED[VARIABLE])
    moved = load(declared, connection())
    assert (files.origin, moved.origin) == (FILE, STAGING)
    assert moved.digest == files.digest
    # {} reads the files alone, as a file test does.
    assert load(declared, connection(), {}) == files


@pytest.mark.parametrize(
    "value",
    ["crm=http://crm.staging.example.com", "billing=https://a.example.com", "crm"],
)
def test_a_bad_value_gives_no_operation(declared: Path, value: str) -> None:
    with pytest.raises(ProjectError):
        load(declared, connection(), {VARIABLE: value})


def test_a_token_address_on_the_connections_origin_moves(declared: Path) -> None:
    document = client_credentials(f"{FILE}/oauth/token")
    moved = load(declared, document, MOVED)
    assert token_address(moved) == ("crm.staging.example.com", "/oauth/token")
    assert moved.digest == load(declared, document, {}).digest


def test_a_token_address_on_another_host_stays(declared: Path) -> None:
    document = client_credentials("https://login.example.com/oauth/token")
    moved = load(declared, document, MOVED)
    assert token_address(moved) == ("login.example.com", "/oauth/token")


def test_no_origin_is_moved_onto_a_token_address_it_could_call(declared: Path) -> None:
    document = client_credentials("https://login.example.com/tasks/token")
    with pytest.raises(ValueError, match="connection_token_url"):
        load(declared, document, {VARIABLE: "crm=https://login.example.com"})


def test_a_secret_url_is_on_the_origin_in_use(declared: Path) -> None:
    name = "CONNECTION__CRM__URL"
    document = connection(
        secret_names=[name],
        auth={"url": name},
        allow=[{"operation": "create_task", "method": "POST"}],
    )
    moved = load(declared, document, MOVED)
    target, _ = request(moved, {name: f"{STAGING}/hooks/a"})
    assert target == "/hooks/a"
    with pytest.raises(ValueError, match="connection_secret_url"):
        request(moved, {name: f"{FILE}/hooks/a"})


BINDINGS: list[dict[str, Any]] = json.loads(
    (
        Path(__file__).resolve().parents[4]
        / "stack/tests/fixtures/connection_bindings.json"
    ).read_text()
)


@pytest.mark.parametrize("case", BINDINGS, ids=[case["name"] for case in BINDINGS])
def test_a_send_is_bound_as_the_api_binds_it(case: dict[str, Any]) -> None:
    assert (
        bound_digest(case["digest"], case["connections"], case["origins"])
        == case["bound"]
    )
