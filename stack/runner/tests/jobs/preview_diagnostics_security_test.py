import hashlib
import json
from pathlib import Path

import pytest

from metrics_book_runner.jobs.report_previews import safe_url


def test_unknown_hostname_is_not_a_diagnostic_channel() -> None:
    value = "https://order-total-1234567-jane.exfil.test/path?row=customer"
    assert safe_url(value) == "sha256:" + hashlib.sha256(value.encode()).hexdigest()
    assert len(safe_url("https://" + "x" * 4_000_000 + ".invalid/")) <= 256


def test_only_api_and_pinned_origins_can_remain_in_diagnostics(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import safe_url

    origin = "http://api:3000"
    value = origin + "/private?row=123"
    assert (
        safe_url(value, origin)
        == origin + "/sha256:" + hashlib.sha256(b"/private?row=123").hexdigest()
    )
    lock = json.loads(
        (
            Path(__file__).resolve().parents[4]
            / "stack/runner/preview_assets.lock.json"
        ).read_text()
    )
    from urllib.parse import urlsplit

    parsed = urlsplit(lock[0]["url"])
    pinned = parsed.scheme + "://" + parsed.netloc
    (tmp_path / "lock.json").write_text(json.dumps(lock))
    assert safe_url(pinned + "/private", assets=tmp_path).startswith(
        pinned + "/sha256:"
    )


def test_browser_flags_are_pinned_exactly() -> None:
    import ast
    import inspect

    from metrics_book_runner.jobs.report_previews import render

    tree = ast.parse(inspect.getsource(render))
    flags = next(
        ast.literal_eval(keyword.value)
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "launch"
        for keyword in node.keywords
        if keyword.arg == "args"
    )
    assert flags == [
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--dns-prefetch-disable",
        "--disable-quic",
        "--font-render-hinting=none",
    ]


@pytest.mark.parametrize(
    "code",
    [
        "preview_timeout",
        "preview_token_refused",
        "preview_query_failed",
        "preview_query_unavailable",
    ],
)
def test_failures_have_distinct_stable_codes(code: str) -> None:
    from metrics_book_runner.jobs.report_previews import failure_code

    assert failure_code(ValueError(code)) == code
    assert failure_code(ValueError("hostile role data")) == "preview_render_failed"


@pytest.mark.parametrize(
    "status,code",
    [
        (400, "preview_query_failed"),
        (403, "preview_query_failed"),
        (429, "preview_query_rate_limited"),
        (500, "preview_query_failed"),
        (502, "preview_query_unavailable"),
        (503, "preview_query_unavailable"),
    ],
)
def test_a_busy_engine_is_not_reported_as_a_broken_query(
    status: int, code: str
) -> None:
    from metrics_book_runner.jobs.report_previews import query_failure_code

    assert query_failure_code(status) == code


@pytest.mark.parametrize(
    "status,error,code",
    [
        (400, "engine_query_failed", "preview_query_failed"),
        (502, "engine_query_failed", "preview_query_failed"),
        (400, "invalid_query", "preview_query_failed"),
        (502, "engine_unavailable", "preview_query_unavailable"),
        (500, "engine_unavailable", "preview_query_unavailable"),
        (503, "unavailable", "preview_query_unavailable"),
        (429, "rate_limited", "preview_query_rate_limited"),
        (502, None, "preview_query_unavailable"),
    ],
)
def test_the_api_code_tells_a_failed_query_from_a_busy_engine(
    status: int, error: str | None, code: str
) -> None:
    from metrics_book_runner.jobs.report_previews import query_failure_code

    assert query_failure_code(status, error) == code


@pytest.mark.parametrize(
    "body,error",
    [
        (b'{"error": "engine_query_failed", "message": "x"}', "engine_query_failed"),
        (b"<html>502 Bad Gateway</html>", None),
        (b"\xff\xfe", None),
        (b'["engine_query_failed"]', None),
        (b'{"error": 400}', None),
        (b"[" * 100_000 + b"]" * 100_000, None),
    ],
)
def test_only_a_json_error_string_is_read_as_the_api_code(
    body: bytes, error: str | None
) -> None:
    from metrics_book_runner.jobs.report_previews import api_error

    assert api_error(body) == error


def test_diagnostic_length_cap_also_covers_a_trusted_oversized_origin() -> None:
    origin = "https://" + "x" * 4_000_000 + ".invalid"
    value = origin + "/path"
    assert (
        safe_url(value, origin)
        == "sha256:" + hashlib.sha256(value.encode()).hexdigest()
    )
    assert len(safe_url(value, origin)) <= 256
