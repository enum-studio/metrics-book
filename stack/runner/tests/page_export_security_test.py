import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from metrics_book_runner.jobs.report_previews import (
    PART_READ_HEADER,
    PART_REFUSALS,
    PDF_MAX_BYTES,
    BrowserRequests,
    checked_pdf,
    opens_rows,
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


def test_the_render_reaches_its_own_page_read_and_no_other(tmp_path: Path) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000",
        "test-render-token",
        tmp_path,
        ("sales",),
        "page",
        page="sales/overview",
    )
    assert policy.allowed("POST", "/api/v1/pages/sales/overview/read")
    # A GET there is the page answer of a page named ".../read", as before.
    for method, path in [
        ("PUT", "/api/v1/pages/sales/overview/read"),
        ("DELETE", "/api/v1/pages/sales/overview/read"),
        ("POST", "/api/v1/pages/finance/overview/read"),
        ("POST", "/api/v1/pages/sales/read"),
        ("POST", "/api/v1/pages/sales/overview/read/"),
        ("POST", "/api/v1/pages/sales/overview/read/plan"),
        ("POST", "/api/v1/pages/sales/overview/export"),
        ("POST", "/api/v1/pages/finance/../sales/overview/read"),
        ("POST", "/api/v1/pages/sales/overview"),
    ]:
        assert not policy.allowed(method, path), (method, path)
    # A render without a page, and a report render, reach no page read.
    unnamed = BrowserRequests("http://api:3000", "t", tmp_path, ("sales",), "page")
    report = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), page="sales/overview"
    )
    for other in (unnamed, report):
        assert not other.allowed("POST", "/api/v1/pages/sales/overview/read")


def read_route(
    body: object, plan: object, lines: list[object], calls: list[str]
) -> SimpleNamespace:
    import json

    sent: list[object] = []

    def fetch(**overrides: object) -> SimpleNamespace:
        asked = json.loads(str(overrides.get("post_data", json.dumps(body))))
        sent.append(asked)
        calls.append("plan" if asked.get("plan") else "read")
        answer = (
            json.dumps(plan).encode()
            if asked.get("plan")
            else b"".join(json.dumps(line).encode() + b"\n" for line in lines)
        )
        return SimpleNamespace(
            status=200,
            headers={},
            body=lambda: answer,
            json=lambda: json.loads(answer),
            dispose=lambda: None,
        )

    return SimpleNamespace(
        request=SimpleNamespace(
            url="http://api:3000/api/v1/pages/sales/overview/read",
            method="POST",
            headers={"authorization": "Bearer browser", "cookie": "a=b"},
            post_data=json.dumps(body),
        ),
        fetch=fetch,
        abort=lambda: calls.append("abort"),
        fulfill=lambda **_: calls.append("fulfill"),
        sent=sent,
    )


def test_a_page_read_planning_an_undeclared_dataset_never_runs(
    tmp_path: Path,
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), "page", page="sales/overview"
    )
    calls: list[str] = []
    plan = {"queries": [{"dataset": "sales"}, {"dataset": "finance"}]}
    policy.handle(read_route({}, plan, [], calls))
    assert calls == ["plan", "abort"]
    assert policy.last_failure == "preview_dataset_undeclared"


@pytest.mark.parametrize(
    "body",
    [{"plan": True}, {"filters": {}, "extra": 1}, [], "text", None],
    ids=["plan", "extra", "list", "text", "null"],
)
def test_a_page_read_body_beyond_filters_and_entity_is_refused(
    tmp_path: Path, body: object
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), "page", page="sales/overview"
    )
    calls: list[str] = []
    policy.handle(read_route(body, {"queries": []}, [], calls))
    assert calls == ["abort"]
    assert policy.last_failure == "preview_request_blocked"


def test_a_declared_page_read_runs_once_and_keeps_its_result_ids(
    tmp_path: Path,
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), "page", page="sales/overview"
    )
    calls: list[str] = []
    result = "12345678-1234-4234-8234-123456789abc"
    route = read_route(
        {"filters": {"period": "last_30_days"}},
        {"queries": [{"dataset": "sales"}]},
        [
            {"block": "0.0", "part": "value", "answer": {"result_id": result}},
            {"block": "0.1", "part": "value", "error": {"status": 403}},
            {"done": True, "queries": 1, "timings": []},
        ],
        calls,
    )
    policy.handle(route)
    assert calls == ["plan", "read", "fulfill"]
    # A refused part fails the render, as a block's own refused query does.
    assert policy.last_failure == "preview_query_failed"
    assert policy.result_ids == {result}
    assert route.sent == [
        {"filters": {"period": "last_30_days"}, "plan": True},
        {"filters": {"period": "last_30_days"}},
    ]


@pytest.mark.parametrize(
    ("errors", "code"),
    [
        ([{"status": 502, "code": "engine_unavailable"}], "preview_query_unavailable"),
        ([{"status": 429, "code": "rate_limited"}], "preview_query_rate_limited"),
        ([{"status": 400, "code": "engine_query_failed"}], "preview_query_failed"),
        (
            [
                {"status": 429, "code": "rate_limited"},
                {"status": 502, "code": "engine_unavailable"},
            ],
            "preview_query_rate_limited",
        ),
    ],
    ids=["unavailable", "rate-limited", "query-failed", "first-wins"],
)
def test_a_page_read_part_refusal_keeps_its_own_code(
    tmp_path: Path, errors: list[dict[str, object]], code: str
) -> None:
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), "page", page="sales/overview"
    )
    calls: list[str] = []
    result = "12345678-1234-4234-8234-123456789abc"
    route = read_route(
        {},
        {"queries": [{"dataset": "sales"}]},
        [
            {"block": "0.0", "part": "value", "answer": {"result_id": result}},
            *(
                {"block": f"0.{index + 1}", "part": "value", "error": error}
                for index, error in enumerate(errors)
            ),
            {"done": True, "queries": 1, "timings": []},
        ],
        calls,
    )
    policy.handle(route)
    assert calls == ["plan", "read", "fulfill"]
    assert policy.last_failure == code
    assert policy.result_ids == {result}


def query_failure(
    tmp_path: Path,
    status: int,
    error: str,
    *,
    opened: bool = True,
    marked: bool = True,
    kind: str = "page",
    field: str | None = None,
) -> str | None:
    """What the render fails with after one query answered this."""
    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api:3000", "t", tmp_path, ("sales",), kind, opens_rows=opened
    )
    body = json.dumps({"error": error, "message": "No.", "field": field}).encode()
    response = SimpleNamespace(
        status=status, headers={}, body=lambda: body, dispose=lambda: None
    )
    policy.fetch = lambda *_args, **_kwargs: response  # type: ignore[method-assign]
    request = SimpleNamespace(
        url="http://api:3000/api/v1/query",
        method="POST",
        post_data=json.dumps({"dataset": "sales"}),
        headers={PART_READ_HEADER: "1"} if marked else {},
    )
    policy.handle(
        SimpleNamespace(
            request=request, abort=lambda: None, fulfill=lambda **_kwargs: None
        )
    )
    return policy.last_failure


@pytest.mark.parametrize("code", sorted(PART_REFUSALS))
def test_a_refused_part_read_leaves_the_file_to_the_page(
    tmp_path: Path, code: str
) -> None:
    failed = "preview_query_failed"
    assert query_failure(tmp_path, 403, code) is None
    # The same refusal of any other query fails the file, such as one that a
    # custom block sent and may have caught.
    assert query_failure(tmp_path, 403, code, marked=False) == failed
    # Without an open row no query of the page has a refusal to draw.
    assert query_failure(tmp_path, 403, code, opened=False) == failed
    assert query_failure(tmp_path, 403, code, kind="report") == failed
    # The code alone is not enough.
    assert query_failure(tmp_path, 400, code) == failed


def test_a_row_rule_the_query_could_not_prove_is_left_to_the_page(
    tmp_path: Path,
) -> None:
    failed = "preview_query_failed"
    assert query_failure(tmp_path, 403, "forbidden", field="row_rules") is None
    for field in (None, "dataset"):
        assert query_failure(tmp_path, 403, "forbidden", field=field) == failed
    assert (
        query_failure(tmp_path, 403, "forbidden", field="row_rules", marked=False)
        == failed
    )


@pytest.mark.parametrize(
    ("status", "code", "failure"),
    [
        (400, "answer_too_large", "preview_query_failed"),
        (400, "engine_query_failed", "preview_query_failed"),
        (401, "unauthorized", "preview_query_failed"),
        (403, "forbidden", "preview_query_failed"),
        (409, "result_publication_failed", "preview_query_failed"),
        (429, "rate_limited", "preview_query_rate_limited"),
        (503, "unavailable", "preview_query_unavailable"),
    ],
)
def test_any_other_failed_query_fails_a_file_with_open_rows(
    tmp_path: Path, status: int, code: str, failure: str
) -> None:
    assert query_failure(tmp_path, status, code) == failure


def test_only_the_filters_of_the_job_say_that_rows_are_open() -> None:
    assert opens_rows({"table.0.1.open": ["DK"]})
    assert opens_rows({"table.0.1.openall": ["1"]})
    for filters in (None, {}, {"table.0.1.closed": ["DK"]}, {"x.table.0.1.open": "1"}):
        assert not opens_rows(filters)


def test_the_page_draws_the_same_refusals_the_renderer_lets_through() -> None:
    source = (
        Path(__file__).parents[3] / "apps/web/src/pages/blocks/table/data.ts"
    ).read_text()
    assert f'PART_READ_HEADER = "{PART_READ_HEADER}"' in source
    listed = source.split("const PART_REFUSALS: readonly string[] = [")[1]
    assert set(re.findall(r'"([^"]+)"', listed.split("]")[0])) == PART_REFUSALS
