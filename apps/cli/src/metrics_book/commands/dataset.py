from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import refusing
from metrics_book.remote.catalog_display import dataset_text, emit_detail
from metrics_book.remote.options import JsonOption, UrlOption


@refusing("dataset", codes.REMOTE_CODES)
def command(
    name: Annotated[
        str,
        typer.Argument(help="Catalog name, id or alias, passed verbatim to the API."),
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one authorized dataset from the deployment.

    Example: mb dataset sales --url https://metrics.example.com --json
    """
    emit_detail("dataset", "get_dataset", name, url, json_output, dataset_text)
