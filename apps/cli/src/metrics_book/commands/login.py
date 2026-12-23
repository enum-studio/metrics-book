from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import refusing
from metrics_book.remote.device import emit_auth, perform_login
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption


@refusing("login", (*codes.REMOTE_CODES, codes.AUTH_INTERRUPTED))
def command(
    url: UrlOption = None,
    web: Annotated[
        bool,
        typer.Option(
            "--web", help="Open the verified approval page in the system browser."
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
    scopes: Annotated[
        str | None,
        typer.Option(
            "--scopes",
            "--scope",
            help=(
                "Request ops:write, access:write, secrets:read or limits:write "
                "separately, with fresh device approval. Each lasts at most one hour."
            ),
        ),
    ] = None,
) -> None:
    """Sign in with a device code, without a prompt.

    Example: mb login --url https://metrics.example.com --web --json
    """
    emit_auth(
        "login",
        perform_login(url, web=web, dry_run=dry_run, scopes=scopes),
        json_output=json_output,
    )
