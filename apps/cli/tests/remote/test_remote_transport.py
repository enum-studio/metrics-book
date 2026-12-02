import secrets

import pytest

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.contracts import HttpMethod
from metrics_book.remote.transport import Transport, normalize_origin


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("HTTPS://Example.COM:443/", "https://example.com"),
        ("http://LOCALHOST:80/", "http://localhost"),
        ("http://127.0.0.1:8123", "http://127.0.0.1:8123"),
        ("http://[::1]/", "http://[::1]"),
        ("https://10.0.0.1", "https://10.0.0.1"),
        ("https://internal.example:8443/", "https://internal.example:8443"),
    ],
)
def test_selected_origins(value: str, expected: str) -> None:
    assert normalize_origin(value) == expected


@pytest.mark.parametrize(
    "value",
    [
        "",
        "//example.com",
        "http://example.com",
        "http://127.1",
        "http://localhost.example",
        "http://localhost.",
        "http://[::ffff:127.0.0.1]",
        "https://user:password@example.com",
        "https://example.com/path",
        "https://example.com//",
        "https://example.com?",
        "https://example.com#",
        "https://example.com?token=x",
        "https://example.com#x",
        " https://example.com",
        "https://example.com\n",
        "https://exam\tple.com",
        "https://example.com:bad",
        "https://example.com:65536",
        "https://example.com:",
        "https://example.com:0",
        "https://example.com\\foreign",
        "https://%65xample.com",
    ],
)
def test_origin_refusal_never_echoes_input(value: str) -> None:
    with pytest.raises(RefusalError) as raised:
        normalize_origin(value)
    error = raised.value
    assert error.exit_code == 2
    assert error.refusals[0].code == codes.REMOTE_URL
    assert error.refusals[0].field == "--url"
    assert error.refusals[0].value is None
    assert error.refusals[0].suggestion
    if value:
        assert value not in str(error) + repr(error.refusals)


@pytest.mark.parametrize(
    "path",
    [
        "https://foreign.example/api/v1/query",
        "//foreign.example/api/v1/query",
        "/api/v1",
        "/api/v10/query",
        "/api/auth/jwks",
        "/api/v1/query?x=y",
        "/api/v1/query#x",
        "/api/v1/../auth/sign-in",
        "/api/v1/%2e%2e/auth",
        "/api/v1/query\r\nx: y",
        "/api/v1/\\foreign",
        "/api/v1/query ",
    ],
)
def test_foreign_or_ambiguous_paths_refuse_before_io(path: str) -> None:
    with pytest.raises(RefusalError) as raised:
        Transport("http://localhost:1").request("GET", path)
    assert raised.value.exit_code == 2
    assert raised.value.refusals[0].field == "path"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/v1/admin/audit"),
        ("GET", "/api/v1/not-in-contract"),
        ("POST", "/api/v1/search"),
        ("GET", "/api/v1/%2e%2e%2fauth/sign-in"),
    ],
)
def test_unknown_or_wrong_operation_refuses_before_io(
    method: HttpMethod, path: str
) -> None:
    with pytest.raises(RefusalError) as raised:
        Transport("http://localhost:1").request(method, path)
    assert raised.value.exit_code == 2
    assert raised.value.refusals[0].field == "path"


@pytest.mark.parametrize("kind", ["json", "url", "form", "query_credential"])
def test_local_input_refuses_before_io(kind: str) -> None:
    transport = Transport("http://localhost:1")
    token = secrets.token_urlsafe(32)
    with pytest.raises(RefusalError) as raised:
        if kind == "json":
            transport.request("POST", "/api/v1/query", json_body={"aql": "x" * 1048576})
        elif kind == "url":
            transport.request("GET", "/api/v1/search", parameters={"q": "x" * 2048})
        elif kind == "form":
            transport.request("POST", "/api/v1/query", form={"client_assertion": token})
        else:
            transport.request(
                "GET", "/api/v1/search", parameters={"q": token}, bearer=token
            )
    assert raised.value.exit_code == 2
    assert raised.value.refusals[0].suggestion
    assert token not in repr(transport) + repr(raised.value)
