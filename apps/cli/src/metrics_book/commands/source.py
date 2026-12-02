import json

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.client import execute_read
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(help="Inspect published dlt sources and raw tables.")


@app.command("list")
@refusing("source list", codes.REMOTE_CODES)
def list_sources(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List visible dlt sources, resources, raw tables and load history.

    Example: mb source list --json
    """
    result = execute_read("list_catalog_sources", url=url)
    emit(
        "source list",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


@app.command()
@refusing("source preview", codes.REMOTE_CODES)
def preview(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read up to 50 cached rows from an approved raw table.

    Use the qualified table name from `mb source list`. The response includes
    its approved columns and the sample's capture time.

    Example: mb source preview raw_sample_ecommerce.orders --json
    """
    result = execute_read(
        "get_raw_table_preview", url=url, path_parameters={"name": name}
    )
    emit(
        "source preview",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )


@app.command()
@refusing("source profile", codes.REMOTE_CODES)
def profile(name: str, url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read saved column statistics for a published synthetic demo source.

    Example: mb source profile raw_sample_ecommerce.order_lines --json
    """
    result = execute_read(
        "get_raw_table_profile", url=url, path_parameters={"name": name}
    )
    emit(
        "source profile",
        result,
        json_output=json_output,
        text=json.dumps(result.details["data"], indent=2),
    )
