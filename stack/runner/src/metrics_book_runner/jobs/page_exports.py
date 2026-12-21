"""Print one authorized page using the isolated preview renderer."""

import os
import time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote, urlsplit

from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.report_previews import (
    BlockNotDrawnError,
    block_not_drawn,
    checked_output,
    confirm_api_sha,
    exchange_export_grant,
    render_child,
)
from metrics_book_runner.page_powerpoint_capture import PAGE_NOT_READ


def run(context: JobContext) -> None:
    started, tick = datetime.now(UTC), time.monotonic()
    export_id = context.args["export_id"]
    if not isinstance(export_id, str):
        raise ValueError("page_export_id")
    status = "failed"
    reason = "render_failed"
    # Why the render failed, when its own code says more than the reason.
    failure: dict[str, object] = {}
    owned = False
    try:
        # The function changes pending to running and issues a grant once. Its
        # random value travels only in memory, never in a queued job or log.
        with context.connection.transaction():
            claimed = context.connection.execute(
                "select public.page_export_claim(%s)", (export_id,)
            ).fetchone()
        if claimed is None or claimed[0] is None:
            reason = "grant_expired"
            return
        owned = True
        value = claimed[0]
        api = os.environ["REPORT_PREVIEW_API_URL"].rstrip("/")
        location = urlsplit(os.environ["REPORT_PREVIEW_ASSETS_URI"])
        if (
            location.scheme != "file"
            or location.netloc
            or location.query
            or location.fragment
        ):
            raise ValueError("preview_assets_uri")
        confirm_api_sha(api, context.git_sha, wait_seconds=15)
        token = exchange_export_grant(api, value["grant"])
        output = render_child(
            api,
            token,
            value["page"],
            value["theme"],
            Path(unquote(location.path)),
            datasets=tuple(value["datasets"]),
            kind="page",
            output_format=value["format"],
            filters=value["filters"],
            # A picture's one block; every other file has none.
            block=value.get("block"),
            width=value.get("width"),
            window_width=value.get("window_width"),
        )
        checked_output(output, value["format"], block=value.get("block"))
        with context.connection.transaction():
            saved = context.connection.execute(
                "select public.page_export_finish(%s,%s)", (export_id, output)
            ).fetchone()
        if saved != (True,):
            raise ValueError("page_export_expired")
        status = "passed"
    except Exception as error:
        if isinstance(error, ValueError) and str(error) == "preview_output_too_large":
            reason = "too_large"
        if isinstance(error, BlockNotDrawnError):
            # A block still loading fails the export, named, never printed.
            failure = block_not_drawn(error)
        elif str(error) == PAGE_NOT_READ:
            failure = {"code": PAGE_NOT_READ}
        raise ValueError("page_export_failed") from None
    finally:
        if status == "failed" and (owned or reason == "grant_expired"):
            with context.connection.transaction():
                context.connection.execute(
                    "select public.page_export_fail(%s,%s)", (export_id, reason)
                )
        context.record_step(
            "page_exports",
            "preview",
            started_at=started,
            wall_ms=int((time.monotonic() - tick) * 1000),
            status=status,
            detail={
                "export_id": export_id,
                "code": reason if status == "failed" else "done",
                **failure,
            },
        )
