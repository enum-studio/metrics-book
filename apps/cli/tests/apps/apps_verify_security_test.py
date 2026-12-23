"""mb apps verify against apps served on this machine: what it finds, and that its
calls are GET, to the app alone, with nothing of value in them."""

import base64
import gzip
import json
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.app_backends.verify import MANIFEST, MAX_BYTES
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project import FORMAT

STACK = "https://metrics.example.com"
APP = """label: Purchasing
owner: supply@example.com
contract: trial-1
origin: https://purchasing.example.com
permissions:
  see_orders: { label: See orders, roles: [viewer] }
  edit_orders: { label: Change orders, roles: [buyer], writes: true }
screens:
  orders: { label: Orders, path: /orders, permission: see_orders }
"""
GOOD = {
    "contract": "trial-1",
    "permissions": ["see_orders", "edit_orders"],
    "operations": [],
    "feeds": [],
    "protected": "/api/orders",
}
type Reply = tuple[int, dict[str, str], bytes]
type Request = tuple[str, str, dict[str, str]]


@pytest.fixture(autouse=True)
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text(f"format: {FORMAT}\n")
    (tmp_path / "apps").mkdir()
    (tmp_path / "apps/purchasing.yml").write_text(APP)
    monkeypatch.chdir(tmp_path)
    return tmp_path


PART = "/metrics-book/provides/on_order"
PROVIDES = f"""provides:
  on_order:
    path: {PART}
    by: products.product_sku
    permission: see_orders
    columns:
      units: {{ type: integer, label: On order }}
"""
CORS = {
    "Access-Control-Allow-Origin": STACK,
    "Access-Control-Allow-Methods": "POST",
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Vary": "Origin",
}


@contextmanager
def serving(
    answer: Callable[[str, str | None], Reply],
    part: Callable[[str, str | None], Reply] | None = None,
) -> Iterator[tuple[str, list[Request]]]:
    """An app at its own port of this machine, and every request it was sent."""
    heard: list[Request] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            sent = {name.lower(): value for name, value in self.headers.items()}
            heard.append((self.command, self.path, sent))
            self.rfile.read(int(sent.get("content-length", 0)))
            status, headers, body = (
                part(self.command, sent.get("authorization"))
                if part is not None and self.path == PART
                else answer(self.path, sent.get("authorization"))
            )
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        # http.server dispatches by these names.
        do_OPTIONS = do_GET  # noqa: N815
        do_POST = do_GET  # noqa: N815

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://purchasing.localhost:{server.server_port}", heard
    finally:
        server.shutdown()
        server.server_close()


def an_app(
    *,
    manifest: object = GOOD,
    policy: str | None = f"default-src 'self'; frame-ancestors {STACK}",
    api: Callable[[str | None], int] = lambda _: 401,
) -> Callable[[str, str | None], Reply]:
    def answer(path: str, authorization: str | None) -> Reply:
        if path == MANIFEST:
            return 200, {}, json.dumps(manifest).encode()
        if path == "/orders":
            headers = {} if policy is None else {"Content-Security-Policy": policy}
            return 200, headers, b"<!doctype html>"
        if path == "/api/orders":
            return api(authorization), {}, b"{}"
        return 404, {}, b""

    return answer


def verify(url: str, *arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(
        app, ["apps", "verify", "purchasing", "--url", url, *arguments, "--json"]
    )
    assert result.exit_code == exit_code, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def refused(document: dict[str, Any]) -> list[tuple[str, str]]:
    return [(each["code"], each["field"]) for each in document["refusals"]]


def claims(authorization: str) -> tuple[dict[str, Any], dict[str, Any], str]:
    header, body, signature = authorization.removeprefix("Bearer ").split(".")

    def read(part: str) -> dict[str, Any]:
        found: dict[str, Any] = json.loads(
            base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))
        )
        return found

    return read(header), read(body), signature


def test_an_app_that_checks_passes_and_is_asked_with_get_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A proxy or a login of the environment would see, or join, the calls.
    for name in ("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    with serving(an_app()) as (url, heard):
        done = verify(url, "--stack", STACK)

    assert done["refusals"] == []
    assert {method for method, _, _ in heard} == {"GET"}
    assert [path for _, path, _ in heard] == [MANIFEST, "/orders", *["/api/orders"] * 5]
    assert {sent["host"] for _, _, sent in heard} == {url.removeprefix("http://")}
    assert all("cookie" not in sent for _, _, sent in heard)
    assert all("authorization" not in sent for _, _, sent in heard[:3])


def test_the_tokens_it_sends_are_wrong_in_the_ways_it_says() -> None:
    with serving(an_app()) as (url, heard):
        verify(url, "--stack", STACK)

    other_key, unsigned, other_app, expired = [
        claims(sent["authorization"]) for _, _, sent in heard[3:]
    ]
    header, body, _ = other_key
    assert header["alg"] == "EdDSA"
    assert header["typ"] == "mb-app+jwt"
    assert (body["iss"], body["aud"]) == (STACK, url)
    assert body["permissions"] == ["see_orders", "edit_orders"]
    assert (unsigned[0]["alg"], unsigned[2]) == ("none", "")
    assert unsigned[1]["aud"] == url
    assert other_app[1]["aud"] != url
    assert expired[1]["exp"] < body["iat"] - 30


def reads_without_checking(authorization: str | None) -> int:
    return 401 if authorization is None else 200


def takes_unsigned(authorization: str | None) -> int:
    if authorization is None:
        return 401
    return 200 if claims(authorization)[0]["alg"] == "none" else 401


@pytest.mark.parametrize(
    ("api", "found"),
    [
        (lambda _: 200, 5),
        (reads_without_checking, 4),
        (takes_unsigned, 1),
        # An address that is not there proves nothing.
        (lambda _: 404, 5),
        (lambda _: 302, 5),
        (lambda _: 403, 5),
    ],
)
def test_an_app_that_takes_a_wrong_token_is_found(
    api: Callable[[str | None], int], found: int
) -> None:
    with serving(an_app(api=api)) as (url, _):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_TOKEN_ACCEPTED, "/api/orders")] * found


FEED = "/metrics-book/feeds/orders"
FEEDS = f"""feeds:
  orders:
    path: {FEED}
    key: order_id
    columns:
      order_id: {{ type: text, description: The order's number. }}
"""


@pytest.mark.parametrize(
    ("feed", "code", "found"),
    [
        (lambda _: 401, None, 0),
        # It gives the whole table to anybody, or to anybody who says something.
        (lambda _: 200, codes.APPS_TOKEN_ACCEPTED, 2),
        (lambda sent: 200 if sent else 401, codes.APPS_TOKEN_ACCEPTED, 1),
        (lambda _: 404, codes.APPS_TOKEN_ACCEPTED, 2),
        (lambda _: 500, codes.APPS_NOT_ANSWERING, 2),
    ],
)
def test_a_feed_that_answers_without_its_credential_is_found(
    project: Path, feed: Callable[[str | None], int], code: str | None, found: int
) -> None:
    (project / "apps/purchasing.yml").write_text(APP + FEEDS)
    good = an_app(manifest={**GOOD, "feeds": ["orders"]})

    def answer(path: str, authorization: str | None) -> Reply:
        if path == FEED:
            return feed(authorization), {}, b"{}"
        return good(path, authorization)

    with serving(answer) as (url, heard):
        done = verify(url, exit_code=1 if found else 0)

    assert refused(done) == [(code, FEED)] * found
    asked = [(method, sent) for method, path, sent in heard if path == FEED]
    assert [method for method, _ in asked] == ["GET", "GET"]
    assert ["authorization" in sent for _, sent in asked] == [False, True]


def test_an_app_that_fails_is_told_apart_from_one_that_lets_in() -> None:
    with serving(an_app(api=lambda token: 503 if token else 401)) as (url, _):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_NOT_ANSWERING, "/api/orders")] * 4
    assert "/api/auth/jwks" in done["refusals"][0]["suggestion"]


@pytest.mark.parametrize(
    "policy",
    [
        None,
        "default-src 'self'",
        "frame-ancestors",
        "frame-ancestors *",
        "frame-ancestors https:",
        "frame-ancestors https://*.example.com",
        f"frame-ancestors {STACK} *",
        f"frame-ancestors {STACK}/",
        "frame-ancestors 'self'",
        "frame-ancestors https://metrics.example.org",
        # The stack is there, and so is somebody else.
        f"frame-ancestors {STACK} https://other.example.com",
        f"frame-ancestors {STACK}, frame-ancestors {STACK} https://other.example.com",
        # A browser reads the first and ignores the second.
        f"frame-ancestors https://other.example.com; frame-ancestors {STACK}",
    ],
)
def test_a_page_others_may_frame_or_the_stack_may_not_is_found(
    policy: str | None,
) -> None:
    with serving(an_app(policy=policy)) as (url, _):
        done = verify(url, "--stack", STACK, exit_code=1)

    assert refused(done) == [(codes.APPS_FRAME_ANCESTORS, "/orders")]


def test_another_site_beside_the_stack_is_named() -> None:
    policy = f"frame-ancestors {STACK} https://other.example.com"
    with serving(an_app(policy=policy)) as (url, _):
        [refusal] = verify(url, "--stack", STACK, exit_code=1)["refusals"]

    assert "https://other.example.com" in refusal["value"]
    assert STACK in refusal["suggestion"]


def test_what_the_app_sends_is_printed_short_and_without_control_signs() -> None:
    # Colours, a new line, a sign that turns the text around, and a long one.
    odd = "\x1b[31mred\u202e\n\u0085" + "x" * 5000
    manifest = {
        **GOOD,
        "contract": odd,
        "permissions": [odd, *(f"extra_{number}" for number in range(50))],
        "operations": odd,
        "feeds": [odd],
        "protected": "/" + "a" * 5000,
    }
    policy = "frame-ancestors https://\xff\xfe.example.com" + " x" * 3000
    with serving(an_app(manifest=manifest, policy=policy)) as (url, _):
        arguments = ["apps", "verify", "purchasing", "--url", url]
        text = CliRunner().invoke(app, arguments).output
        document = verify(url, exit_code=1)

    assert "\\x1b[31mred\\u202e" in text
    for shown in (text, *(str(each) for each in document["refusals"])):
        assert not set(shown) & set("\x1b\u202e\u0085\xff\xfe")
    for each in document["refusals"]:
        assert "\n" not in str(each["value"])
        assert max(len(str(part)) for part in each.values()) < 1200


def test_a_slow_app_has_one_deadline_for_all_of_its_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("metrics_book.app_backends.verify.DEADLINE_SECONDS", 1)
    good = an_app()

    def slow(path: str, authorization: str | None) -> Reply:
        # Each answer alone is well inside the limit of one request.
        time.sleep(0.4)
        return good(path, authorization)

    with serving(slow) as (url, heard):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_NOT_ANSWERING, "origin")]
    assert len(heard) <= 3


def test_it_asks_for_no_compression_and_unpacks_none() -> None:
    packed = gzip.compress(json.dumps(GOOD).encode())

    def answer(path: str, _: str | None) -> Reply:
        return 200, {"Content-Encoding": "gzip"}, packed

    with serving(answer) as (url, heard):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_INVALID, MANIFEST)]
    assert [sent["accept-encoding"] for _, _, sent in heard] == ["identity"]


@pytest.mark.parametrize(
    ("change", "field"),
    [
        ({"contract": "1"}, "contract"),
        ({"permissions": ["see_orders"]}, "permissions"),
        (
            {"permissions": ["see_orders", "edit_orders", "approve"]},
            "permissions",
        ),
        ({"operations": ["approve_order"]}, "operations"),
        ({"feeds": ["orders"]}, "feeds"),
    ],
)
def test_a_manifest_that_differs_from_git_is_found(
    change: dict[str, object], field: str
) -> None:
    with serving(an_app(manifest={**GOOD, **change})) as (url, _):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_DIFFERS, field)]


@pytest.mark.parametrize(
    "protected",
    [
        None,
        "",
        "/",
        "api/orders",
        "//other.example.com/api",
        "https://other.example.com/api",
        "@other.example.com/api",
        "/../api",
        "/api\\orders",
        "/api/orders?all=1",
        "/api/%2e%2e/x",
        ["/api/orders"],
    ],
)
def test_the_manifest_cannot_send_the_calls_somewhere_else(protected: object) -> None:
    with serving(an_app(manifest={**GOOD, "protected": protected})) as (url, heard):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_INVALID, "protected")]
    assert [path for _, path, _ in heard] == [MANIFEST, "/orders"]


def test_a_redirect_is_never_followed() -> None:
    with serving(lambda *_: (200, {}, b"{}")) as (elsewhere, reached):

        def moved(path: str, _: str | None) -> Reply:
            return 302, {"Location": f"{elsewhere}{path}"}, b""

        with serving(moved) as (url, _):
            done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_INVALID, MANIFEST)]
    assert reached == []


@pytest.mark.parametrize(
    "body",
    [
        b"<html>",
        b"[]",
        b"\xff",
        b'{"a": "' + b"x" * (MAX_BYTES * 2) + b'"}',
        # Nested deeper than a reader follows, and a number longer than it takes.
        b'{"a": ' + b"[" * (MAX_BYTES - 100),
        b'{"a": ' + b"9" * 5000 + b"}",
    ],
)
def test_a_manifest_that_is_none_is_refused_and_a_long_one_is_cut(body: bytes) -> None:
    with serving(lambda *_: (200, {}, body)) as (url, _):
        done = verify(url, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_INVALID, MANIFEST)]


def test_an_app_that_is_not_there_is_said_to_be_not_answering() -> None:
    with serving(an_app()) as (url, _):
        pass

    assert refused(verify(url, exit_code=1)) == [(codes.APPS_NOT_ANSWERING, "origin")]


@pytest.mark.parametrize(
    "url",
    [
        "http://purchasing.example.com",
        "http://192.0.2.7",
        "https://me:word@purchasing.example.com",
        "https://purchasing.example.com/app",
        "https://purchasing.example.com/",
        "ftp://purchasing.example.com",
        "file:///etc/hosts",
        "purchasing.example.com",
    ],
)
def test_it_calls_https_or_this_machine_and_never_repeats_a_login(url: str) -> None:
    result = CliRunner().invoke(
        app, ["apps", "verify", "purchasing", "--url", url, "--json"]
    )

    assert result.exit_code == 2, result.output
    assert codes.APPS_ORIGIN_INVALID in result.output
    assert "me:word" not in result.output


def a_part(
    preflight: dict[str, str] = CORS, post: int = 401
) -> Callable[[str, str | None], Reply]:
    def answer(method: str, _: str | None) -> Reply:
        return (204, preflight, b"") if method == "OPTIONS" else (post, {}, b"{}")

    return answer


def test_a_part_is_asked_as_a_browser_would_and_with_no_credential(
    project: Path,
) -> None:
    (project / "apps/purchasing.yml").write_text(APP + PROVIDES)
    with serving(an_app(), a_part()) as (url, heard):
        done = verify(url, "--stack", STACK)

    assert done["refusals"] == []
    asked = [(method, sent) for method, path, sent in heard if path == PART]
    # The preflight, a POST with no token, then one with each wrong token.
    assert [method for method, _ in asked] == ["OPTIONS", *["POST"] * 5]
    for _, sent in asked:
        assert sent["origin"] == STACK
        assert "cookie" not in sent
    carried = ["authorization" in sent for _, sent in asked]
    assert carried == [False] * 2 + [True] * 4


@pytest.mark.parametrize(
    "preflight",
    [
        {},
        {**CORS, "Access-Control-Allow-Origin": "*"},
        {**CORS, "Access-Control-Allow-Origin": "https://elsewhere.example.com"},
        {**CORS, "Access-Control-Allow-Credentials": "true"},
        {**CORS, "Access-Control-Allow-Methods": "GET"},
        {**CORS, "Access-Control-Allow-Headers": "content-type"},
        {name: value for name, value in CORS.items() if name != "Vary"},
    ],
)
def test_a_preflight_that_lets_in_too_much_or_too_little_is_found(
    project: Path, preflight: dict[str, str]
) -> None:
    (project / "apps/purchasing.yml").write_text(APP + PROVIDES)
    with serving(an_app(), a_part(preflight)) as (url, _):
        done = verify(url, "--stack", STACK, exit_code=1)

    assert refused(done) == [(codes.APPS_MANIFEST_DIFFERS, PART)]


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (200, codes.APPS_TOKEN_ACCEPTED),
        (404, codes.APPS_TOKEN_ACCEPTED),
        (503, codes.APPS_NOT_ANSWERING),
    ],
)
def test_a_part_that_answers_a_post_with_no_token_is_found(
    project: Path, status: int, code: str
) -> None:
    (project / "apps/purchasing.yml").write_text(APP + PROVIDES)
    with serving(an_app(), a_part(post=status)) as (url, _):
        done = verify(url, "--stack", STACK, exit_code=1)

    assert refused(done) == [(code, PART)] * 5


def test_a_part_that_takes_any_bearer_token_is_found(project: Path) -> None:
    (project / "apps/purchasing.yml").write_text(APP + PROVIDES)

    def careless(method: str, token: str | None) -> Reply:
        if method == "OPTIONS":
            return (204, CORS, b"")
        return (200 if token else 401, {}, b"{}")

    with serving(an_app(), careless) as (url, _):
        done = verify(url, "--stack", STACK, exit_code=1)

    assert refused(done) == [(codes.APPS_TOKEN_ACCEPTED, PART)] * 4


VIEWS = """views:
  timeline:
    path: /views/timeline?sku={key}
    entity: products.product_sku
    permission: see_orders
  board:
    path: /views/board
    permission: see_orders
"""
KEYED, BOARD = "/views/timeline?sku=verify", "/views/board"


def with_views(
    keyed: int, board: int, headers: dict[str, str]
) -> Callable[[str, str | None], Reply]:
    rest = an_app()
    statuses = {KEYED: keyed, BOARD: board}

    def answer(path: str, authorization: str | None) -> Reply:
        if path in statuses:
            return statuses[path], headers, b"<!doctype html>"
        return rest(path, authorization)

    return answer


@pytest.mark.parametrize(
    ("keyed", "board", "header", "found"),
    [
        # An entity nobody has may be told as missing, with the header.
        (404, 200, True, []),
        (200, 404, True, [BOARD]),
        (500, 200, True, [KEYED]),
        (200, 200, False, [KEYED, BOARD]),
    ],
)
def test_each_view_names_the_stack_in_frame_ancestors(
    project: Path, keyed: int, board: int, header: bool, found: list[str]
) -> None:
    (project / "apps/purchasing.yml").write_text(APP + VIEWS)
    policy = {"Content-Security-Policy": f"frame-ancestors {STACK}"}
    with serving(with_views(keyed, board, policy if header else {})) as (url, _):
        done = verify(url, "--stack", STACK, exit_code=1 if found else 0)

    assert refused(done) == [(codes.APPS_FRAME_ANCESTORS, path) for path in found]
