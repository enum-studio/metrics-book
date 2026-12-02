from pathlib import Path
from types import SimpleNamespace

import pytest

from metrics_book_runner.jobs.report_previews import (
    PDF_MAX_BYTES,
    BrowserRequests,
    checked_pdf,
)


def test_pdf_reuses_the_page_preview_request_policy(tmp_path: Path) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "test-render-token", tmp_path, ("sales",), "page"
    )
    assert policy.allowed("GET", "/page-preview")
    assert policy.allowed("GET", "/api/v1/pages/sales/overview")
    assert policy.allowed("POST", "/api/v1/query")
    assert policy.allowed("GET", "/report-preview-frame")
    assert policy.allowed(
        "GET", "/api/v1/records/note/00000000-0000-4000-8000-000000000000/history"
    )
    for method, path in [
        ("GET", "/pages/sales/overview"),
        ("POST", "/api/v1/actions/send/run"),
        ("POST", "/api/v1/records/note"),
        ("GET", "/api/auth/get-session"),
    ]:
        assert not policy.allowed(method, path)


def test_off_origin_request_is_aborted_and_fails_the_render(tmp_path: Path) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "test-render-token", tmp_path, (), "page"
    )
    aborted: list[bool] = []
    request = SimpleNamespace(url="https://outside.example/collect", method="GET")
    policy.handle(SimpleNamespace(request=request, abort=lambda: aborted.append(True)))
    assert aborted == [True]
    assert policy.blocked == ["https://outside.example/collect"]


@pytest.mark.parametrize(
    "data",
    [
        b"<html>not a PDF</html>",
        b"%PDF-1.7\ntruncated",
        b"%PDF-" + b" " * PDF_MAX_BYTES + b"%%EOF",
    ],
    ids=["html", "truncated", "oversized"],
)
def test_pdf_output_is_bounded_and_checked(data: bytes) -> None:
    with pytest.raises(ValueError):
        checked_pdf(data)


def test_pdf_header_and_end_marker_are_accepted() -> None:
    checked_pdf(b"%PDF-1.7\n%%EOF\n")


def test_a_crashed_page_fails_before_the_settlement_deadline(tmp_path: Path) -> None:
    import hashlib
    import json
    import time

    from metrics_book_runner.jobs.bench import deadline_guard
    from metrics_book_runner.jobs.report_previews import render

    html = (
        b"<!doctype html><script>setTimeout(() => {"
        b"throw new Error('private data'); }, 50);</script>"
    )
    (tmp_path / "page.html").write_bytes(html)
    (tmp_path / "lock.json").write_text(
        json.dumps(
            [
                {
                    "url": "http://api:3000/page-preview?path=overview&theme=light",
                    "file": "page.html",
                    "sha256": hashlib.sha256(html).hexdigest(),
                    "content_type": "text/html",
                }
            ]
        )
    )
    started = time.monotonic()
    # pytest-timeout is not installed: its unknown marker had no effect.
    # Use the real SIGALRM guard so this new test enforces its 15-second cap.
    with (
        deadline_guard(started + 15),
        pytest.raises(ValueError, match=r"^preview_script_failed$"),
    ):
        render(
            "http://api:3000",
            "test-render-token",
            "overview",
            "light",
            tmp_path,
            kind="page",
        )
    assert time.monotonic() - started < 10


@pytest.mark.parametrize(
    "query",
    ["", "rules=unlisted", "rules=declared,unlisted", "rules=declared&rules=unlisted"],
)
def test_scheduled_page_cannot_read_alerts_outside_declared_rules(
    tmp_path: Path, query: str
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000",
        "preview-account-token",
        tmp_path,
        ("sales",),
        "page",
        ("declared",),
    )
    aborted: list[bool] = []
    request = SimpleNamespace(
        url=f"http://api:3000/api/v1/alerts?{query}", method="GET"
    )
    policy.handle(SimpleNamespace(request=request, abort=lambda: aborted.append(True)))
    assert aborted == [True]
    assert policy.last_failure == "preview_dataset_undeclared"
