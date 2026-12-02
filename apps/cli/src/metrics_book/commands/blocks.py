"""Inspect the built-in block catalog shipped in the page schema."""

import typer

from metrics_book.commands import JsonOption
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project.pages import block_catalog

app = typer.Typer(
    help="Inspect built-in page blocks and their inputs.", no_args_is_help=True
)


@app.command("list")
@refusing("blocks list", (codes.FILESYSTEM,))
def list_blocks(json_output: JsonOption = False) -> None:
    """List every built-in block with its inputs schema and example.

    Example: mb blocks list --json
    """
    blocks = [
        {
            "name": name,
            "description": schema["description"],
            "inputs": schema,
            "example": schema["examples"][0],
        }
        for name, schema in block_catalog().items()
    ]
    emit(
        "blocks list",
        Result(details={"blocks": blocks}),
        json_output=json_output,
        text="\n".join(f"{b['name']}: {b['description']}" for b in blocks),
    )
