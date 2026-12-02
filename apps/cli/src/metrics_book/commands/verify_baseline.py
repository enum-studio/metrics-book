import time
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.verify import readonly_client
from metrics_book.verify.baseline import (
    DEFAULT_PATH,
    capture,
    check_destination,
    usable,
    write,
)


@refusing("verify-baseline", (*codes.REMOTE_CODES, codes.VERIFY_BASELINE_UNREADABLE))
def command(
    out: Annotated[
        Path, typer.Option(help="New private baseline file, never overwritten.")
    ] = DEFAULT_PATH,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Capture every authorized metric's closed months before merging.

    Use MB_API_KEY from a person's agent_readonly account, bound with MB_URL.
    The file holds business numbers: it is written 0600 inside
    .metrics_book/state/ unless --out says otherwise, and never into a path git
    would commit. Reading takes about two seconds per metric.
    Example: mb verify-baseline --json
    """
    client, principal = readonly_client(url)
    check_destination(out)
    started = time.monotonic()
    baseline = capture(
        client, principal, progress=lambda message: typer.echo(message, err=True)
    )
    seconds = round(time.monotonic() - started)
    details: dict[str, object] = {
        "metrics": {name: len(m.points) for name, m in baseline.metrics.items()},
        "no_series": list(baseline.no_series),
        "unanswered": list(baseline.unanswered),
        "seconds": seconds,
        "path": str(out),
    }
    usable(baseline)
    if not dry_run:
        write(baseline, out)
    emit(
        "verify-baseline",
        Result(changed=() if dry_run else (str(out),), details=details),
        json_output=json_output,
        text=f"Captured {len(baseline.metrics)} metrics in {seconds} seconds.",
    )
