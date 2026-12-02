from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import refusing
from metrics_book.remote.catalog_display import emit_detail, term_text
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("term", codes.REMOTE_CODES)
def command(
    name: Annotated[
        str,
        typer.Argument(help="Catalog name, id or alias, passed verbatim to the API."),
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one authorized term from the deployment.

    Example: mb term Cohort --url https://metrics.example.com --json
    """
    emit_detail("term", "get_term", name, url, json_output, term_text)
