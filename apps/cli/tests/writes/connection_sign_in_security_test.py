"""What each way to sign in builds, and which declarations it refuses."""

import base64
import json
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl

import pytest
from connection_auth_security_test import connection, load, request
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from writes_support import write

from metrics_book.output.codes import MAX_CREDENTIAL_BYTES
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import bound_connection, page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    connection_problems,
    load_connection_operation,
)
from metrics_book.project.connection_sign_in import LEAST_RSA_BITS, TokenRequest
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

ID, SECRET, REFRESH, KEY = (
    f"CONNECTION__CRM__{name}"
    for name in ("CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN", "KEY")
)
TOKEN_URL = "https://login.example.com/oauth/token"
NOW = 1700000000


def client_credentials(**changes: Any) -> dict[str, Any]:
    settings = {"url": TOKEN_URL, "client_id": ID, "client_secret": SECRET, **changes}
    return connection(secret_names=[ID, SECRET], auth={"client_credentials": settings})


def refresh_token(**changes: Any) -> dict[str, Any]:
    settings = {
        "url": TOKEN_URL,
        "client_id": ID,
        "refresh_token": REFRESH,
        "changes": False,
        **changes,
    }
    return connection(secret_names=[ID, REFRESH], auth={"refresh_token": settings})


def jwt(**changes: Any) -> dict[str, Any]:
    settings = {"algorithm": "ES256", "key": KEY, **changes}
    return connection(secret_names=[KEY], auth={"jwt": settings})


def query(**changes: Any) -> dict[str, Any]:
    name = "CONNECTION__CRM__API_KEY"
    settings = {"name": "api_key", "secret": name, **changes}
    return connection(secret_names=[name], auth={"query": settings})


def ask(operation: ConnectionOperation, secrets: dict[str, str]) -> TokenRequest | None:
    return operation.token_request(secrets, send_id="send-1", timestamp=NOW)


def codes(declared: Path, document: dict[str, Any]) -> set[str]:
    return {problem.code for problem in problems(declared, document)}


def problems(declared: Path, document: dict[str, Any]) -> list[Problem]:
    write(declared, "connections/crm.yml", document)
    return check_writes(declared / "semantic", read_repo(declared / "semantic"))


def test_a_key_in_the_address_stands_encoded_after_the_path(declared: Path) -> None:
    operation = load(declared, query())
    secrets = {"CONNECTION__CRM__API_KEY": "a&b=c #/%"}
    target, headers = request(operation, secrets)
    assert target == "/tasks/a%2Fb?api_key=a%26b%3Dc%20%23%2F%25"
    assert headers == {}
    [note] = [
        each
        for each in problems(declared, query())
        if each.code == "connections.key_in_address"
    ]
    assert note.severity == "warning"


@pytest.mark.parametrize(
    "changes,header,value",
    [
        ({}, "Authorization", "Bearer fetched"),
        ({"header": "X-Access-Token"}, "X-Access-Token", "fetched"),
        ({"header": "X-Auth", "prefix": "Token "}, "X-Auth", "Token fetched"),
    ],
)
def test_the_header_that_carries_the_token(
    declared: Path, changes: dict[str, str], header: str, value: str
) -> None:
    operation = load(declared, client_credentials(**changes))
    secrets = {ID: "id", SECRET: "secret"}
    _, headers = operation.request(
        secrets,
        b"{}",
        fields={"note": "a"},
        send_id="s",
        timestamp=NOW,
        token="fetched",
    )
    assert headers == [(header, value)]
    # Without a token the request is never built, so it is never sent bare.
    with pytest.raises(ValueError, match="connection_token_missing"):
        request(operation, secrets)


def test_a_token_request_shows_no_secret_when_printed(declared: Path) -> None:
    operation = load(declared, client_credentials(scope="a b", audience="crm"))
    asked = ask(operation, {ID: "the-id", SECRET: "the-secret"})
    assert asked is not None
    assert (asked.host, asked.target) == ("login.example.com", "/oauth/token")
    assert dict(parse_qsl(asked.body.decode())) == {
        "grant_type": "client_credentials",
        "client_id": "the-id",
        "client_secret": "the-secret",
        "scope": "a b",
        "audience": "crm",
    }
    assert "the-secret" not in repr(asked)


def pem(key: rsa.RSAPrivateKey | ec.EllipticCurvePrivateKey) -> str:
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()


def test_only_the_declared_kind_of_key_signs_and_none_is_quoted(
    declared: Path,
) -> None:
    curve = pem(ec.generate_private_key(ec.SECP256R1()))
    operation = load(declared, jwt(claims={"jti": "{send_id}"}))
    assert request(operation, {KEY: curve})[1]["Authorization"].startswith("Bearer ey")
    for value in (
        "",
        "not a key",
        curve + "\0",
        " " * 65536 + curve,
        pem(ec.generate_private_key(ec.SECP384R1())),
        pem(rsa.generate_private_key(public_exponent=65537, key_size=2048)),
    ):
        with pytest.raises(ValueError) as raised:
            request(operation, {KEY: value})
        assert str(raised.value) == "connection_secret_key"
        assert raised.value.__context__ is None
    # One bit short of the least that signs.
    weak = pem(
        rsa.generate_private_key(public_exponent=65537, key_size=LEAST_RSA_BITS - 1)
    )
    with pytest.raises(ValueError, match="connection_secret_key"):
        request(load(declared, jwt(algorithm="RS256")), {KEY: weak})


@pytest.mark.parametrize("value", ["{", "[]", "{}", '{"private_key": 7}'])
def test_a_key_file_that_holds_no_key_is_refused(declared: Path, value: str) -> None:
    operation = load(declared, jwt(key_field="private_key"))
    with pytest.raises(ValueError) as raised:
        request(operation, {KEY: value})
    assert str(raised.value) == "connection_secret_key"


def test_a_line_break_is_refused_where_no_key_is_expected(declared: Path) -> None:
    broken = "one\ntwo"
    with pytest.raises(ValueError, match="connection_secret_value"):
        request(load(declared, query()), {"CONNECTION__CRM__API_KEY": broken})
    with pytest.raises(ValueError, match="connection_secret_value"):
        ask(load(declared, client_credentials()), {ID: "id", SECRET: broken})


@pytest.mark.parametrize(
    "document,code",
    [
        (client_credentials(url="http://login.example.com/token"), "token_url_unsafe"),
        (client_credentials(url="https://10.0.0.1/token"), "token_url_unsafe"),
        (client_credentials(url="https://login.internal/token"), "token_url_unsafe"),
        (client_credentials(url="https://a@login.example.com/t"), "token_url_unsafe"),
        (
            client_credentials(url="https://login.example.com:8443/t"),
            "token_url_unsafe",
        ),
        (
            client_credentials(url="https://login.example.com/a/../b"),
            "token_url_unsafe",
        ),
        (client_credentials(url="https://login.example.com/a%2Fb"), "token_url_unsafe"),
        (client_credentials(url="https://login.example.com/t?a=b"), "token_url_unsafe"),
        (client_credentials(url="https://login.example.com/a/./b"), "token_url_unsafe"),
        (client_credentials(url="https://login.example.com/a/."), "token_url_unsafe"),
        # The allowed operation is /tasks/{note}, and note may hold an encoded slash.
        (
            client_credentials(url="https://crm.example.com/tasks/oauth/token"),
            "token_url_unsafe",
        ),
        (client_credentials(url="https://crm.example.com/tasks/t"), "token_url_unsafe"),
        (
            client_credentials(url="https://crm.example.com/Tasks/t/"),
            "token_url_unsafe",
        ),
        (
            client_credentials(url="https://crm.example.com:443/tasks/t"),
            "token_url_unsafe",
        ),
        (client_credentials(header="Host"), "header_invalid"),
        (client_credentials(prefix="a\r\nb"), "header_invalid"),
        (client_credentials(extra={"client_secret": "x"}), "auth_invalid"),
        (client_credentials(extra={"grant_type": "password"}), "auth_invalid"),
        (client_credentials(extra={"user_password": "x"}), "auth_invalid"),
        (client_credentials(extra={"Grant_Type": "password"}), "auth_invalid"),
        (client_credentials(extra={"SCOPE": "admin"}), "auth_invalid"),
        (refresh_token(send="basic"), "auth_invalid"),
        (jwt(claims={"exp": 1}), "auth_invalid"),
        (jwt(claims={"iss": "me"}), "auth_invalid"),
        (jwt(claims={"jti": "{entity_key}"}), "auth_invalid"),
        (jwt(claims={"aud": ["crm", "{entity_key}"]}), "auth_invalid"),
        (jwt(issuer={"field": "client_email"}), "auth_invalid"),
        *(
            (jwt(key_field="private_key", **{name: value}), "auth_invalid")
            for name in ("issuer", "subject", "key_id")
            for value in ({"field": "private_key"}, "one\ntwo", "caf\u00e9", "\x7f")
        ),
        (
            jwt(exchange={"url": TOKEN_URL, "grant": "bearer", "scope": "a"}),
            "auth_invalid",
        ),
        (query(name="a&b"), "auth_invalid"),
    ],
)
def test_unsound_sign_ins_are_refused_by_check_and_by_the_sender(
    declared: Path, document: dict[str, Any], code: str
) -> None:
    assert code in {problem.code for problem in connection_problems("crm", document)}
    assert f"connections.{code}" in codes(declared, document)
    with pytest.raises((ValueError, ProjectError)):
        load_connection_operation(declared, "crm", "create_task")


@pytest.mark.parametrize("path", ["/tasks/./{note}", "/./tasks", "/tasks/."])
def test_a_dot_segment_in_an_operation_is_refused(declared: Path, path: str) -> None:
    # A server drops it, so the path compared with the token's address would differ.
    document = connection(
        allow=[{"operation": "create_task", "method": "POST", "path": path}]
    )
    assert codes(declared, document) >= {"connections.path_invalid"}
    with pytest.raises(ValueError, match="connection_path_invalid"):
        load_connection_operation(declared, "crm", "create_task")
    document["allow"][0]["path"] = "/tasks/.well-known/v1.0/{note}"
    assert not connection_problems("crm", document)


def test_a_mistaken_fixed_value_is_not_quoted() -> None:
    pasted = "-----BEGIN PRIVATE KEY-----\nsynthetic"
    [problem] = connection_problems("crm", jwt(issuer=pasted))
    assert "synthetic" not in repr(problem)


def test_the_send_id_is_filled_in_every_text_of_a_claim(declared: Path) -> None:
    claims = {"jti": "{send_id}", "aud": ["crm", "send:{send_id}"], "level": 2}
    operation = load(declared, jwt(claims=claims, issuer="my app"))
    key = pem(ec.generate_private_key(ec.SECP256R1()))
    _, headers = request(operation, {KEY: key})
    part = headers["Authorization"].split(".")[1]
    said = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    assert said["jti"] == "send-1"
    assert said["aud"] == ["crm", "send:send-1"]
    assert (said["level"], said["iss"]) == (2, "my app")


def test_a_key_that_no_lane_could_hold_is_refused(declared: Path) -> None:
    key = pem(ec.generate_private_key(ec.SECP256R1()))
    operation = load(declared, jwt())
    assert request(operation, {KEY: key.ljust(8192, "\n")})
    with pytest.raises(ValueError, match="connection_secret_key"):
        request(operation, {KEY: key.ljust(8193, "\n")})
    assert MAX_CREDENTIAL_BYTES > 8192


def test_a_connection_signs_in_for_one_token_beside_a_signature(
    declared: Path,
) -> None:
    signing = "CONNECTION__CRM__SIGNING_KEY"
    document = client_credentials(header="X-Token")
    document["secret_names"] += [signing]
    document["auth"]["sign"] = {
        "scheme": "hmac_sha256",
        "secret": signing,
        "header": "X-Signature",
    }
    assert not connection_problems("crm", document)
    document["secret_names"] += [REFRESH]
    document["auth"] |= refresh_token()["auth"]
    assert "auth_invalid" in {p.code for p in connection_problems("crm", document)}


@pytest.mark.parametrize(
    ("answer", "code", "suggestion"),
    [
        (None, "auth_incomplete", "changes: false"),
        (True, "auth_invalid", "cannot be used from an action yet"),
    ],
)
def test_a_refresh_token_is_used_only_where_the_file_says_it_stays_the_same(
    declared: Path, answer: bool | None, code: str, suggestion: str
) -> None:
    document = refresh_token(changes=answer)
    if answer is None:
        del document["auth"]["refresh_token"]["changes"]
    [problem] = connection_problems("crm", document)
    assert problem.code == code
    assert "nothing stores the new one" in problem.rule
    assert suggestion in problem.suggestion
    assert f"connections.{code}" in codes(declared, document)
    # The sender refuses the file too, so no token is asked for.
    with pytest.raises((ValueError, ProjectError)):
        load_connection_operation(declared, "crm", "create_task")
    # And the build refuses it, whether or not an action uses it.
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(declared)
    assert [each.code for each in refused.value.refusals] == [f"connections.{code}"]


def test_a_refresh_token_that_stays_the_same_asks_for_one(declared: Path) -> None:
    operation = load(declared, refresh_token())
    sent = ask(operation, {ID: "an-id", REFRESH: "synthetic-refresh"})
    assert sent is not None
    assert "changes" not in dict(parse_qsl(sent.body.decode()))


def test_a_secret_address_and_a_token_address_cannot_share_a_host() -> None:
    document = client_credentials(url="https://crm.example.com/oauth/token")
    document["secret_names"] += ["CONNECTION__CRM__URL"]
    document["auth"]["url"] = "CONNECTION__CRM__URL"
    document["allow"] = [{"operation": "create_task", "method": "POST"}]
    found = {p.code for p in connection_problems("crm", document)}
    assert found == {"token_url_unsafe"}


@pytest.mark.parametrize(
    "auth,code,suggestion",
    [
        ({"client_credential": {}}, "auth_unknown", "client_credentials"),
        ({"script": True}, "auth_unknown", "refresh_token"),
        ({"client_credentials": {"url": TOKEN_URL}}, "auth_incomplete", "client_id"),
        ({"jwt": {"key": KEY}}, "auth_incomplete", "algorithm"),
        (
            {"jwt": {"key": KEY, "algorithm": "ES256", "exchange": {}}},
            "auth_incomplete",
            "exchange: {url",
        ),
        ({"query": {"name": "key"}}, "auth_incomplete", "secret"),
    ],
)
def test_check_names_an_unknown_or_unfinished_way_to_sign_in(
    declared: Path, auth: dict[str, Any], code: str, suggestion: str
) -> None:
    found = [
        problem
        for problem in problems(declared, connection(auth=auth))
        if problem.code.startswith("connections.")
    ]
    assert [problem.code for problem in found] == [f"connections.{code}"]
    assert suggestion in found[0].suggestion


def test_eight_secrets_and_no_more(declared: Path) -> None:
    def named(count: int) -> dict[str, Any]:
        names = [f"CONNECTION__CRM__KEY_{number}" for number in range(count)]
        headers = [{"name": f"X-{n}", "secret": name} for n, name in enumerate(names)]
        return connection(secret_names=names, auth={"headers": headers})

    assert load(declared, named(8)).secret_names[7] == "CONNECTION__CRM__KEY_7"
    with pytest.raises(ProjectError):
        load(declared, named(9))


@pytest.mark.parametrize(
    "changes",
    [
        {"url": "https://login.example.com/other"},
        {"scope": "tasks.write"},
        {"audience": "crm"},
        {"extra": {"tenant": "one"}},
        {"send": "basic"},
        {"header": "X-Token"},
        {"token": "id_token"},
    ],
)
def test_every_public_setting_of_a_sign_in_is_in_the_digest(
    declared: Path, changes: dict[str, Any]
) -> None:
    before = load(declared, client_credentials())
    changed = client_credentials(**changes)
    after = load(declared, changed)
    assert before.digest != after.digest
    # The api reads this digest from the catalog.
    assert bound_connection(changed)["allow"][0]["digest"] == after.digest


def test_a_connection_from_before_keeps_the_digest_its_queued_sends_hold(
    declared: Path,
) -> None:
    one = load(declared, connection())
    assert one.digest == (
        "67c66f100e244b89bc7af609017ad48d90513c84cd0f5fb7489dfa57810207a1"
    )
    document = connection(
        auth={
            "headers": [{"name": "X-Key", "secret": "CONNECTION__CRM__TOKEN"}],
        },
        headers={"X-Api-Version": "2"},
    )
    assert load(declared, document).digest == (
        "6cf104f0482a9756a58cb3ee03e26d972ca9ebe99888080841855a69f863580f"
    )


def test_an_answer_that_is_deeply_nested_or_no_object_is_no_token(
    declared: Path,
) -> None:
    operation = load(declared, client_credentials())
    for answer in (b"[" * 60000, b"\xff", b"[]", json.dumps({"token": "a"}).encode()):
        with pytest.raises(ValueError, match="connection_token_answer"):
            operation.read_token({ID: "id", SECRET: "secret"}, answer)
