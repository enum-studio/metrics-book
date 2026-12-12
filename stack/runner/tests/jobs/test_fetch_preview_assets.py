"""The image's asset fetch retries a lost route, never an answer or bad bytes."""

import importlib.util
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest

ROOT = Path(__file__).resolve().parents[4]


def load():
    spec = importlib.util.spec_from_file_location(
        "fetch_preview_assets", ROOT / "stack/runner/fetch_preview_assets.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.time.sleep = lambda seconds: None
    return module


class Response:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self) -> bytes:
        return b"bytes"


def test_retries_a_lost_route_until_it_answers() -> None:
    fetch = load()
    calls: list[str] = []

    def urlopen(url, timeout):
        calls.append(url)
        if len(calls) < 3:
            raise URLError(OSError(101, "Network is unreachable"))
        return Response()

    fetch.urlopen = urlopen
    assert fetch.download("https://example.com/a.js") == b"bytes"
    assert len(calls) == 3


def test_gives_up_after_the_last_attempt() -> None:
    fetch = load()
    calls: list[str] = []

    def urlopen(url, timeout):
        calls.append(url)
        raise URLError("down")

    fetch.urlopen = urlopen
    with pytest.raises(OSError, match="Preview asset unreachable"):
        fetch.download("https://example.com/a.js")
    assert len(calls) == fetch.ATTEMPTS


def test_falls_back_to_a_jsdelivr_mirror_for_the_same_path() -> None:
    fetch = load()
    calls: list[str] = []
    url = "https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"

    def urlopen(source, timeout):
        calls.append(source)
        if source == url:
            raise URLError(OSError(101, "Network is unreachable"))
        return Response()

    fetch.urlopen = urlopen
    assert fetch.download(url) == b"bytes"
    assert calls == [
        url,
        "https://fastly.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js",
    ]


def test_never_retries_the_servers_answer() -> None:
    fetch = load()
    calls: list[str] = []

    def urlopen(url, timeout):
        calls.append(url)
        raise HTTPError(url, 404, "Not Found", {}, None)

    fetch.urlopen = urlopen
    with pytest.raises(HTTPError):
        fetch.download("https://example.com/a.js")
    assert len(calls) == 1
