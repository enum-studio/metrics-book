"""The feed reader calls an app with its credential: over https, to a public address
dialled as checked, once, and what comes back is bounded and never shown."""

import gzip
import json
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
from feed_support import HOST, TOKEN, FeedApp, page, served

from metrics_book_runner import sync_sender
from metrics_book_runner.sync_sender import FeedReader

ORIGIN = f"https://{HOST}"


@pytest.fixture
def app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[FeedApp]:
    with served(tmp_path, monkeypatch) as running:
        yield running


def read(after: str | None = None, seconds: float = 10) -> sync_sender.FeedPage:
    return FeedReader(ORIGIN, "/feeds/orders", TOKEN).page(after, seconds)


def test_a_page_is_asked_for_with_the_credential_and_the_apps_own_after(
    app: FeedApp, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example.com:3128")
    assert read().reason == "ok"
    assert read("a&after=b c/\u00e9").reason == "ok"
    (first, headers), (second, _) = app.requests
    assert first == "/feeds/orders"
    assert second == "/feeds/orders?after=a%26after%3Db%20c%2F%C3%A9"
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert headers["Accept"] == "application/json"
    assert headers["Host"] == HOST
    assert app.dialled == ["8.8.8.8", "8.8.8.8"]


@pytest.mark.parametrize(
    "addresses",
    [
        ["10.0.0.1"],
        ["127.0.0.1"],
        ["169.254.169.254"],
        ["::1"],
        ["8.8.8.8", "10.0.0.1"],
        [],
    ],
)
def test_an_address_that_is_not_public_is_never_dialled(
    app: FeedApp, addresses: list[str]
) -> None:
    app.addresses = addresses
    assert read().reason == "address"
    assert app.dialled == [] and app.requests == []


def test_the_address_is_checked_again_for_every_page(app: FeedApp) -> None:
    reader = FeedReader(ORIGIN, "/feeds/orders", TOKEN)
    assert reader.page(None, 10).reason == "ok"
    app.addresses = ["192.168.1.10"]
    assert reader.page("1", 10).reason == "address"
    assert app.dialled == ["8.8.8.8"] and len(app.requests) == 1


def test_a_redirect_is_not_followed(app: FeedApp) -> None:
    app.answer = lambda path, after: (302, {"Location": f"{ORIGIN}/other"}, b"")
    found = read()
    assert (found.reason, found.status, found.body) == ("redirect", 302, b"")
    assert len(app.requests) == 1


@pytest.mark.parametrize("status", [201, 204, 401, 404, 500])
def test_any_answer_but_200_holds_no_body(app: FeedApp, status: int) -> None:
    app.answer = lambda path, after: (status, {}, b"" if status == 204 else b"private")
    found = read()
    assert (found.reason, found.status, found.body) == ("http", status, b"")


def test_a_page_is_bounded_once_decoded(app: FeedApp) -> None:
    whole = b" " * sync_sender.FEED_PAGE_BYTES
    zipped = {"Content-Encoding": "gzip"}
    app.answer = lambda path, after: (200, zipped, gzip.compress(whole))
    assert read().body == whole
    app.answer = lambda path, after: (200, zipped, gzip.compress(whole + b" "))
    found = read()
    assert (found.reason, found.body) == ("too_large", b"")


def test_an_app_that_hangs_is_left_at_the_deadline(app: FeedApp) -> None:
    app.answer = app.hang
    started = time.monotonic()
    assert read(seconds=0.5).reason == "timeout"
    assert time.monotonic() - started < 10


def test_what_came_back_is_not_in_a_printed_page(app: FeedApp) -> None:
    app.answer = lambda path, after: page([{"id": "private-value"}])
    found = read()
    assert json.loads(found.body)["rows"] == [{"id": "private-value"}]
    assert "private-value" not in repr(found)


@pytest.mark.parametrize(
    ("origin", "path", "credential"),
    [
        ("http://purchasing.example.com", "/feeds", TOKEN),
        ("https://purchasing.example.com:8443", "/feeds", TOKEN),
        ("https://user:pass@purchasing.example.com", "/feeds", TOKEN),
        ("https://10.0.0.1", "/feeds", TOKEN),
        ("https://purchasing.internal", "/feeds", TOKEN),
        ("http://purchasing.localhost:5174", "/feeds", TOKEN),
        (ORIGIN, "feeds", TOKEN),
        (ORIGIN, "//other.example.com/feeds", TOKEN),
        (ORIGIN, "/feeds?after=1", TOKEN),
        (ORIGIN, "/feeds\r\nHost: other", TOKEN),
        (ORIGIN, "/feeds", ""),
        (ORIGIN, "/feeds", "two\r\nlines"),
    ],
)
def test_a_reader_takes_no_other_address_or_header(
    origin: str, path: str, credential: str
) -> None:
    with pytest.raises(ValueError, match="feed reader configuration refused"):
        FeedReader(origin, path, credential)
