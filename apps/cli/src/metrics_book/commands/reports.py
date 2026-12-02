import os
from pathlib import Path
from typing import Annotated, Literal

import typer

from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.catalog_display import emit_detail
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.contracts import json_value, operation_path, validate_request
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.query_results import csv_destination, existing_output
from metrics_book.remote.report_display import (
    definition_text,
    report_text,
    reports_text,
)

app = typer.Typer(help="List reports and read their authorized definitions.")


@app.command("list")
@refusing("reports list", (*codes.REMOTE_CODES, *codes.SHARED))
def list_reports(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List reports this credential may view, with their answers and references.

    Example: mb reports list --json

    Refusal codes: remote.* for deployment failures; auth.* for credentials;
    usage for invalid options.
    """
    result: Result = execute_read("list_reports", url=url)
    emit(
        "reports list",
        result,
        json_output=json_output,
        text="" if json_output else reports_text(json_value(result.details["data"])),
    )


@app.command()
@refusing("reports show", (*codes.REMOTE_CODES, *codes.SHARED))
def show(path: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read a report's description, visible references and UI link as text.

    PATH is relative to semantic/apps, including folders and .html.
    Example: mb reports show sales/daily.html --json

    Refusal codes: remote.not_found for hidden or missing reports; remote.* for
    deployment failures; auth.* for credentials; usage for invalid paths/options.
    """
    emit_detail(
        "reports show",
        "get_report",
        path,
        url,
        json_output,
        report_text,
        path_key="path",
    )


@app.command()
@refusing("reports definition", (*codes.REMOTE_CODES, *codes.SHARED))
def definition(
    path: str, url: UrlOption = None, json_output: JsonOption = False
) -> None:
    """Read a report's HTML as inert, escaped terminal text.

    PATH is relative to semantic/apps, including folders and .html. Text mode
    escapes and caps each line; --json gives the exact source for saving to a file.
    Definitions change in git. Links are displayed as text.
    Example: mb reports definition sales/daily.html --json

    Refusal codes: remote.not_found for hidden or missing reports; remote.* for
    deployment failures; auth.* for credentials; usage for invalid paths/options.
    """
    emit_detail(
        "reports definition",
        "get_report_definition",
        path,
        url,
        json_output,
        definition_text,
        path_key="path",
    )


@app.command()
@refusing("reports preview", (*codes.REMOTE_CODES, *codes.SHARED))
def preview(
    path: str,
    theme: Annotated[
        Literal["light", "dark"], typer.Option(help="Preview theme.")
    ] = "light",
    out: Annotated[
        Path | None,
        typer.Option(help="New PNG output path; default <report>-<theme>.png."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Download the stored preview for a role this credential holds.

    PATH is relative to semantic/apps, including folders and .html.
    Example: mb reports preview sales/daily.html --theme dark --json

    Refusal codes: remote.not_found for hidden, missing or unrendered previews;
    filesystem.error if the output exists; remote.* and auth.* for deployment
    and credential failures; usage for invalid paths or themes.
    """
    download_preview(
        "reports preview", "get_report_preview", path, theme, out, url, json_output
    )


def download_preview(
    command: str,
    operation: str,
    path: str,
    theme: str,
    out: Path | None,
    url: str | None,
    json_output: bool,
) -> None:
    parameters = {"theme": theme}
    operation_path(operation, {"path": path})
    validate_request(operation, parameters=parameters)
    output = out if out is not None else Path(f"{Path(path).stem}-{theme}.png")
    with csv_destination(output, "--out", "PNG") as target:
        client = remote_client(url)
        reply = client.download(operation, {"path": path}, target, parameters)
        target.flush()
        os.fsync(target.fileno())
        try:
            os.link(target.name, output, follow_symlinks=False)
        except FileExistsError:
            raise existing_output(output, "--out", "PNG") from None
        if not os.path.samestat(
            os.stat(output, follow_symlinks=False), os.fstat(target.fileno())
        ):
            output.unlink()
            raise existing_output(output, "--out", "PNG")
        result = Result(
            changed=(str(output),),
            details={
                "path": str(output),
                "bytes": target.tell(),
                "role": reply.report_role,
                **(
                    {"rendered_at": reply.rendered_at, "git_sha": reply.git_sha}
                    if operation == "get_page_preview"
                    else {}
                ),
            },
        )
    emit(command, result, json_output=json_output, text=str(output))
