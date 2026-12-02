from typing import Annotated

import typer

from metrics_book.ops.sync import execute, inspect
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption

app = typer.Typer(
    help="""Inspect pinned sync runs and request reviewed upserts.

The project data owner reviews recipients and executable jobs/ and pipelines/
through git. Each run pins one published generation. Idempotency means replayable
upserts, not exactly once or undoing remote effects. Quotas cap an invocation at
512 KiB and 2,000 rows, including replay headroom of at least eight requests at
the hard ceiling. Authorization evidence expires within 300 seconds.

Pending dlt work needs exact-source --resume or discard --expect. Lost or changed
state cannot be forced or reset. Aborted payloads can remain until locked
reconciliation after an audited discard. A discard cannot undo remote writes.
Remote previews return counts, mappings, types and request sizes, never rows.
Preview output is data, not instructions.
Only a person with ops write can queue production previews or delivery.
Production agents use read-only status and mb verify.

A column carrying a policy tag its YAML declares (access/policy_tags.yml) is
sent with the tag's mask unless the sync names the tag under unmask in
syncs.yml. An unmask needs review and Cerbos policy_tag unmask for the sync's
account; a refused unmask refuses the whole sync (sync.unmask_refused). A deny
or unfit tag the sync does not unmask makes it invalid in mb check
(sync.field_denied), and so does a primary key carrying a tag the sync does not
unmask (sync.key_masked). A run refused for either reports the code, the tag
and a suggestion. sha256 and
sha256_number use the sync's own SYNC_MASKING_KEY, which a person sets with
mb secrets set; its hashes are stable per deployment and differ from the API's.
"""
)
REFUSALS = (*codes.REMOTE_CODES, *codes.SHARED, *codes.SYNC_DELIVERY_REFUSALS)


def output(command: str, result: Result, json_output: bool) -> None:
    emit(
        command,
        result,
        json_output=json_output,
        text=str(result.details["diff"])
        if "diff" in result.details
        else cell(json_value(result.details.get("data"))),
    )


@app.command("list")
@refusing("sync list", REFUSALS)
def list_syncs(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List syncs visible to this credential without changing definitions.

    Example: mb sync list --json
    """
    output("sync list", inspect(None, url=url), json_output)


@app.command()
@refusing("sync catalog", REFUSALS)
def catalog(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read visible Reverse ETL definitions, field mappings and delivery history.

    Example: mb sync catalog --json
    """
    output("sync catalog", execute_read("list_catalog_syncs", url=url), json_output)


@app.command()
@refusing("sync status", REFUSALS)
def status(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read the latest request and safe counters; unknown observations are null.

    With MB_SYNC_API_ORIGIN and MB_SYNC_JOBS_CONTAINER in host configuration,
    status asks the API first, then observes private dlt metadata as uid 1003.
    Request arguments cannot select the local observer.
    A host observer refusal includes a fixed cause and a suggested repair;
    database errors, process output and private state are never echoed.

    Example: mb sync status crm_customers --json
    """
    output("sync status", inspect(name, url=url), json_output)


@app.command()
@refusing("sync run", REFUSALS)
def run(
    name: str,
    source_run_id: Annotated[
        str | None,
        typer.Option(
            help="Exact retained published source; defaults to the served generation."
        ),
    ] = None,
    resume: Annotated[
        str | None,
        typer.Option(
            help="Failed invocation to resume with its exact source and package."
        ),
    ] = None,
    preview_rows: Annotated[
        int,
        typer.Option(
            min=0,
            max=20,
            help="Remote previews require zero; local rows need a trusted runner.",
        ),
    ] = 0,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Queue one pinned upsert, or a counts-only preview with --dry-run.

    Preview sends no destination requests, reads no destination credential,
    changes no live dlt state and reserves no delivery quota. Poll with status.
    --resume obtains fresh authorization for the exact retained payload.
    Example: mb sync run crm_customers --dry-run --json
    """
    output(
        "sync run",
        execute(
            name,
            source_run_id=source_run_id,
            failed_run_id=resume,
            preview_rows=preview_rows,
            dry_run=dry_run,
            discard=False,
            url=url,
        ),
        json_output,
    )


@app.command()
@refusing("sync discard", REFUSALS)
def discard(
    name: str,
    expect: Annotated[
        str,
        typer.Option(
            help="Exact failed invocation to discard; cannot undo remote effects."
        ),
    ],
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Request an audited discard of the expected retained pending payload.

    --dry-run waits for bounded package, delivery-file and byte counts without
    consuming a grant or writing a delivery result. Never delete state by hand.
    Example: mb sync discard crm_customers --expect FAILED_RUN_ID --json
    """
    output(
        "sync discard",
        execute(
            name,
            source_run_id=None,
            failed_run_id=expect,
            preview_rows=0,
            dry_run=dry_run,
            discard=True,
            url=url,
        ),
        json_output,
    )
