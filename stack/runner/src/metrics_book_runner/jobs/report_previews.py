"""Render role-scoped previews without giving the browser a worker credential."""

import hashlib
import io
import json
import math
import os
import re
import selectors
import struct
import subprocess
import sys
import time
from collections.abc import Callable, Generator, Iterable
from contextlib import ExitStack, closing, contextmanager, nullcontext, suppress
from datetime import UTC, datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import parse_qs, quote, unquote, urlencode, urljoin, urlsplit

import httpx
from PIL import Image
from playwright.sync_api import Browser, Page, Request, Route, sync_playwright
from playwright.sync_api import Error as BrowserError
from playwright.sync_api import TimeoutError as BrowserTimeout

from metrics_book.brand.look import modes_of
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import parse_yaml
from metrics_book.remote.key_material import (
    SigningKey,
    client_assertion,
    parse_private_jwk,
)
from metrics_book.report_catalog import report_catalog
from metrics_book_runner.context import JobContext
from metrics_book_runner.descendants import (
    descendant_ids,
    refuse_after_failure,
    stop_descendants,
)
from metrics_book_runner.identity import render_command
from metrics_book_runner.page_powerpoint_capture import PAGE_NOT_READ
from metrics_book_runner.protection import enable_subreaper
from metrics_book_runner.records import Finished
from metrics_book_runner.report import Outcome, report

ACCOUNT = "report_preview"
TIMEOUT_SECONDS = 180
TOTAL_TIMEOUT_SECONDS = 360
TOKEN_REUSE_SECONDS = 540
PNG_MAX_BYTES = 5 * 1024 * 1024
OUTPUT_MAX_BYTES = PNG_MAX_BYTES + 1024
PDF_MAX_BYTES = 20 * 1024 * 1024
PPTX_MAX_BYTES = 50 * 1024 * 1024
# A block's picture is drawn at the width of the block on its reader's screen,
# 160 to 2,000 pixels as the api checks, laid out for the reader's window, with
# a margin on every side (print.css, [data-picture-frame]), at twice that scale,
# so it is at most 4,096 pixels wide; a long table may run tall, never past
# Chromium's texture. The bounds are set once in packages/charts/src/block-view.ts;
# these are a second check of them, kept on purpose.
BLOCK_WIDTHS = range(160, 2001)
WINDOW_WIDTHS = range(320, 4001)
PICTURE_MARGIN = 24
BLOCK_PNG_MAX_BYTES = 20 * 1024 * 1024
BLOCK_PNG_MAX_SIZE = (2 * (BLOCK_WIDTHS.stop - 1 + 2 * PICTURE_MARGIN), 16384)
# A block's place on its page, `<section>.<block>`, as page_export keeps it.
BLOCK = re.compile(r"(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})")
CONSOLE_MAX_MESSAGES = 20
CONSOLE_MAX_LENGTH = 16384
CONSOLE_TOO_LONG = "a console error longer than 16384 characters, not kept"


def console_line(text: str) -> str:
    """A console error as the child sends it: whole, or a fixed note when too
    long. Never cut: the worker redacts a whole line first and cuts after, so
    no part of a secret can straddle a cut (jobs/kit_preview, redacted)."""
    return text if len(text) <= CONSOLE_MAX_LENGTH else CONSOLE_TOO_LONG


class MainFrameConsole:
    """Which console calls a page's own main frame made, as the browser says.

    A CDP session on the page reports the execution context of every console
    call it sees, and this class keeps the main frame's default contexts, so
    the proof is the browser's and the worker's: nothing the page controls
    (the text, a URL, a //# sourceURL name, a primitive argument) takes part.
    A call is matched to Playwright's message by the browser's own timestamp.
    A line not seen from the main frame alone (a network error, a worker's, an
    out-of-process frame's, two calls at one instant) is not the main frame's.
    """

    def __init__(self, page: Page) -> None:
        self.contexts: set[int] = set()
        self.main: set[float] = set()
        self.other: set[float] = set()
        self.session = page.context.new_cdp_session(page)
        tree = self.session.send("Page.getFrameTree")
        self.frame = tree["frameTree"]["frame"]["id"]
        self.session.on("Runtime.executionContextCreated", self.created)
        self.session.on("Runtime.executionContextDestroyed", self.destroyed)
        self.session.on("Runtime.executionContextsCleared", self.cleared)
        self.session.on("Runtime.consoleAPICalled", self.called)
        self.session.send("Runtime.enable")

    def created(self, event: dict[str, Any]) -> None:
        context = event.get("context") or {}
        aux = context.get("auxData") or {}
        if (
            aux.get("frameId") == self.frame
            and aux.get("isDefault") is True
            and isinstance(context.get("id"), int)
        ):
            self.contexts.add(context["id"])

    def destroyed(self, event: dict[str, Any]) -> None:
        self.contexts.discard(event.get("executionContextId"))

    def cleared(self, _event: object = None) -> None:
        self.contexts.clear()

    def called(self, event: dict[str, Any]) -> None:
        stamp = event.get("timestamp")
        if isinstance(stamp, int | float) and not isinstance(stamp, bool):
            main = event.get("executionContextId") in self.contexts
            (self.main if main else self.other).add(float(stamp))

    def settled(self) -> None:
        """Wait for the session's events so far: a reply comes after them."""
        with suppress(Exception):
            self.session.send("Runtime.evaluate", {"expression": "0"})

    def is_main(self, stamp: object) -> bool:
        if not isinstance(stamp, int | float) or isinstance(stamp, bool):
            return False
        return float(stamp) in self.main and float(stamp) not in self.other


def checked_pdf(data: bytes) -> None:
    if len(data) > PDF_MAX_BYTES:
        raise ValueError("preview_output_too_large")
    if not data.startswith(b"%PDF-") or not data.rstrip().endswith(b"%%EOF"):
        raise ValueError("preview_render_failed")


def decoded_png(data: bytes, size: tuple[int, int] = (1280, 800)) -> None:
    buffer = io.BytesIO(data)
    with Image.open(buffer) as image:
        if image.format != "PNG" or image.size != size:
            raise ValueError("preview_png_dimensions")
        image.verify()
        # Pillow stops before IEND's CRC; nothing may follow that final chunk.
        if buffer.read() != b"\xaeB`\x82":
            raise ValueError("preview_png_trailing_bytes")
    with Image.open(io.BytesIO(data)) as image:
        image.load()


def decoded_block_png(data: bytes) -> None:
    """A block's picture: a whole PNG of the element's own size, within bounds."""
    if len(data) > BLOCK_PNG_MAX_BYTES:
        raise ValueError("preview_output_too_large")
    buffer = io.BytesIO(data)
    with Image.open(buffer) as image:
        width, height = image.size
        if (
            image.format != "PNG"
            or not 0 < width <= BLOCK_PNG_MAX_SIZE[0]
            or not 0 < height <= BLOCK_PNG_MAX_SIZE[1]
        ):
            raise ValueError("preview_png_dimensions")
        image.verify()
        # Pillow stops before IEND's CRC; nothing may follow that final chunk.
        if buffer.read() != b"\xaeB`\x82":
            raise ValueError("preview_png_trailing_bytes")
    with Image.open(io.BytesIO(data)) as image:
        image.load()


def checked_powerpoint_index(data: bytes) -> None:
    end = data.rfind(b"PK\x05\x06", max(0, len(data) - 65557))
    if end < 0 or end + 22 > len(data):
        raise ValueError("preview_render_failed")
    disk, directory_disk, disk_count, count, size, offset, comment = struct.unpack_from(
        "<4H2IH", data, end + 4
    )
    if disk or directory_disk or disk_count != count or end + 22 + comment != len(data):
        raise ValueError("preview_render_failed")
    if count > 4096 or size > 1024 * 1024:
        raise ValueError("preview_output_too_large")
    if offset + size != end:
        raise ValueError("preview_render_failed")
    position = offset
    actual = 0
    required = {b"[Content_Types].xml", b"ppt/presentation.xml"}
    while position < end:
        if position + 46 > end or data[position : position + 4] != b"PK\x01\x02":
            raise ValueError("preview_render_failed")
        name, extra, note = struct.unpack_from("<3H", data, position + 28)
        if extra:
            raise ValueError("preview_render_failed")
        required.discard(data[position + 46 : position + 46 + name])
        position += 46 + name + extra + note
        actual += 1
        if actual > 4096:
            raise ValueError("preview_output_too_large")
    if position != end or actual != count or required:
        raise ValueError("preview_render_failed")


def checked_output(
    data: bytes,
    output_format: str,
    size: tuple[int, int] = (1280, 800),
    *,
    block: str | None = None,
) -> None:
    """A rendered file of its format. A block's picture has the element's size."""
    if output_format == "png" and block is not None:
        decoded_block_png(data)
    elif output_format == "png":
        decoded_png(data, size)
    elif output_format == "pdf":
        checked_pdf(data)
    elif output_format == "pptx":
        if len(data) > PPTX_MAX_BYTES:
            raise ValueError("preview_output_too_large")
        checked_powerpoint_index(data)
    else:
        raise ValueError("preview_render_failed")


DIAGNOSTIC_MAX_LENGTH = 256
FAILURE_CODES = frozenset(
    {
        "preview_timeout",
        "preview_token_refused",
        "preview_host_refused",
        "preview_query_failed",
        "preview_dataset_undeclared",
        "preview_catalog_scope_missing",
        "preview_query_rate_limited",
        "preview_query_unavailable",
        "preview_did_not_settle",
        "preview_script_unfinished",
        "preview_block_not_drawn",
        PAGE_NOT_READ,
        "preview_script_failed",
        "preview_render_failed",
        "preview_output_too_large",
        "preview_asset_checksum",
        "preview_api_sha_mismatch",
        "preview_api_unavailable",
        "preview_assets_uri",
        "preview_key_missing",
        "preview_account_missing",
        "preview_run_not_publishable",
        "preview_audience_missing",
        "preview_budget_exhausted",
        "preview_worker_identity",
        "preview_png_dimensions",
        "preview_png_trailing_bytes",
        "preview_request_blocked",
    }
)

# What failed a page's request, for the step detail. The render child is
# untrusted, so a cause is only ever built from these fixed sets: a route
# template (never a path, which can hold data), a stage, a status and an API
# error code. A value outside them drops the cause, on both sides of the pipe.
CAUSE_ROUTES = (
    ("POST", r"/api/v1/query", "POST /api/v1/query"),
    ("POST", r"/api/v1/pages/.+/read", "POST /api/v1/pages/{path}/read"),
    ("GET", r"/api/v1/alerts", "GET /api/v1/alerts"),
    ("GET", r"/api/v1/metrics/.+", "GET /api/v1/metrics/{metric}"),
    ("GET", r"/api/v1/query-results/.+", "GET /api/v1/query-results/{id}"),
)
CAUSE_STAGES = frozenset(
    {"body", "plan", "plan_datasets", "answer", "part", "undeclared"}
)
CAUSE_STATUSES = frozenset(
    {400, 401, 403, 404, 405, 409, 410, 413, 422, 429, 500, 502, 503, 504}
)
CAUSE_ERRORS = frozenset(
    {
        "dataset_not_found",
        "demo_busy",
        "engine_out_of_memory",
        "engine_query_failed",
        "engine_unavailable",
        "forbidden",
        "insufficient_scope",
        "invalid_query",
        "invalid_request",
        "metric_not_found",
        "not_found",
        "page_not_found",
        "rate_limited",
        "unauthorized",
    }
)


def route_template(method: str, path: str) -> str | None:
    """The fixed template of a request's route, or None outside the allowlist."""
    for allowed, pattern, template in CAUSE_ROUTES:
        if method == allowed and re.fullmatch(pattern, path):
            return template
    return None


def checked_cause(value: object) -> str | None:
    """The cause as the step detail keeps it, or None unless every part is allowed."""
    if not isinstance(value, dict) or not set(value) <= {
        "route",
        "stage",
        "status",
        "error",
    }:
        return None
    route, stage = value.get("route"), value.get("stage")
    status, error = value.get("status"), value.get("error")
    if (
        not isinstance(route, str)
        or route not in {template for _, _, template in CAUSE_ROUTES}
        or not isinstance(stage, str)
        or stage not in CAUSE_STAGES
        or not (status is None or (type(status) is int and status in CAUSE_STATUSES))
        or not (error is None or (isinstance(error, str) and error in CAUSE_ERRORS))
    ):
        return None
    return " ".join(
        str(part) for part in (route, stage, status, error) if part is not None
    )


class PreviewFailureError(ValueError):
    """A failure code with the allowlisted cause of the request that set it."""

    def __init__(self, code: str, cause: dict[str, object] | None) -> None:
        super().__init__(code)
        self.cause = cause


# A page marks every loading state with this one attribute: the shared Loading
# component, and a chart or custom frame until it has drawn
# (apps/web/src/pages/settled.ts). A block is named by its place in the page's
# file and its kind, such as "2.0 map", or "page" outside every block.
LOADING_SELECTOR = "[data-loading]"
# The kinds a page block can have: the web's registry
# (apps/web/src/pages/blocks/registry.ts), which a test keeps this set equal to.
# A custom block's own name, or a name of any other kind, is named
# "unnamed_block": reported, never dropped.
BLOCK_KINDS = frozenset(
    {
        "alerts",
        "app",
        "areas",
        "bridge",
        "custom",
        "drivers",
        "equation",
        "glossary",
        "kpi_tiles",
        "map",
        "metric_card",
        "metric_list",
        "metrics",
        "naming",
        "notice",
        "pivot",
        "profit_and_loss",
        "prose",
        "records",
        "statement",
        "table",
        "trend",
        "waterfall",
    }
)
# An A4 sheet's width in CSS pixels, the width a PDF lays a page out at.
PAPER_WIDTH = 794
BLOCK_PLACE = re.compile(r"[0-9]{1,3}\.[0-9]{1,3}")
BLOCK_NAME = re.compile(
    r"(?:[0-9]{1,3}\.[0-9]{1,3} )?(?:unnamed_block|"
    + "|".join(sorted(BLOCK_KINDS))
    + r")|page"
)
BLOCKS_MAX = 8
# The page script counts every rendered loading state and sends at most this
# many distinct names, so a page of many loading states stays small.
BLOCKS_SENT_MAX = 64
LOADING_SCRIPT = """([selector, most]) => {
    const names = new Set();
    let count = 0;
    for (const node of document.querySelectorAll(selector)) {
        // A loading state that is not rendered would not print.
        if (!(node.checkVisibility?.() ?? true)) continue;
        count += 1;
        if (names.size >= most) continue;
        const block = node.closest("[data-block]");
        if (!block) {
            names.add("page");
            continue;
        }
        const id = block.getAttribute("data-block-id");
        const kind = block.getAttribute("data-block") ?? "";
        names.add(id ? `${id} ${kind}` : kind);
    }
    return { count, names: [...names] };
}"""
BLOCK_NOT_DRAWN_RULE = (
    "A page is printed only once every block has drawn; a block still showing "
    "its loading state fails the export instead of printing it."
)
BLOCK_NOT_DRAWN_SUGGESTION = (
    "Open the page and check that each block in value draws; a block whose "
    "read, chart or custom script never finishes keeps loading."
)


def block_name(value: object) -> str:
    """A loading block's name as the step detail keeps it: a place of up to
    three digits each and a kind from the registry, or else "unnamed_block"."""
    if not isinstance(value, str):
        return "unnamed_block"
    if BLOCK_NAME.fullmatch(value):
        return value
    place, _, kind = value.partition(" ")
    if kind and BLOCK_PLACE.fullmatch(place):
        return f"{place} unnamed_block"
    return "unnamed_block"


def checked_blocks(value: object) -> tuple[str, ...]:
    """The loading blocks' names as the step detail keeps them: each one of a
    fixed shape that holds no data, and at most eight."""
    if not isinstance(value, list | tuple):
        return ()
    kept: list[str] = []
    for item in value[:BLOCKS_SENT_MAX]:
        name = block_name(item)
        if name not in kept and len(kept) < BLOCKS_MAX:
            kept.append(name)
    return tuple(kept)


class BlockNotDrawnError(ValueError):
    """A page settled, or ran out of time, with a block still loading."""

    def __init__(self, blocks: object) -> None:
        super().__init__("preview_block_not_drawn")
        # A block is still loading even when no name of it survives the check.
        self.blocks = checked_blocks(blocks) or ("unnamed_block",)


def block_not_drawn(error: BlockNotDrawnError) -> dict[str, object]:
    """The step detail of a page that would have printed a block still loading."""
    return {
        "code": "preview_block_not_drawn",
        "field": "blocks",
        "value": list(error.blocks),
        "rule": BLOCK_NOT_DRAWN_RULE,
        "suggestion": BLOCK_NOT_DRAWN_SUGGESTION,
    }


def loading_blocks(page: Page, timeout: float) -> tuple[int, tuple[str, ...]]:
    """How many rendered loading states the page shows, and their blocks by
    place and kind. The query is bounded: a page too busy to answer raises the
    browser's timeout rather than a count of none."""
    handle = page.wait_for_function(
        LOADING_SCRIPT, arg=[LOADING_SELECTOR, BLOCKS_SENT_MAX], timeout=timeout
    )
    try:
        found = handle.json_value()
    finally:
        handle.dispose()
    answer: dict[Any, Any] = found if isinstance(found, dict) else {}
    count = answer.get("count")
    if isinstance(count, bool) or not isinstance(count, int | float) or count < 0:
        # An answer of any other shape is not a page known to have drawn.
        count = 1
    return math.ceil(count), checked_blocks(answer.get("names"))


def refuse_loading(page: Page, timeout: float) -> None:
    """Fail a page that would print a block still loading. It decides on the
    count, so a loading block whose name is refused still fails the page."""
    count, names = loading_blocks(page, timeout)
    if count > 0:
        raise BlockNotDrawnError(names)


class PreviewRefusalError(ValueError):
    """A project setting the previews cannot run without, named for the fix.

    Its detail is the refusal shape every command uses: what is missing, where,
    the rule and a suggestion that would pass. It holds no value from the
    project but the name the rule needs.
    """

    def __init__(
        self, *, code: str, field: str, value: str, rule: str, suggestion: str
    ) -> None:
        super().__init__(code)
        self.code, self.field, self.value = code, field, value
        self.rule, self.suggestion = rule, suggestion

    def detail(self) -> dict[str, str]:
        return {
            "code": self.code,
            "field": self.field,
            "value": self.value,
            "rule": self.rule,
            "suggestion": self.suggestion,
        }


def failure_code(error: BaseException) -> str:
    value = str(error)
    return (
        value
        if isinstance(error, ValueError) and value in FAILURE_CODES
        else "preview_render_failed"
    )


def query_failure_code(status: int, error: str | None = None) -> str:
    # The API's code names the cause: engine_query_failed is a query the
    # warehouse could not run (400), engine_unavailable an engine that failed or
    # timed out (502). Without a code the status decides.
    if error == "engine_query_failed":
        return "preview_query_failed"
    if status == 429:
        return "preview_query_rate_limited"
    if status in (502, 503) or error == "engine_unavailable":
        return "preview_query_unavailable"
    return "preview_query_failed"


# The filters that open rows of a table, and the refusals a part read of them may
# get and still leave the file whole: the page writes why under the row
# (partsRefused in apps/web/src/pages/blocks/table/data.ts, which a test keeps
# equal). Each says what this reader may not see. A limit, an outage, an ended
# sign-in or a query that did not run is none of them and fails the render. The
# page marks its part reads with the header, which no custom block can send, so
# every other query of the page fails the render as before.
PART_READ_HEADER = "x-table-part-read"
OPEN_ROWS_FILTER = re.compile(r"table\.[0-9]+\.[0-9]+\.open(?:all)?")
PART_REFUSALS = frozenset(
    {
        "masked_field_denied",
        "masked_field_use",
        "policy_tags.lineage_untagged",
        "row_scoped_expression",
        "row_scoped_passthrough",
    }
)


def part_refused(status: int, body: bytes) -> bool:
    """Whether a part read was refused for what this reader may see."""
    error = api_error(body)
    if status != 403 or error is None:
        return False
    # A row rule the query's SQL could not prove, and no other `forbidden`.
    return error in PART_REFUSALS or (
        error == "forbidden" and json.loads(body).get("field") == "row_rules"
    )


def opens_rows(filters: dict[str, object] | None) -> bool:
    return any(OPEN_ROWS_FILTER.fullmatch(name) for name in filters or {})


def api_error(body: bytes) -> str | None:
    # A proxy in front of the API can answer with a body that is not JSON, and
    # a hostile one with JSON nested past the parser's recursion limit.
    try:
        document = json.loads(body)
    except (ValueError, RecursionError):
        return None
    error = document.get("error") if isinstance(document, dict) else None
    return error if isinstance(error, str) else None


def safe_url(value: str, api: str = "", assets: Path | None = None) -> str:
    digest = (
        "sha256:" + hashlib.sha256(value.encode("utf-8", "surrogatepass")).hexdigest()
    )
    try:
        url = urlsplit(value)
    except ValueError:
        return digest
    trusted = {api} if api else set()
    if assets is not None:
        for asset in json.loads((assets / "lock.json").read_text()):
            parsed = urlsplit(asset["url"])
            trusted.add(parsed.scheme + "://" + parsed.netloc)
    origin = url.scheme + "://" + url.netloc
    if origin not in trusted or len(origin) > DIAGNOSTIC_MAX_LENGTH - 73:
        return digest
    rest = (
        url.path
        + ("?" + url.query if url.query else "")
        + ("#" + url.fragment if url.fragment else "")
    )
    return (
        origin
        + "/sha256:"
        + hashlib.sha256(rest.encode("utf-8", "surrogatepass")).hexdigest()
    )


class BlockedRequestError(ValueError):
    def __init__(self, url: str, api: str = "", assets: Path | None = None) -> None:
        self.url = url
        super().__init__("preview_request_blocked: " + safe_url(url, api, assets))


def token_for(api: str, public: str, key: SigningKey, role: str) -> str:
    assertion = client_assertion(
        key, "sa:" + ACCOUNT, public + "/api/auth/oauth2/token", now=int(time.time())
    )
    with httpx.Client(timeout=15, follow_redirects=False, trust_env=False) as client:
        response = client.post(
            api + "/api/auth/oauth2/token",
            data={
                "grant_type": "client_credentials",
                "client_id": "sa:" + ACCOUNT,
                "client_assertion_type": (
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
                ),
                "client_assertion": assertion,
                "resource": public + "/api/v1",
                "scope": "metrics:read session:role:" + role,
            },
        )
    if response.status_code != 200:
        raise ValueError("preview_token_refused")
    return str(response.json()["access_token"])


def guide_reads(root: Path) -> Callable[[Any], set[str]]:
    """The datasets a page's equation, bridge, drivers and areas blocks read
    beyond the metric each names, from the project's own definitions: the
    metrics those blocks show through the metric tree, as mb book coverage
    expands them, and for an areas block every metric tagged tier:north_star
    and importance:critical, the headlines its cards read."""
    from metrics_book.commands.book import shown_metrics, tree_edges
    from metrics_book.semantic_rules.aml import read_repo

    semantic = root / "semantic"
    edges = tree_edges(semantic)
    owners: dict[str, set[str]] = {}
    headlines: set[str] = set()
    for block in read_repo(semantic) if semantic.is_dir() else ():
        if block.kind != "dataset":
            continue
        for field in block.fields:
            if field.kind == "metric":
                owners.setdefault(field.name, set()).add(block.name)
                if {"tier:north_star", "importance:critical"} <= set(field.tags):
                    headlines.add(block.name)

    def reads(value: Any) -> set[str]:
        found: set[str] = set()
        if isinstance(value, list):
            for item in value:
                found |= reads(item)
        elif isinstance(value, dict):
            for kind, inputs in value.items():
                metric = inputs.get("metric") if isinstance(inputs, dict) else None
                if isinstance(metric, dict):
                    metric = metric.get("metric")
                if kind in {"equation", "bridge", "drivers"} and isinstance(
                    metric, str
                ):
                    for name in shown_metrics({kind: {"metric": metric}}, edges):
                        found |= owners.get(name, set())
                elif kind == "areas" and isinstance(inputs, dict):
                    found |= headlines
                else:
                    found |= reads(inputs)
        return found

    return reads


def page_targets(
    catalog: dict[str, Any],
    roles: list[str],
    reads: Callable[[Any], set[str]] = lambda sections: set(),
) -> list[dict[str, Any]]:
    alert_datasets = {
        rule["name"]: rule["metric"]["dataset"]
        for rule in catalog.get("alert_rules", [])
    }

    def datasets(value: Any) -> set[str]:
        if isinstance(value, list):
            return set().union(*(datasets(item) for item in value))
        if isinstance(value, dict):
            declared = value.get("datasets", [])
            custom = (
                {name for name in declared if isinstance(name, str)}
                if isinstance(declared, list)
                else set()
            )
            rules = value.get("rules", [])
            named = (
                {
                    alert_datasets[name]
                    for name in rules
                    if isinstance(name, str) and name in alert_datasets
                }
                if isinstance(rules, list)
                else set()
            )
            return (
                ({value["dataset"]} if isinstance(value.get("dataset"), str) else set())
                | named
                | custom
                # A hint's links read no data, and the api's list of what a
                # preview shows leaves them out too (services/pages.ts).
                | set().union(
                    *(
                        datasets(item)
                        for key, item in value.items()
                        if key != "hint_metrics"
                    )
                )
            )
        return set()

    by_path = {page["path"]: page for page in catalog["pages"]}
    shell_filters = catalog.get("shell", {}).get("filters", [])
    # The core's own guides read the same in every project and no screen shows
    # their picture, so they are not rendered: their preview answers 404.
    core = {
        page["path"]
        for section in catalog.get("shell", {}).get("guides", [])
        for page in section["pages"]
        if page["core"]
    }
    return [
        {
            **page,
            "kind": "page",
            "datasets": sorted(datasets(page["sections"]) | reads(page["sections"])),
            "top_datasets": sorted(top_datasets(page)),
            # The filters the page reads nothing without, but for one with a
            # default, which the page opens on as a reader's does.
            "needed_filters": [
                {
                    "name": each["name"],
                    "dimension": each["dimension"],
                    "datasets": options[each["name"]]["datasets"],
                }
                for options in [page.get("filter_options", {})]
                for each in shell_filters
                if "needed" in options.get(each["name"], {})
                and each.get("default") is None
            ],
            "alert_rules": sorted(
                {
                    name
                    for section in page["sections"]
                    for block in section["blocks"]
                    for name in block.get("alerts", {}).get("rules", [])
                    if name in alert_datasets
                }
            ),
            # A sub page renders only for roles its parent admits too, the
            # intersection the api serves.
            "audience": [
                role
                for role in roles
                if admits(page, role)
                and (
                    page.get("parent") is None or admits(by_path[page["parent"]], role)
                )
            ],
        }
        for page in catalog["pages"]
        if page["path"] not in core
    ]


def part_failure(line: dict[str, Any]) -> dict[str, Any] | None:
    """The error of a page read's line that fails the render. A metric the page's
    header names but the reader may not see is none: its fact says so. Nor is the
    header's picture: the entity's initials stand in its place."""
    error = line.get("error")
    if not isinstance(error, dict):
        return None
    if line.get("block") == "header" and (
        line.get("withheld") is True or line.get("part") == "image"
    ):
        return None
    return error


def top_datasets(page: dict[str, Any]) -> set[str]:
    """The datasets the top of an entity page may read beside its blocks' own:
    its header's, and those that hold the entity and so may name it. The api
    requires a picture's reader to query each (services/report-previews.ts)."""
    header = page.get("header")
    return set(page.get("entity_datasets", [])) | (
        set()
        if header is None
        else {header["dataset"]}
        | {fact["dataset"] for fact in header["facts"] if "metric" in fact}
    )


def read_datasets(target: dict[str, Any]) -> list[str]:
    """Every dataset a render of the page may read: its blocks' and its top's."""
    return [*target.get("datasets", []), *target.get("top_datasets", [])]


def admits(page: dict[str, Any], role: str) -> bool:
    return bool(page["audience"] == "everyone" or role in page["audience"])


def entity_path(page: dict[str, Any], answer: dict[str, Any]) -> str | None:
    if page["parameter"] is None:
        return str(page["path"])
    rows = answer["result"]["records"]
    if not rows:
        return None
    value = str(rows[0][0])
    if value in {".", ".."} or any(
        character in "/\\" or ord(character) < 32 or 127 <= ord(character) <= 159
        for character in value
    ):
        raise ValueError("preview_entity_invalid")
    return str(page["path"]).replace("[" + page["parameter"] + "]", value)


def dimension_answers(
    api: str,
    token: str,
    datasets: Iterable[str],
    dimension: str,
    *,
    limit: int,
    deadline: float,
) -> Generator[dict[str, Any]]:
    """The dimension's first values, ascending, from each dataset that holds it.

    Each is asked as the preview's own account and role; a dataset it may not
    read is passed over.
    """

    def timeout() -> float:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("preview_budget_exhausted")
        return min(15, remaining)

    with httpx.Client(
        timeout=timeout(),
        follow_redirects=False,
        trust_env=False,
        headers={"authorization": "Bearer " + token},
    ) as client:
        for name in datasets:
            response = client.get(api + "/api/v1/datasets/" + name, timeout=timeout())
            if response.status_code in (403, 404):
                continue
            if response.status_code != 200:
                raise ValueError(query_failure_code(response.status_code))
            detail = response.json()
            if not (
                any(field["name"] == dimension for field in detail["dimensions"])
                or any(
                    model["name"] + "." + field["name"] == dimension
                    for model in detail["models"]
                    for field in model["fields"]
                )
            ):
                continue
            response = client.post(
                api + "/api/v1/query",
                timeout=timeout(),
                json={
                    "dataset": name,
                    "aql": "explore { dimensions { value: "
                    + dimension
                    + " } sorts { value asc } }",
                    "limit": limit,
                    "page_size": limit,
                },
            )
            if response.status_code in (403, 404):
                continue
            if response.status_code != 200:
                raise ValueError(query_failure_code(response.status_code))
            yield response.json()


def page_entity(
    api: str, token: str, entry: dict[str, Any], *, deadline: float
) -> str | None:
    if entry["parameter"] is None:
        return str(entry["path"])
    candidates = entry.get("entity_datasets", entry["datasets"])
    with closing(
        dimension_answers(
            api,
            token,
            sorted(candidates, key=lambda name: name not in entry["datasets"]),
            entry["dimension"],
            limit=1,
            deadline=deadline,
        )
    ) as answers:
        for answer in answers:
            path = entity_path(entry, answer)
            if path is not None:
                return path
    return None


# Sample filter values travel in the preview's address, which the api takes up
# to 2,048 characters. The page's needed filters share this much of it, counted
# as the address writes them; a value over its share is passed over.
SAMPLE_VALUES_MAX = 1200


def page_choices(
    api: str, token: str, entry: dict[str, Any], *, deadline: float
) -> dict[str, list[str]] | None:
    """A value for each filter the page reads nothing without, or None for none.

    Only the page's own datasets are asked, which the render may read anyway.
    """
    choices: dict[str, list[str]] = {}
    filters = entry.get("needed_filters", [])
    for needed in filters:
        with closing(
            dimension_answers(
                api,
                token,
                [name for name in entry["datasets"] if name in needed["datasets"]],
                needed["dimension"],
                # A missing, empty or overlong value is no choice; the next one is.
                limit=5,
                deadline=deadline,
            )
        ) as answers:
            value = next(
                (
                    row[0]
                    for answer in answers
                    # A masked text is not the value, and no filter takes it.
                    if not answer.get("masked_fields")
                    for row in answer["result"]["records"]
                    if row[0] not in (None, "")
                    and len(quote(json.dumps(row[0], ensure_ascii=False)))
                    <= SAMPLE_VALUES_MAX // len(filters)
                ),
                None,
            )
        if value is None:
            return None
        choices[needed["name"]] = [
            str(value).lower() if isinstance(value, bool) else str(value)
        ]
    return choices


# Why a page has no picture for a role though nothing failed: its data holds
# nothing to draw it for.
NOTHING_TO_DRAW = frozenset(
    {"preview_entity_invalid", "preview_entity_empty", "preview_filter_empty"}
)


def page_sample(
    api: str, token: str, entry: dict[str, Any], *, deadline: float
) -> tuple[str, dict[str, Any]]:
    """The path and the filters a page is drawn with, or a NOTHING_TO_DRAW refusal."""
    path = page_entity(api, token, entry, deadline=deadline)
    if path is None:
        raise ValueError("preview_entity_empty")
    choices = page_choices(api, token, entry, deadline=deadline)
    if choices is None:
        raise ValueError("preview_filter_empty")
    return path, choices


class ReportAssets(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.urls: list[str] = []

    def handle_starttag(
        self, tag: str, attributes: list[tuple[str, str | None]]
    ) -> None:
        values = dict(attributes)
        url = values.get("href") if tag == "link" else values.get("src")
        if (
            tag in {"script", "link", "img", "iframe", "source", "video", "audio"}
            and url
        ):
            self.urls.append(url)


EXPLAIN_PATH = (
    r"/api/v1/metrics/(?P<dataset>[a-z][a-z0-9_]*)/[a-z][a-z0-9_]*/(?:bridge|drivers)"
)


# The api takes the same path and no query (apps/api/src/access/map-tile-path.ts).
MAP_TILE_PATH = r"/api/v1/map-tiles/[0-9a-f]{16,64}/[0-9]{1,2}/[0-9]{1,5}/[0-9]{1,5}"


EXPLAIN_KEYS = frozenset(
    {
        "dataset",
        "metric",
        "label",
        # The name a metric shows in a few words, beside its label.
        "short_name",
        "period",
        "truncated",
        "lines",
        "current",
        "prior",
        "change",
        "sentence",
        "terms",
        "influences",
    }
)


def explanation_datasets(answer: Any) -> set[str]:
    """The datasets a bridge or drivers answer shows: its metric's, and each
    line's, term's and influence's. Only an entry that is exactly
    {"visible": false} carries none. A key outside the answer schema, or an
    entry without a dataset name, counts as undeclared (the empty name)."""
    if not isinstance(answer, dict):
        return {""}
    found = {""} if not set(answer) <= EXPLAIN_KEYS else set()
    entries = [answer]
    for key in ("lines", "terms", "influences"):
        listed = answer.get(key) or []
        if not isinstance(listed, list):
            return found | {""}
        entries += [entry for entry in listed if entry != {"visible": False}]
    # An entry without a dataset name is refused as undeclared too.
    return found | {
        entry["dataset"]
        if isinstance(entry, dict) and isinstance(entry.get("dataset"), str)
        else ""
        for entry in entries
    }


BRAND_FONT = (
    r"/brand/fonts/[a-z0-9]+(?:-[a-z0-9]+)*-(?:[1-9]00|regular|bold)(?:-italic)?"
    r"\.(?:woff2|woff|ttf|otf)"
)
# A project's own font file is fulfilled only as the font its name says.
FONT_TYPES = {
    "woff2": "font/woff2",
    "woff": "font/woff",
    "ttf": "font/ttf",
    "otf": "font/otf",
}


def font_refused(path: str, response: Any) -> bool:
    """Whether a /brand/fonts/ answer is anything but the font its name says."""
    if re.fullmatch(BRAND_FONT, path) is None:
        return False
    kind = str(response.headers.get("content-type", "")).split(";")[0]
    return kind.strip().lower() != FONT_TYPES[path.rsplit(".", 1)[-1]]


def wait_for_fonts(page: Page, timeout: float) -> None:
    """Waits until the page's fonts have loaded. The predicate is a function,
    which Playwright calls as one. A string predicate it runs through eval in
    the page, and while a font still loads it polls, so a page whose policy
    allows no script, the sign-in page among them, refuses it (#320)."""
    page.wait_for_function("() => document.fonts.status === 'loaded'", timeout=timeout)


# The kit specimen's pages (jobs/kit_preview): the kit sheet and the sign-in.
SPECIMEN_KINDS = frozenset({"kit", "sign_in"})
# The pages opened at PUBLIC_BASE_URL, the origin their content policies name:
# the sign-in, and report and page previews, whose frame policy names the
# project's own fonts there (design kit, K2 and K7). The kit sheet is not.
PUBLIC_KINDS = frozenset({"sign_in", "report", "page"})


DEFAULT_PORTS = {"http": 80, "https": 443}


def public_origin(value: str) -> str:
    """PUBLIC_BASE_URL as the origin a browser writes, or "" if it is not one.

    The value is written as Chromium writes a URL's origin: the scheme and
    host in lower case, an international name in punycode, and the scheme's
    default port dropped. A host or port a browser could not open is "", so
    the sign-in refuses (preview_host_refused) and a preview stays at the
    api. The stdlib codec is IDNA 2003 and Chromium's UTS 46, so a name they
    write apart (such as one with "ß") never matches: it fails closed.
    """
    url = urlsplit(value.rstrip("/"))
    if (
        url.scheme not in {"http", "https"}
        or not url.hostname
        or "@" in url.netloc
        or url.path
        or url.query
        or url.fragment
    ):
        return ""
    try:
        port = url.port
        host = url.hostname.encode("idna").decode("ascii").lower()
    except (ValueError, UnicodeError):
        return ""
    if ":" in host:
        if re.fullmatch(r"[0-9a-f:.]+", host) is None:
            return ""
        host = "[" + host + "]"
    elif re.fullmatch(r"[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?", host) is None:
        return ""
    if port is not None and port != DEFAULT_PORTS[url.scheme]:
        host += ":" + str(port)
    return url.scheme + "://" + host


class BrowserRequests:
    def __init__(
        self,
        origin: str,
        token: str,
        assets: Path,
        datasets: tuple[str, ...] = (),
        kind: str = "report",
        alert_rules: tuple[str, ...] | None = None,
        page: str = "",
        public: str = "",
        opens_rows: bool = False,
    ) -> None:
        self.kind = kind
        # The export was asked with rows of a table open, so the page sends
        # their part reads. Said by the job's filters, never by the page.
        self.opens_rows = kind == "page" and opens_rows
        # The sign-in page, and a report or page preview, is opened at
        # PUBLIC_BASE_URL, the origin its content policy names, and every
        # request to exactly that origin is read from the api at the same
        # path, under the same checks (design kit, K2 and K7). Only a bare
        # origin is accepted: a path, query, fragment or userinfo leaves the
        # sign-in unreachable and a preview at the api's own origin.
        self.public = public_origin(public) if kind in PUBLIC_KINDS else ""
        # The rendered page's own read, its path matched literally.
        self.read_path = f"/api/v1/pages/{page}/read" if kind == "page" and page else ""
        self.alert_rules = None if alert_rules is None else frozenset(alert_rules)
        self.origin = origin
        self.token = token
        self.assets = assets
        self.lock = {
            asset["url"]: asset
            for asset in json.loads((assets / "lock.json").read_text())
        }
        self.blocked: list[str] = []
        self.last_failure: str | None = None
        self.cause: dict[str, object] | None = None
        self.datasets = frozenset(datasets)
        self.queried_datasets: set[str] = set()
        self.result_ids: set[str] = set()

    def fail(
        self,
        code: str,
        method: str,
        path: str,
        stage: str = "undeclared",
        status: int | None = None,
        error: str | None = None,
    ) -> None:
        """Sets the page's failure and, from the allowlists only, its cause."""
        self.last_failure = code
        route = route_template(method, path)
        self.cause = (
            None
            if route is None
            else {
                "route": route,
                "stage": stage,
                "status": status if status in CAUSE_STATUSES else None,
                "error": error if error in CAUSE_ERRORS else None,
            }
        )

    def failure(self) -> PreviewFailureError:
        """The page's failure with its cause; only called once one is set."""
        return PreviewFailureError(
            self.last_failure or "preview_query_failed", self.cause
        )

    def block(self, value: str) -> None:
        url = urlsplit(value)
        safe = url.scheme + "://" + url.netloc.rsplit("@", 1)[-1] + url.path
        if url.query:
            safe += "?" + url.query
        if url.fragment:
            safe += "#" + url.fragment
        self.blocked.append(safe.replace(self.token, "[redacted]"))

    def superseded(self, method: str, value: str, failure: str | None) -> bool:
        """Whether a failed request is the page cancelling one it replaces.

        A query, or a page's own read, that the page aborts before it lands
        (net::ERR_ABORTED) is read again; the routed refusals fail as
        net::ERR_FAILED. The replacement passes every check again, and the
        page settles only once a read's last line has arrived.
        """
        url = urlsplit(value)
        path = unquote(url.path)
        origin = url.scheme + "://" + url.netloc
        return (
            (origin == self.origin or (self.public != "" and origin == self.public))
            and method == "POST"
            and (
                path == "/api/v1/query"
                or (self.read_path != "" and path == self.read_path)
            )
            and failure == "net::ERR_ABORTED"
        )

    def allowed(self, method: str, path: str, query: str = "") -> bool:
        if self.kind in SPECIMEN_KINDS:
            return self.specimen_allowed(method, path, query)
        if method == "POST":
            return path == "/api/v1/query" or (
                self.read_path != "" and path == self.read_path
            )
        if method != "GET":
            return False
        if ".." in path or "\\" in path:
            return False
        if any(segment in {"", "."} for segment in path.split("/")[1:]):
            return False
        if path == "/brand/palette.css" or any(
            re.fullmatch(pattern, path)
            for pattern in (
                r"/api/v1/datasets/[a-z][a-z0-9_]*",
                r"/api/v1/query-results/[0-9a-f-]{36}",
            )
        ):
            return True
        if self.kind == "page":
            return path in {
                "/page-preview",
                "/report-preview-frame",
                "/brand/brand.json",
                "/brand/look.css",
                # The project's own classes on the page being drawn.
                "/brand/project.css",
                # A printed statement's masthead draws the project's own
                # logo; these are the baked, checked files and no others.
                "/brand/logo.svg",
                "/brand/logo.png",
                "/brand/logo-dark.svg",
                "/brand/logo-dark.png",
                "/api/v1/catalog/tree",
                "/api/v1/alerts",
                # A map block's streets: public OpenStreetMap data, read only.
                "/api/v1/map-tiles",
            } or any(
                re.fullmatch(pattern, path)
                for pattern in (
                    r"/page-preview/assets/[A-Za-z0-9_-]+\.(?:js|css|woff2)",
                    r"/api/v1/pages/(?!.*[/]preview$)[^\\\x00-\x1f\x7f-\x9f]+",
                    r"/api/v1/metrics/[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*(?:/owners)?",
                    # Equation and metric card blocks read the same metric by id.
                    r"/api/v1/metrics/metric:[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*",
                    r"/api/v1/records/[a-z][a-z0-9_]*(?:/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/history)?",
                    MAP_TILE_PATH,
                    # A guide's bridge and drivers blocks; handle binds both
                    # the asked metric and every line to declared datasets.
                    EXPLAIN_PATH,
                    BRAND_FONT,
                )
            )
        return path in {"/report-preview", "/report-preview-frame"} or any(
            re.fullmatch(pattern, path)
            for pattern in (
                r"/report-preview/assets/[A-Za-z0-9_.-]+\.(?:js|css|woff2)",
                # A report's or custom block's font block names the project's
                # own font files (design kit, K2).
                BRAND_FONT,
                r"/api/v1/reports/(?!.*\.\.)[^\\\x00-\x1f]+\.html(?:/definition)?",
            )
        )

    def specimen_allowed(self, method: str, path: str, query: str) -> bool:
        """The kit specimen's two pages (design kit, K7) and what each loads.

        /kit-preview is the page preview's build at its own path, with the
        theme its one query; it reads the public brand files and no data.
        /sign-in is the api's public page, read with no query and no session.
        No query, record, catalog or report route is allowed for either.
        """
        if method != "GET" or "\\" in path or ".." in path:
            return False
        if any(segment in {"", "."} for segment in path.split("/")[1:]):
            return False
        if self.kind == "kit":
            if path == "/kit-preview":
                return query in {"theme=light", "theme=dark"}
            return not query and (
                path in {"/brand/brand.json", "/brand/look.css", "/brand/palette.css"}
                or any(
                    re.fullmatch(pattern, path)
                    for pattern in (
                        r"/page-preview/assets/[A-Za-z0-9_-]+\.(?:js|css|woff2)",
                        BRAND_FONT,
                    )
                )
            )
        if path == "/sign-in":
            return not query
        return not query and (
            path
            in {
                "/brand/access.css",
                "/brand/look.css",
                "/brand/palette.css",
                "/brand/favicon.svg",
                "/brand/favicon.ico",
                "/brand/apple-touch-icon.png",
            }
            or any(
                re.fullmatch(pattern, path)
                for pattern in (
                    r"/brand/[A-Za-z0-9_-]+\.(?:svg|png|webp|jpg|jpeg)",
                    BRAND_FONT,
                )
            )
        )

    def handle(self, route: Route) -> None:
        request = route.request
        asset = self.lock.get(request.url)
        if asset is not None and request.method == "GET":
            data = (self.assets / asset["file"]).read_bytes()
            if hashlib.sha256(data).hexdigest() != asset["sha256"]:
                raise ValueError("preview_asset_checksum")
            route.fulfill(
                body=data,
                content_type=asset["content_type"],
                headers={"access-control-allow-origin": "*"},
            )
            return
        url = urlsplit(request.url)
        path = unquote(url.path)
        origin = url.scheme + "://" + url.netloc
        if (self.kind in SPECIMEN_KINDS or re.fullmatch(BRAND_FONT, path)) and (
            path != url.path or (re.fullmatch(BRAND_FONT, path) and url.query)
        ):
            # The specimen's paths and a font's are plain; an encoded form or
            # a font with a query is a look-alike.
            self.block(request.url)
            route.abort()
            return
        if (
            self.kind in SPECIMEN_KINDS
            and self.public
            and origin == self.public
            and self.allowed(request.method, path, url.query)
        ):
            # The public origin's one rewrite: the same path at the api.
            response = self.fetch(route, request, url=self.origin + url.path)
            if response.status != 200 or font_refused(path, response):
                self.block(request.url)
                response.dispose()
                route.abort()
                return
            route.fulfill(response=response)
            response.dispose()
            return
        # A report or page preview at the public origin: each request is the
        # same path and query at the api, under every check below.
        rewrite = (
            {"url": self.origin + url.path + ("?" + url.query if url.query else "")}
            if self.kind not in SPECIMEN_KINDS and self.public and origin == self.public
            else {}
        )
        if (origin == self.origin or rewrite) and self.allowed(
            request.method, path, url.query
        ):
            if self.kind in SPECIMEN_KINDS:
                response = self.fetch(route, request)
                if response.status != 200 or font_refused(path, response):
                    self.block(request.url)
                    response.dispose()
                    route.abort()
                    return
                route.fulfill(response=response)
                response.dispose()
                return
            if path == "/api/v1/alerts" and self.alert_rules is not None:
                asked = parse_qs(url.query).get("rules", [])
                if len(asked) != 1 or not set(asked[0].split(",")) <= self.alert_rules:
                    self.fail("preview_dataset_undeclared", request.method, path)
                    route.abort()
                    return
            explained = re.fullmatch(EXPLAIN_PATH, path)
            if explained is not None and explained["dataset"] not in self.datasets:
                self.fail("preview_dataset_undeclared", request.method, path)
                route.abort()
                return
            if request.method == "POST" and path == self.read_path:
                self.handle_read(route, request, **rewrite)
                return
            if request.method == "POST":
                try:
                    body = json.loads(request.post_data or "null")
                except json.JSONDecodeError:
                    body = None
                dataset = body.get("dataset") if isinstance(body, dict) else None
                if isinstance(dataset, str):
                    self.queried_datasets.add(dataset)
                if (
                    not isinstance(dataset, str)
                    or not self.queried_datasets <= self.datasets
                ):
                    self.fail("preview_dataset_undeclared", request.method, path)
                    route.abort()
                    return
            if (
                path.startswith("/api/v1/query-results/")
                and path.rsplit("/", 1)[-1] not in self.result_ids
            ):
                self.fail("preview_dataset_undeclared", request.method, path)
                route.abort()
                return
            response = self.fetch(route, request, **rewrite)
            if 300 <= response.status < 400:
                self.block(urljoin(request.url, response.headers.get("location", "")))
                response.dispose()
                route.abort()
                return
            if font_refused(path, response):
                self.block(request.url)
                response.dispose()
                route.abort()
                return
            if path == "/api/v1/query" and response.status >= 400:
                error = api_error(response.body())
                # The page's own marker must still say that it drew the refusal.
                if not (
                    self.opens_rows
                    and PART_READ_HEADER in request.headers
                    and part_refused(response.status, response.body())
                ):
                    self.fail(
                        query_failure_code(response.status, error),
                        request.method,
                        path,
                        "answer",
                        response.status,
                        error,
                    )
            elif path == "/api/v1/query" and response.status == 200:
                self.result_ids.add(response.json()["result_id"])
            if path == "/api/v1/alerts" and 200 <= response.status < 300:
                try:
                    self.queried_datasets.update(
                        alert["metric"]["dataset"]
                        for alert in response.json()["alerts"]
                    )
                except (ValueError, KeyError, TypeError):
                    self.queried_datasets.add("")
                if not self.queried_datasets <= self.datasets:
                    self.fail("preview_dataset_undeclared", request.method, path)
                    response.dispose()
                    route.abort()
                    return
            if explained is not None and 200 <= response.status < 300:
                try:
                    answer = response.json()
                except ValueError:
                    answer = None
                self.queried_datasets.update(explanation_datasets(answer))
                if not self.queried_datasets <= self.datasets:
                    self.fail("preview_dataset_undeclared", request.method, path)
                    response.dispose()
                    route.abort()
                    return
            if path.endswith("/definition") and response.status == 200:
                definition = response.json()
                parser = ReportAssets()
                parser.feed(definition["html"])
                for source in parser.urls:
                    absolute = urljoin(request.url, source)
                    if (
                        urlsplit(absolute).scheme in {"http", "https"}
                        and absolute not in self.lock
                    ):
                        self.block(absolute)
                if self.blocked:
                    response.dispose()
                    route.abort()
                    return
            route.fulfill(response=response)
            response.dispose()
            return
        self.block(request.url)
        route.abort()

    def fetch(self, route: Route, request: Request, **overrides: Any) -> Any:
        # continue(headers=...) would forward the credential across redirects.
        return route.fetch(
            headers={
                **{
                    name: value
                    for name, value in request.headers.items()
                    if name.lower()
                    not in {
                        "authorization",
                        "cookie",
                        "proxy-authorization",
                        "origin",
                        "referer",
                    }
                },
                # The sign-in page is opened as anyone sees it: no session.
                **(
                    {}
                    if self.kind == "sign_in"
                    else {"authorization": "Bearer " + self.token}
                ),
            },
            max_redirects=0,
            timeout=60000,
            **overrides,
        )

    def handle_read(self, route: Route, request: Request, **rewrite: str) -> None:
        """The page's one read: its plan's datasets are checked before it runs.

        The read's lines do not name their datasets, so the same body is asked
        for its plan first, which runs no query, and every planned dataset must
        be declared, as a block's own query must. Each answer's result id is
        then this render's, so a table may page through it.
        """
        try:
            body = json.loads(request.post_data or "null")
        except json.JSONDecodeError:
            body = None
        if not isinstance(body, dict) or not set(body) <= {"filters", "parameter"}:
            self.fail("preview_request_blocked", "POST", self.read_path, "body")
            route.abort()
            return
        plan = self.fetch(
            route, request, post_data=json.dumps({**body, "plan": True}), **rewrite
        )
        if plan.status != 200:
            error = api_error(plan.body())
            self.fail(
                query_failure_code(plan.status, error),
                "POST",
                self.read_path,
                "plan",
                plan.status,
                error,
            )
            plan.dispose()
            route.abort()
            return
        try:
            document = plan.json()
        except (ValueError, RecursionError):
            document = None
        plan.dispose()
        queries = document.get("queries") if isinstance(document, dict) else None
        datasets = [
            query.get("dataset") if isinstance(query, dict) else None
            for query in (queries if isinstance(queries, list) else [None])
        ]
        if not all(isinstance(dataset, str) for dataset in datasets):
            self.fail(
                "preview_dataset_undeclared", "POST", self.read_path, "plan_datasets"
            )
            route.abort()
            return
        self.queried_datasets.update(str(dataset) for dataset in datasets)
        if not self.queried_datasets <= self.datasets:
            self.fail(
                "preview_dataset_undeclared", "POST", self.read_path, "plan_datasets"
            )
            route.abort()
            return
        response = self.fetch(route, request, **rewrite)
        if 300 <= response.status < 400:
            self.block(urljoin(request.url, response.headers.get("location", "")))
            response.dispose()
            route.abort()
            return
        if response.status >= 400:
            error = api_error(response.body())
            self.fail(
                query_failure_code(response.status, error),
                "POST",
                self.read_path,
                "answer",
                response.status,
                error,
            )
        else:
            for line in response.body().splitlines():
                try:
                    each = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(each, dict):
                    continue
                # A part's refusal keeps its own cause, as a block's own
                # query's failed answer does.
                refusal = part_failure(each)
                if refusal is not None and self.last_failure is None:
                    status = refusal.get("status")
                    status = status if type(status) is int else 0
                    code = refusal.get("code")
                    code = code if isinstance(code, str) else None
                    self.fail(
                        query_failure_code(status, code),
                        "POST",
                        self.read_path,
                        "part",
                        status,
                        code,
                    )
                answer = each.get("answer")
                result = answer.get("result_id") if isinstance(answer, dict) else None
                if isinstance(result, str):
                    self.result_ids.add(result)
        route.fulfill(response=response)
        response.dispose()


def page_address(
    kind: str,
    path: str,
    theme: str,
    output_format: str,
    filters: dict[str, object] | None,
    block: str | None = None,
    width: int | None = None,
) -> str:
    """The path and query a page or report is drawn at.

    The api counts an export's with `renderAddress` before it queues the file:
    `page-export-address.example.json` beside it holds both to one spelling.
    A block's picture is an export too, and names its block and width last.
    """
    query: dict[str, object] = {"path": path, "theme": theme}
    if output_format in {"pdf", "pptx"} or block is not None:
        # Open rows are named one by one, and the api refuses an address past
        # 2,048 characters.
        query |= {
            "export": output_format,
            "filters": json.dumps(
                filters or {}, ensure_ascii=False, separators=(",", ":")
            ),
        }
        if block is not None:
            query |= {"block": block, "width": width}
    elif filters:
        query["filters"] = json.dumps(filters, ensure_ascii=False)
    document = "/page-preview?" if kind == "page" else "/report-preview?"
    return document + urlencode(query)


def render(
    api: str,
    token: str,
    path: str,
    theme: str,
    assets: Path,
    datasets: tuple[str, ...] = (),
    kind: str = "report",
    output_format: str = "png",
    filters: dict[str, object] | None = None,
    alert_rules: tuple[str, ...] | None = None,
    public: str = "",
    block: str | None = None,
    width: int | None = None,
    window_width: int | None = None,
) -> bytes:
    if (
        output_format not in {"png", "pdf", "pptx"}
        or (output_format != "png" and kind != "page")
        # A picture names its block, its width and its reader's window together;
        # nothing else has any of them.
        or (block is None) != (width is None)
        or (block is None) != (window_width is None)
        or (
            block is not None
            and (
                (output_format, kind) != ("png", "page")
                or not BLOCK.fullmatch(block)
                or isinstance(width, bool)
                or width not in BLOCK_WIDTHS
                or isinstance(window_width, bool)
                or window_width not in WINDOW_WIDTHS
            )
        )
    ):
        raise ValueError("preview_render_failed")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            args=[
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=<-loopback>",
                "--host-resolver-rules=MAP * ~NOTFOUND",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--dns-prefetch-disable",
                "--disable-quic",
                # Rendering only: raster on the CPU, every tile whole, and
                # finish every compositor stage before a frame is drawn. A
                # partly re-rastered tile drew a card's rounded corner a shade
                # apart from one render to the next.
                "--disable-gpu",
                "--disable-partial-raster",
                "--run-all-compositor-stages-before-draw",
                # Linux's glyph hinting rounds each advance to whole pixels,
                # which a printed page keeps as uneven letter gaps.
                "--font-render-hinting=none",
            ]
        )
        try:
            return render_page(
                browser,
                api,
                token,
                path,
                theme,
                assets,
                datasets,
                kind,
                output_format,
                filters,
                alert_rules,
                public=public,
                block=block,
                width=width,
                window_width=window_width,
            )
        finally:
            browser.close()


def render_targets(
    api: str, token: str, targets: list[dict[str, Any]], assets: Path
) -> Generator[bytes]:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            args=[
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=<-loopback>",
                "--host-resolver-rules=MAP * ~NOTFOUND",
                "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                "--dns-prefetch-disable",
                "--disable-quic",
                # Rendering only: raster on the CPU, every tile whole, and
                # finish every compositor stage before a frame is drawn. A
                # partly re-rastered tile drew a card's rounded corner a shade
                # apart from one render to the next.
                "--disable-gpu",
                "--disable-partial-raster",
                "--run-all-compositor-stages-before-draw",
                # Linux's glyph hinting rounds each advance to whole pixels,
                # which a printed page keeps as uneven letter gaps.
                "--font-render-hinting=none",
            ]
        )
        try:
            for target in targets:
                try:
                    output = render_page(
                        browser,
                        api,
                        token,
                        target["path"],
                        target["theme"],
                        assets,
                        tuple(target["datasets"]),
                        target["kind"],
                        filters=target.get("filters"),
                        alert_rules=tuple(target.get("alert_rules", [])),
                        public=str(target.get("public", "")),
                    )
                    if len(output) > OUTPUT_MAX_BYTES:
                        raise ValueError("preview_output_too_large")
                except Exception as error:
                    if not browser.is_connected():
                        raise
                    output = json.dumps(child_diagnostic(error)).encode()
                yield output
        finally:
            browser.close()


@contextmanager
def expose_page_drawings(page: Page) -> Generator[None]:
    """Chromium pauses animation frames in offscreen sandboxed drawings."""
    restore = page.evaluate_handle("""() => {
        const positions = new Map();
        let active;
        const expose = () => {
            const frame = document.querySelector(
                'iframe[data-custom-settled="pending"]'
            );
            if (!frame) return;
            const rect = frame.getBoundingClientRect();
            if (frame === active && rect.top < innerHeight && rect.bottom > 0) return;
            active = frame;
            for (let node = frame.parentElement; node; node = node.parentElement) {
                if (!positions.has(node))
                    positions.set(node, [node.scrollLeft, node.scrollTop]);
            }
            frame.scrollIntoView({
                behavior: "instant", block: "center", inline: "nearest",
            });
        };
        const observer = new MutationObserver(expose);
        observer.observe(document.body, {
            childList: true, subtree: true, attributes: true,
            attributeFilter: ["data-custom-settled"],
        });
        expose();
        return () => {
            observer.disconnect();
            for (const [node, [left, top]] of positions)
                node.scrollTo({left, top, behavior: "instant"});
        };
    }""")
    try:
        yield
    finally:
        if not page.is_closed():
            try:
                restore.evaluate("restore => restore()")
            finally:
                restore.dispose()


class AppDrawing(Protocol):
    """The app's own front page in place of a page or report: who answers it, when
    it is drawn, and what its scripts threw (nav_preview, NavDrawing)."""

    thrown: list[str]
    touch: bool

    def requests(
        self, api: str, token: str, assets: Path, public: str
    ) -> BrowserRequests: ...

    def opened(self, page: Page) -> None: ...

    def draw(self, page: Page, remaining: Callable[[int], float]) -> None: ...


def render_page(
    browser: Browser,
    api: str,
    token: str,
    path: str,
    theme: str,
    assets: Path,
    datasets: tuple[str, ...] = (),
    kind: str = "report",
    output_format: str = "png",
    filters: dict[str, object] | None = None,
    alert_rules: tuple[str, ...] | None = None,
    *,
    viewport: tuple[int, int] = (1280, 800),
    after_settle: Callable[[Page], None] | None = None,
    console: list[str] | None = None,
    main_console: list[str] | None = None,
    public: str = "",
    block: str | None = None,
    width: int | None = None,
    window_width: int | None = None,
    app: AppDrawing | None = None,
) -> bytes:
    # app opens the app's front page instead, for mb shell preview.
    # block names the one block of a page a picture shows, by its place; the
    # page is drawn as its export, in a window as wide as its reader's, at twice
    # the scale. The page holds the block at its own width there, and only its
    # frame, the block with its margin, is taken.
    # viewport, after_settle and console serve the kit render (jobs/kit_preview):
    # one of its fixed sizes, its measuring script after the shot, and the
    # console's errors. main_console takes the lines proved to come from the
    # page's own main frame (MainFrameConsole); console takes every other line.
    # Stored previews keep 1280 by 800 and none of the rest.
    deadline = time.monotonic() + TIMEOUT_SECONDS

    def remaining(maximum: int) -> float:
        milliseconds = (deadline - time.monotonic()) * 1000
        if milliseconds <= 0:
            raise ValueError("preview_timeout")
        return min(maximum, milliseconds)

    def refuse_still_loading() -> None:
        # A page is never printed with a block still loading. It is checked
        # just before the capture, after every wait its format adds, such as
        # a statement's paper size; a check that runs out of time fails it.
        if kind == "page":
            refuse_loading(page, remaining(5000))

    # A chart or map keeps the drawing it measured when the PDF lays the page out
    # again at the paper's width, so a page's window is that width from the start.
    # A picture's frame fits its window, so a phone's is wider by the margin.
    window = (
        max(window_width or 0, width + 2 * PICTURE_MARGIN)
        if block is not None and width is not None
        else PAPER_WIDTH
        if (kind, output_format) == ("page", "pdf")
        else viewport[0]
    )
    context = browser.new_context(
        viewport={"width": window, "height": viewport[1]},
        device_scale_factor=2 if output_format == "pptx" or block is not None else 1,
        color_scheme="dark" if theme == "dark" else "light",
        service_workers="block",
        has_touch=app is not None and app.touch,
    )
    shutting_down = False
    proof: MainFrameConsole | None = None
    pending: list[tuple[str, object]] = []
    try:
        policy = (
            app.requests(api, token, assets, public)
            if app is not None
            else BrowserRequests(
                api,
                token,
                assets,
                datasets,
                kind,
                alert_rules,
                page=path,
                public=public,
                opens_rows=opens_rows(filters),
            )
        )

        def guard(route: Route) -> None:
            try:
                if shutting_down:
                    route.abort()
                else:
                    policy.handle(route)
            except BrowserError:
                # A refused page cancels its other in-flight routes during close.
                if not shutting_down:
                    raise

        if (kind == "sign_in" or app is not None) and not policy.public:
            raise ValueError("preview_host_refused")
        context.route("**/*", guard)
        page = context.new_page()
        if app is not None:
            app.opened(page)
        if main_console is not None:
            with suppress(Exception):
                proof = MainFrameConsole(page)
        failed: list[str] = []

        def stop_page() -> None:
            nonlocal shutting_down
            if not shutting_down:
                shutting_down = True
                page.close()

        def script_failed(error: Exception) -> None:
            if app is not None:
                # The app goes on without a drawing that threw: that it did is
                # what the shot is for.
                if len(app.thrown) < CONSOLE_MAX_MESSAGES:
                    app.thrown.append(console_line(str(error)))
                return
            failed.append(type(error).__name__)
            # Closing wakes goto/wait_for immediately; never wait 90 seconds
            # for a marker a crashed React/custom block cannot publish.
            stop_page()

        page.on("pageerror", script_failed)

        def request_failed(request: Request) -> None:
            if shutting_down:
                return
            # Reports execute again while their initial filters are applied,
            # and a page reads again when its read loses its last observer.
            # An intentionally aborted query or read can be replaced; other
            # failed resources and routed refusals must not leave a usable
            # preview.
            if not policy.superseded(request.method, request.url, request.failure):
                policy.block(request.url)
            if policy.blocked or policy.last_failure:
                stop_page()

        page.on("requestfailed", request_failed)
        if console is not None:

            def logged(message: Any) -> None:
                kept = len(console) + len(pending)
                if message.type != "error" or kept >= CONSOLE_MAX_MESSAGES:
                    return
                line = console_line(str(message.text))
                if (
                    app is not None
                    and main_console is not None
                    and not message.args
                    and line.startswith("Failed to load resource")
                ):
                    # The browser's own words, which no script can log: a call
                    # always has an argument. A drawing's frame loads only images
                    # and fonts, so a failure there informs as the app's do.
                    main_console.append(line)
                elif proof is None:
                    console.append(line)
                else:
                    # Sorted when the shot ends, once the session has caught up.
                    pending.append((line, message.timestamp))

            page.on("console", logged)
        try:
            response = page.goto(
                # The specimen's pages (K7): the kit sheet with its theme alone,
                # and the sign-in page at its public address, as anyone opens
                # it, read from the api by the public origin's rewrite. A
                # report or page preview opens at its public address too, so
                # it is drawn under the policy production serves (K2).
                api + "/kit-preview?" + urlencode({"theme": theme})
                if kind == "kit"
                else policy.public + "/sign-in"
                if kind == "sign_in"
                else policy.public + "/"
                if app is not None
                else (policy.public or api)
                + page_address(kind, path, theme, output_format, filters, block, width),
                timeout=remaining(60000),
                # A read the app is not answered would hold up its load event.
                wait_until="load" if app is None else "domcontentloaded",
            )
            if response is None or response.status != 200:
                raise ValueError("preview_host_refused")
            if app is not None:
                app.draw(page, remaining)
            elif kind == "sign_in":
                # The api's page runs no script; it is drawn once it and its
                # fonts have loaded.
                page.wait_for_load_state("load", timeout=remaining(60000))
                wait_for_fonts(page, remaining(30000))
            else:
                drawn = kind in {"page", "kit"}
                marker = (
                    page.locator("body[data-page-settled]")
                    if drawn
                    else page.frame_locator("iframe").locator(
                        "body[data-report-settled]"
                    )
                )
                try:
                    with (
                        expose_page_drawings(page) if kind == "page" else nullcontext()
                    ):
                        marker.wait_for(timeout=remaining(90000))
                except BrowserTimeout:
                    # Out of time: fail naming the blocks still loading, if any
                    # are. A page that cannot answer in time keeps the timeout.
                    found: tuple[int, tuple[str, ...]] = (0, ())
                    if kind == "page" and not page.is_closed():
                        with suppress(BrowserError, ValueError):
                            found = loading_blocks(page, remaining(5000))
                    if found[0] > 0:
                        raise BlockNotDrawnError(found[1]) from None
                    raise
                if (
                    marker.get_attribute(
                        "data-page-settled" if drawn else "data-report-settled",
                        timeout=remaining(30000),
                    )
                    != "passed"
                ):
                    raise ValueError(policy.last_failure or "preview_query_failed")
            if output_format == "pptx":
                from metrics_book_runner.page_powerpoint import (
                    capture_powerpoint,
                )

                refuse_still_loading()
                try:
                    png = capture_powerpoint(page, filters)
                except ValueError as error:
                    if str(error) == "too_large":
                        raise ValueError("preview_output_too_large") from None
                    raise
            elif output_format == "pdf":
                size = page.locator("[data-statement-size]").first
                paper = (
                    size.get_attribute("data-statement-size") if size.count() else "a4"
                )
                refuse_still_loading()
                png = page.pdf(
                    format="Letter" if paper == "letter" else "A4",
                    print_background=True,
                    prefer_css_page_size=True,
                )
            elif block is not None:
                refuse_still_loading()
                # The page's own frame around the block, which has its margin.
                element = page.locator(
                    f'[data-picture-frame]:has([data-block-id="{block}"])'
                )
                if element.count() != 1:
                    raise ValueError("preview_did_not_settle")
                # Refused by its size, before Chromium draws it.
                box = element.bounding_box(timeout=remaining(5000))
                if box is None:
                    raise ValueError("preview_did_not_settle")
                most_wide, most_tall = BLOCK_PNG_MAX_SIZE
                if 2 * box["width"] > most_wide or 2 * box["height"] > most_tall:
                    raise ValueError("preview_output_too_large")
                png = element.screenshot(
                    type="png",
                    animations="disabled",
                    scale="device",
                    timeout=remaining(30000),
                )
            else:
                refuse_still_loading()
                png = page.screenshot(
                    type="png", animations="disabled", timeout=remaining(30000)
                )
                if after_settle is not None:
                    after_settle(page)
        except Exception as error:
            if policy.last_failure:
                raise policy.failure() from None
            if policy.blocked:
                raise BlockedRequestError(policy.blocked[0], api, assets) from None
            if failed:
                raise ValueError("preview_script_failed") from None
            if isinstance(error, BrowserTimeout):
                raise ValueError("preview_timeout") from None
            if isinstance(error, ValueError) and str(error) in FAILURE_CODES:
                raise
            raise ValueError("preview_did_not_settle") from None
        if policy.last_failure:
            raise policy.failure()
        if policy.blocked:
            raise BlockedRequestError(policy.blocked[0], api, assets)
        if failed:
            raise ValueError("preview_script_failed")
        checked_output(png, output_format, viewport, block=block)
        return png

    finally:
        shutting_down = True
        if proof is not None and console is not None and main_console is not None:
            proof.settled()
            for line, stamp in pending:
                (main_console if proof.is_main(stamp) else console).append(line)
        try:
            context.close()
        except Exception:
            # Never reuse the browser if a context could not be isolated.
            browser.close()
            raise


def frame_length(header: bytes | bytearray, limit: int = OUTPUT_MAX_BYTES) -> int:
    size = int.from_bytes(header, "big")
    if size > limit:
        raise ValueError("preview_output_too_large")
    if size == 0:
        raise ValueError("preview_render_failed")
    return size


def frame_result(
    output: bytes,
    token: str,
    api: str,
    assets: Path,
    output_format: str = "png",
    block: str | None = None,
) -> bytes | Exception:
    if (
        (output_format == "png" and output.startswith(b"\x89PNG\r\n\x1a\n"))
        or (output_format == "pdf" and output.startswith(b"%PDF-"))
        or (output_format == "pptx" and output.startswith(b"PK"))
    ):
        checked_output(output, output_format, block=block)
        return output
    # The child is untrusted. Redact its token before hashing a blocked URL.
    try:
        message = json.loads(output)
    except (ValueError, RecursionError):
        raise ValueError("preview_render_failed") from None
    if isinstance(message, dict) and isinstance(message.get("blocked_url"), str):
        return BlockedRequestError(
            message["blocked_url"].replace(token, "[redacted]"), api, assets
        )
    if isinstance(message, dict) and message.get("code") == "preview_block_not_drawn":
        # Only names of the fixed shape cross into the detail.
        return BlockNotDrawnError(message.get("blocks"))
    if (
        isinstance(message, dict)
        and isinstance(message.get("code"), str)
        and message["code"] in FAILURE_CODES
    ):
        # Only a cause built wholly from the allowlists crosses into the detail.
        cause = checked_cause(message.get("cause"))
        if cause is not None:
            return PreviewFailureError(message["code"], message["cause"])
        return ValueError(message["code"])
    raise ValueError("preview_render_failed")


def child_diagnostic(error: Exception) -> dict[str, object]:
    """What the render child tells the worker about a failed render."""
    if isinstance(error, BlockedRequestError):
        return {"blocked_url": error.url}
    if isinstance(error, BlockNotDrawnError):
        return {"code": failure_code(error), "blocks": list(error.blocks)}
    if isinstance(error, PreviewFailureError) and checked_cause(error.cause):
        return {"code": failure_code(error), "cause": error.cause}
    return {"code": failure_code(error)}


def render_child(
    api: str,
    token: str,
    path: str,
    theme: str,
    assets: Path,
    *,
    datasets: tuple[str, ...] = (),
    kind: str = "report",
    output_format: str = "png",
    filters: dict[str, object] | None = None,
    alert_rules: tuple[str, ...] | None = None,
    timeout_seconds: float = TIMEOUT_SECONDS,
    block: str | None = None,
    width: int | None = None,
    window_width: int | None = None,
) -> bytes:
    with closing(
        child_results(
            api,
            token,
            path,
            theme,
            assets,
            datasets=datasets,
            kind=kind,
            output_format=output_format,
            filters=filters,
            alert_rules=alert_rules,
            timeout_seconds=min(TIMEOUT_SECONDS, timeout_seconds),
            block=block,
            width=width,
            window_width=window_width,
        )
    ) as results:
        result = next(results)
    if isinstance(result, Exception):
        raise result
    return result


def render_batch_child(
    api: str,
    token: str,
    targets: list[dict[str, Any]],
    assets: Path,
    *,
    timeout_seconds: float,
) -> Generator[bytes | Exception]:
    if targets:
        yield from child_results(
            api, token, "", "", assets, targets=targets, timeout_seconds=timeout_seconds
        )


def child_results(
    api: str,
    token: str,
    path: str,
    theme: str,
    assets: Path,
    *,
    datasets: tuple[str, ...] = (),
    kind: str = "report",
    output_format: str = "png",
    filters: dict[str, object] | None = None,
    alert_rules: tuple[str, ...] | None = None,
    timeout_seconds: float = TIMEOUT_SECONDS,
    targets: list[dict[str, Any]] | None = None,
    module: str = __name__,
    parse: Callable[[bytes], bytes | Exception] | None = None,
    frame_max: int = OUTPUT_MAX_BYTES,
    block: str | None = None,
    width: int | None = None,
    window_width: int | None = None,
) -> Generator[bytes | Exception]:
    # module and parse let the kit render (jobs/kit_preview) run its own child
    # through this same identity, deadline and framing; parse checks its frames.
    deadline = time.monotonic() + timeout_seconds
    refuse_after_failure()
    enable_subreaper()
    existing = descendant_ids(set())
    # The dedicated uid owns this directory. The worker can drop to it to clean
    # crash leftovers, without granting the renderer access to worker files.
    environment = {"PATH": os.defpath, "PYTHONDONTWRITEBYTECODE": "1"}
    for name in ("PLAYWRIGHT_BROWSERS_PATH", "LANG"):
        if value := os.environ.get(name):
            environment[name] = value
    prepared = subprocess.run(
        render_command(
            [
                sys.executable,
                "-I",
                "-c",
                "import tempfile; print(tempfile.mkdtemp(prefix='mb-preview-'))",
            ]
        ),
        env=environment,
        capture_output=True,
        check=True,
        timeout=5,
    )
    directory = prepared.stdout.decode().strip()
    environment.update(HOME=directory, TMPDIR=directory)
    page_deadline = min(deadline, time.monotonic() + TIMEOUT_SECONDS)
    payload = json.dumps(
        {
            "api": api,
            "token": token,
            "path": path,
            "theme": theme,
            "assets": str(assets),
            "datasets": datasets,
            "kind": kind,
            "output_format": output_format,
            "filters": filters,
            "alert_rules": alert_rules,
            **({"targets": targets} if targets is not None else {}),
            **({"block": block} if block is not None else {}),
            **({"width": width} if width is not None else {}),
            **({"window_width": window_width} if window_width is not None else {}),
        }
    ).encode()
    output_limit = (
        PPTX_MAX_BYTES
        if output_format == "pptx"
        else PDF_MAX_BYTES
        if output_format == "pdf"
        else BLOCK_PNG_MAX_BYTES
        if block is not None
        else OUTPUT_MAX_BYTES
    )
    output = bytearray()
    if targets is not None:
        payload += b"\n"
    final_result: bytes | Exception = ValueError("preview_render_failed")
    try:
        child = subprocess.Popen(
            render_command([sys.executable, "-I", "-m", module]),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=environment,
            start_new_session=True,
            bufsize=0,
        )
        assert child.stdin is not None and child.stdout is not None
        try:
            os.set_blocking(child.stdin.fileno(), False)
            sent = 0
            ended = False
            received = 0
            frame_size: int | None = None
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdin, selectors.EVENT_WRITE)
                selector.register(child.stdout, selectors.EVENT_READ)
                while not ended:
                    if time.monotonic() >= page_deadline:
                        raise ValueError("preview_timeout")
                    for ready, _events in selector.select(0.05):
                        if ready.fileobj is child.stdin:
                            sent += os.write(
                                child.stdin.fileno(), payload[sent : sent + 65536]
                            )
                            if sent == len(payload):
                                selector.unregister(child.stdin)
                                if targets is None:
                                    child.stdin.close()
                        else:
                            chunk = os.read(
                                child.stdout.fileno(),
                                min(
                                    65536,
                                    (frame_size if frame_size is not None else 4)
                                    - len(output),
                                )
                                if targets is not None
                                else min(65536, output_limit + 1 - len(output)),
                            )
                            if not chunk:
                                ended = True
                                break
                            output.extend(chunk)
                            if len(output) > output_limit:
                                raise ValueError("preview_output_too_large")
                            if targets is not None:
                                while True:
                                    if frame_size is None:
                                        if len(output) < 4:
                                            break
                                        frame_size = frame_length(output[:4], frame_max)
                                        del output[:4]
                                        if received >= len(targets):
                                            raise ValueError("preview_render_failed")
                                    if len(output) < frame_size:
                                        break
                                    result = (
                                        parse(bytes(output[:frame_size]))
                                        if parse is not None
                                        else frame_result(
                                            bytes(output[:frame_size]),
                                            token,
                                            api,
                                            assets,
                                        )
                                    )
                                    del output[:frame_size]
                                    frame_size = None
                                    received += 1
                                    if received == len(targets):
                                        final_result = result
                                    else:
                                        yield result
                                        # Wait for the next page's worker checks.
                                        page_deadline = min(
                                            deadline, time.monotonic() + TIMEOUT_SECONDS
                                        )
                                        payload, sent = b"\n", 0
                                        selector.register(
                                            child.stdin, selectors.EVENT_WRITE
                                        )

            if targets is not None and (
                output or frame_size is not None or received != len(targets)
            ):
                raise ValueError("preview_render_failed")
            remaining = page_deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError("preview_timeout")
            try:
                code = child.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                raise ValueError("preview_timeout") from None
        finally:
            try:
                reaped = stop_descendants(existing, child.pid, child.poll() is not None)
                if reaped is not None:
                    child.returncode = reaped[0]
            finally:
                child.stdin.close()
                child.stdout.close()
    finally:
        subprocess.run(
            render_command(
                [sys.executable, "-I", "-m", "metrics_book_runner.preview_cleanup"]
            ),
            input=directory.encode(),
            env={"PATH": os.defpath},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=5,
        )
    if targets is not None:
        if code != 0:
            raise ValueError("preview_render_failed")
        yield final_result
    else:
        result = frame_result(bytes(output), token, api, assets, output_format, block)
        if code != 0 and isinstance(result, bytes):
            raise ValueError("preview_render_failed")
        yield result


def exchange_export_grant(api: str, grant: str) -> str:
    with httpx.Client(timeout=15, follow_redirects=False, trust_env=False) as client:
        response = client.post(
            api + "/api/v1/page-export-render/exchange",
            headers={"authorization": "Bearer " + grant},
        )
        if response.status_code != 200:
            raise ValueError("preview_token_refused")
        token = response.json().get("access_token")
        if not isinstance(token, str) or not token.startswith("mb_pr_"):
            raise ValueError("preview_token_refused")
        return token


def confirm_api_sha(api: str, expected: str, *, wait_seconds: float = 300) -> None:
    deadline = time.monotonic() + wait_seconds
    with httpx.Client(timeout=15, follow_redirects=False, trust_env=False) as client:
        while True:
            try:
                response = client.get(api + "/health")
            except httpx.TransportError:
                response = None
            if response is not None:
                if response.headers.get("content-type", "").startswith(
                    "application/json"
                ):
                    answer = response.json()
                    if "git_sha" in answer and answer["git_sha"] != expected:
                        raise ValueError("preview_api_sha_mismatch")
                if response.status_code == 200:
                    if response.json()["git_sha"] != expected:
                        raise ValueError("preview_api_sha_mismatch")
                    return
                if response.status_code not in (429, 500, 502, 503, 504):
                    raise ValueError("preview_api_unavailable")
            if time.monotonic() >= deadline:
                raise ValueError("preview_api_unavailable")
            time.sleep(0.5)


def run(context: JobContext) -> None:
    if not context.project.stack.report_previews:
        return
    started = datetime.now(UTC)
    start = time.monotonic()
    status: Finished = "passed"
    completed: list[tuple[str, str]] = []
    completed_pages: list[tuple[str, str]] = []
    children = ExitStack()
    try:
        reports = report_catalog(context.project.root)
        if (context.project.root / "pages").is_dir():
            accounts = parse_yaml(
                "access/service_accounts.yml",
                (context.project.root / "access/service_accounts.yml").read_text(),
            )
            roles = next(
                (
                    account["roles"]
                    for account in accounts
                    if account["name"] == ACCOUNT
                ),
                None,
            )
            if roles is None:
                raise PreviewRefusalError(
                    code="preview_account_missing",
                    field="access/service_accounts.yml",
                    value=ACCOUNT,
                    rule=f"Pages render as the declared {ACCOUNT} service account.",
                    suggestion=(
                        f"Declare {ACCOUNT} in access/service_accounts.yml with"
                        " roles [viewer] and credential_kinds [key_pair], then have"
                        f" a person run mb sa keygen {ACCOUNT} and set"
                        " REPORT_PREVIEW_PRIVATE_JWK for jobs; or set"
                        " reports: {previews: false} in stack.yml."
                    ),
                )
            reports += page_targets(
                json.loads(page_catalog_json(context.project.root)),
                roles,
                guide_reads(context.project.root),
            )
        if not reports:
            with context.connection.transaction():
                context.connection.execute("delete from report_preview")
                context.connection.execute("delete from page_preview")
            return
        api = os.environ["REPORT_PREVIEW_API_URL"].rstrip("/")
        public = os.environ["PUBLIC_BASE_URL"].rstrip("/")
        location = urlsplit(os.environ["REPORT_PREVIEW_ASSETS_URI"])
        if (
            location.scheme != "file"
            or location.netloc
            or location.query
            or location.fragment
        ):
            raise ValueError("preview_assets_uri")
        assets = Path(unquote(location.path))
        if "REPORT_PREVIEW_PRIVATE_JWK" not in os.environ:
            raise ValueError("preview_key_missing")
        key = parse_private_jwk(json.loads(os.environ["REPORT_PREVIEW_PRIVATE_JWK"]))
        # Published data remains valid even if an optional preview later fails.
        served = context.connection.execute(
            "select git_sha from run where id=%s and status in ('running','passed')",
            (context.run_id,),
        ).fetchone()
        if served != (context.git_sha,):
            raise ValueError("preview_run_not_publishable")
        tokens: dict[str, tuple[str, float]] = {}
        # Each page's path and filters for a role, or why it has no picture.
        samples: dict[tuple[str, str], tuple[str, dict[str, Any]] | str] = {}
        deadline = start + TOTAL_TIMEOUT_SECONDS
        grouped: dict[str, list[tuple[dict[str, Any], str, list[str]]]] = {}
        for entry in reports:
            alert_rules = entry.get("alert_rules", [])
            if not isinstance(alert_rules, list) or not all(
                isinstance(rule, str) for rule in alert_rules
            ):
                raise ValueError("preview_dataset_undeclared")
            if not isinstance(entry["audience"], list):
                raise ValueError("preview_audience_missing")
            if not isinstance(entry["datasets"], list):
                raise ValueError("preview_dataset_undeclared")
            if entry.get("kind") == "page" and not entry["audience"]:
                context.record_step(
                    "page_preview",
                    "preview",
                    started_at=datetime.now(UTC),
                    wall_ms=0,
                    status="skipped",
                    detail={"page": entry["path"], "code": "preview_no_audience_role"},
                )
            for role in entry["audience"]:
                grouped.setdefault(str(role), []).extend(
                    (entry, theme, alert_rules)
                    for theme in modes_of(context.project.stack.brand)
                )
        for role, targets in grouped.items():
            children.close()
            results: Generator[bytes | Exception] | None = None
            sample_errors: dict[tuple[str, str], Exception] = {}
            for index, (entry, theme, alert_rules) in enumerate(targets):
                path = str(entry["path"])
                is_page = entry.get("kind") == "page"
                if time.monotonic() >= deadline:
                    raise ValueError("preview_budget_exhausted")
                at, tick = datetime.now(UTC), time.monotonic()
                detail: dict[str, object] = {
                    "page" if is_page else "report": path,
                    "role": role,
                    "theme": theme,
                }
                step_status = "passed"
                consumed = False
                sample_key = (path, str(role))
                try:
                    confirm_api_sha(
                        api,
                        context.git_sha,
                        wait_seconds=min(300, max(0, deadline - time.monotonic())),
                    )
                    cached = tokens.get(str(role))
                    if (
                        cached is None
                        or cached[1] <= time.monotonic()
                        or (is_page and alert_rules)
                    ):
                        children.close()
                        results = None
                        token = token_for(api, public, key, str(role))
                        tokens[str(role)] = (
                            token,
                            time.monotonic() + TOKEN_REUSE_SECONDS,
                        )
                    else:
                        token = cached[0]
                    if is_page and sample_key not in samples:
                        try:
                            samples[sample_key] = page_sample(
                                api,
                                token,
                                entry,
                                deadline=deadline,
                            )
                        except ValueError as error:
                            if str(error) not in NOTHING_TO_DRAW:
                                raise
                            samples[sample_key] = str(error)
                    if sample_key in sample_errors:
                        raise sample_errors[sample_key]
                    skipped = samples[sample_key] if is_page else None
                    if isinstance(skipped, str):
                        with context.connection.transaction():
                            context.connection.execute(
                                """delete from page_preview
                                where page_path=%s and role=%s""",
                                (path, role),
                            )
                        context.record_step(
                            "page_preview",
                            "preview",
                            started_at=at,
                            wall_ms=int((time.monotonic() - tick) * 1000),
                            status="skipped",
                            detail={**detail, "code": skipped},
                        )
                        continue
                    if results is None:
                        batch: list[dict[str, Any]] = []
                        for later, mode, later_rules in targets[index:]:
                            if batch and later_rules:
                                break
                            later_key = (str(later["path"]), role)
                            later_page = later.get("kind") == "page"
                            if later_page and later_key not in samples:
                                try:
                                    samples[later_key] = page_sample(
                                        api, token, later, deadline=deadline
                                    )
                                except Exception as error:
                                    samples[later_key] = str(error)
                                    if str(error) not in NOTHING_TO_DRAW:
                                        sample_errors[later_key] = error
                            sample = (
                                samples[later_key]
                                if later_page
                                else (str(later["path"]), {})
                            )
                            if not isinstance(sample, str):
                                batch.append(
                                    {
                                        "path": sample[0],
                                        "filters": sample[1],
                                        "theme": mode,
                                        "datasets": read_datasets(later),
                                        "kind": later.get("kind", "report"),
                                        "alert_rules": later_rules,
                                        "public": public,
                                    }
                                )
                        results = children.enter_context(
                            closing(
                                render_batch_child(
                                    api,
                                    token,
                                    batch,
                                    assets,
                                    timeout_seconds=deadline - time.monotonic(),
                                )
                            )
                        )
                    png = next(results)
                    consumed = True
                    if isinstance(png, Exception):
                        raise png
                    confirm_api_sha(
                        api,
                        context.git_sha,
                        wait_seconds=min(300, max(0, deadline - time.monotonic())),
                    )
                    with context.connection.transaction():
                        saved = context.connection.execute(
                            (
                                """insert into page_preview
                            (page_path, role, theme, png, sha256,
                            rendered_at, run_id, catalog_datasets)
                            select %s,%s,%s,%s,%s,now(),%s,array(
                              select name from unnest(catalog_datasets) name
                              where name not like 'alert:%%'
                                or split_part(name,':',2)=any(%s::text[])
                            ) || %s::text[]
                            from page_preview_catalog_scope where token_digest=%s
                            and not exists (
                              select from unnest(%s::text[]) rule
                              where not exists (
                                select from unnest(catalog_datasets) seen
                                where split_part(seen,':',1)='alert'
                                  and split_part(seen,':',2)=rule
                              )
                            )
                            on conflict (page_path,role,theme) do update set
                            png=excluded.png, sha256=excluded.sha256,
                            catalog_datasets=excluded.catalog_datasets,
                            rendered_at=excluded.rendered_at,
                            run_id=excluded.run_id"""
                                if is_page
                                else """insert into report_preview
                            (report_path, role, theme, png, sha256,
                             rendered_at, run_id)
                            values (%s,%s,%s,%s,%s,now(),%s)
                            on conflict (report_path,role,theme) do update set
                            png=excluded.png, sha256=excluded.sha256,
                            rendered_at=excluded.rendered_at,
                            run_id=excluded.run_id"""
                            ),
                            (
                                path,
                                role,
                                theme,
                                png,
                                hashlib.sha256(png).hexdigest(),
                                context.run_id,
                                *(
                                    (
                                        alert_rules,
                                        [
                                            "scope:page-alerts-v1",
                                            *(
                                                f"planned-alert:{name}"
                                                for name in alert_rules
                                            ),
                                        ],
                                        hashlib.sha256(token.encode()).digest(),
                                        alert_rules,
                                    )
                                    if is_page
                                    else ()
                                ),
                            ),
                        )
                        if is_page and saved.rowcount != 1:
                            raise ValueError("preview_catalog_scope_missing")
                    detail["bytes"] = len(png)
                except Exception as error:
                    status = step_status = "failed"
                    detail["code"] = failure_code(error)
                    if (
                        results is not None
                        and not consumed
                        and sample_key not in sample_errors
                    ):
                        children.close()
                        # Refuse later pages without reusing a frame.
                        results.close()
                    if isinstance(error, BlockedRequestError):
                        detail["code"] = "preview_request_blocked"
                        detail["url"] = safe_url(error.url, api, assets)
                    elif isinstance(error, BlockNotDrawnError):
                        detail.update(block_not_drawn(error))
                    elif isinstance(error, PreviewFailureError):
                        # Which request failed the page, from the allowlists.
                        cause = checked_cause(error.cause)
                        if cause is not None:
                            detail["cause"] = cause
                context.record_step(
                    "page_preview" if is_page else "report_preview",
                    "preview",
                    started_at=at,
                    wall_ms=int((time.monotonic() - tick) * 1000),
                    status=step_status,
                    detail=detail,
                )
                (completed_pages if is_page else completed).append((path, str(role)))
        children.close()
        if status == "passed":
            with context.connection.transaction():
                context.connection.execute(
                    """delete from report_preview p where not exists
                    (select 1 from unnest(%s::text[],%s::text[]) as live(path,role)
                    where live.path=p.report_path and live.role=p.role)""",
                    ([p for p, r in completed], [r for p, r in completed]),
                )
                context.connection.execute(
                    """delete from page_preview p where not exists
                    (select 1 from unnest(%s::text[],%s::text[]) as live(path,role)
                    where live.path=p.page_path and live.role=p.role)""",
                    ([p for p, r in completed_pages], [r for p, r in completed_pages]),
                )
    except BaseException as error:
        status = "failed"
        context.record_step(
            "report_previews",
            "preview",
            started_at=started,
            wall_ms=int((time.monotonic() - start) * 1000),
            status="failed",
            detail=error.detail()
            if isinstance(error, PreviewRefusalError)
            else {
                "code": "preview_budget_exhausted"
                if isinstance(error, ValueError)
                and str(error) == "preview_budget_exhausted"
                else failure_code(error)
            },
        )
        if not isinstance(error, Exception):
            raise
    finally:
        children.close()
        report(
            Outcome(
                "report_previews",
                context.run_id,
                status,
                started,
                datetime.now(UTC),
                None,
            ),
            os.environ,
        )


if __name__ == "__main__":
    data: dict[str, Any] = {}
    try:
        data = json.loads(sys.stdin.buffer.readline())
        if "targets" in data:
            with closing(
                render_targets(
                    data["api"], data["token"], data["targets"], Path(data["assets"])
                )
            ) as outputs:
                for index, output in enumerate(outputs):
                    sys.stdout.buffer.write(len(output).to_bytes(4, "big") + output)
                    sys.stdout.buffer.flush()
                    if (
                        index < len(data["targets"]) - 1
                        and sys.stdin.buffer.read(1) != b"\n"
                    ):
                        raise ValueError("preview_render_failed")
            sys.exit(0)
        sys.stdout.buffer.write(
            render(
                data["api"],
                data["token"],
                data["path"],
                data["theme"],
                Path(data["assets"]),
                tuple(data["datasets"]),
                data.get("kind", "report"),
                data.get("output_format", "png"),
                data.get("filters"),
                tuple(data["alert_rules"])
                if data.get("alert_rules") is not None
                else None,
                # Positional, as every argument here: the child's public
                # origin stays empty, and then the picture's block, its width
                # and its reader's window.
                "",
                data.get("block"),
                data.get("width"),
                data.get("window_width"),
            )
        )
    except Exception as error:
        # This pipe is private to render_child; only the worker emits diagnostics.
        message = json.dumps(child_diagnostic(error))
        if isinstance(data, dict) and "targets" in data:
            output = message.encode()
            sys.stdout.buffer.write(len(output).to_bytes(4, "big") + output)
        else:
            sys.stdout.write(message)
        sys.exit(1)
