from typing import Annotated

import typer

from metrics_book.commands import DryRunOption as DryRunOption
from metrics_book.commands import JsonOption as JsonOption

UrlOption = Annotated[
    str | None,
    typer.Option(
        "--url", help="Deployment origin; overrides MB_URL and the saved login."
    ),
]
