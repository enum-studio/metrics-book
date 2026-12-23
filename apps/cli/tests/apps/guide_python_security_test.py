"""The Python check in the guide, as a reader copies it, against the vectors that
@metrics-book/app runs its own check on."""

import json
import re
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import jwt
import pytest

REPOSITORY = Path(__file__).resolve().parents[4]
GUIDE = REPOSITORY / "apps/docs/src/content/docs/guides/apps-with-a-backend.md"
FILE = json.loads((REPOSITORY / "packages/app/vectors.json").read_text())
ACCEPTED = [vector for vector in FILE["vectors"] if vector["valid"]]
REFUSED = [vector for vector in FILE["vectors"] if not vector["valid"]]


class ServedKeys(jwt.PyJWKClient):
    """The client as the guide makes it, given the file's keys for its fetch."""

    def fetch_data(self) -> Any:
        return FILE["keys"]


@contextmanager
def key_address(body: bytes, status: int = 200) -> Iterator[jwt.PyJWKClient]:
    """The guide's own client, at an address that answers this."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(status)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield jwt.PyJWKClient(
            f"http://127.0.0.1:{server.server_port}/jwks", lifespan=600, timeout=5
        )
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture(scope="module")
def guide() -> dict[str, Any]:
    [code] = re.findall(r"^```python\n(.+?)^```", GUIDE.read_text(), re.M | re.S)
    found: dict[str, Any] = {}
    exec(compile(code, str(GUIDE), "exec"), found)
    assert (found["STACK"], found["APP"]) == (FILE["stack"], FILE["origin"])
    return found


def ask(guide: dict[str, Any], vector: dict[str, Any]) -> Any:
    keys = ServedKeys("https://metrics.example.com/api/auth/jwks")
    return guide["person"](f"Bearer {'.'.join(vector['parts'])}", keys)


@pytest.mark.parametrize("vector", ACCEPTED, ids=lambda each: each["name"])
def test_it_accepts(guide: dict[str, Any], vector: dict[str, Any]) -> None:
    claims = ask(guide, vector)

    person = vector["person"]
    assert claims["sub"] == person["id"]
    assert claims["permissions"] == person["permissions"]
    assert claims["attributes"] == person["attributes"]


@pytest.mark.parametrize("vector", REFUSED, ids=lambda each: each["name"])
def test_it_refuses(guide: dict[str, Any], vector: dict[str, Any]) -> None:
    with pytest.raises(guide["Refused"]) as refused:
        ask(guide, vector)

    assert refused.value.status == 401
    assert refused.value.body["error"] == "invalid_token"


@pytest.mark.parametrize(
    ("body", "status"),
    [
        (b"{}", 500),
        (b"<html>", 200),
        (b"\xff\xfe\xff", 200),
        (b"[]", 200),
        (b"{}", 200),
        (b'{"keys": []}', 200),
        (b'{"keys": 7}', 200),
    ],
)
def test_it_lets_nobody_in_while_the_keys_cannot_be_read(
    guide: dict[str, Any], body: bytes, status: int
) -> None:
    token = ".".join(ACCEPTED[0]["parts"])
    with key_address(body, status) as keys, pytest.raises(guide["Refused"]) as refused:
        guide["person"](f"Bearer {token}", keys)

    assert refused.value.status == 503
    assert refused.value.body["error"] == "keys_unavailable"


def test_it_accepts_with_the_keys_it_reads(guide: dict[str, Any]) -> None:
    token = ".".join(ACCEPTED[0]["parts"])
    with key_address(json.dumps(FILE["keys"]).encode()) as keys:
        assert guide["person"](f"Bearer {token}", keys)["sub"] == "person-1"


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", "Basic a.b.c", "x"])
def test_it_refuses_a_request_without_a_token(
    guide: dict[str, Any], header: str | None
) -> None:
    with pytest.raises(guide["Refused"]) as refused:
        guide["person"](header)

    assert refused.value.status == 401


def test_it_refuses_a_permission_the_person_lacks(guide: dict[str, Any]) -> None:
    claims = {"permissions": ["see_orders"]}
    guide["need"](claims, "see_orders")

    with pytest.raises(guide["Refused"]) as refused:
        guide["need"](claims, "edit_orders")

    assert refused.value.status == 403
    assert refused.value.body["permission"] == "edit_orders"
