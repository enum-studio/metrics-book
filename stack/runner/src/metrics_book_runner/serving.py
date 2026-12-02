"""mbr prepare-serving: what anfra serves, written by serve_init before anfra starts."""

from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.project import ProjectError, load_project
from metrics_book_runner.warehouses import (
    ServingRefusalError,
    WarehouseError,
    load_warehouse,
    write_image_data_sources,
)

# Where compose mounts the anfra_config volume; the project's anfra image links
# /repo/.anfra/data_sources.yml to the file serve_init writes here.
ANFRA_CONFIG = Path("/data/anfra_config")
MANIFEST = Path("transform/target/manifest.json")


def write_data_source(
    out: Annotated[
        Path, typer.Option(help="Directory for the password-free data source.")
    ],
) -> None:
    """Write anfra's password-free data source for an image build."""
    try:
        project = load_project()
        write_image_data_sources(out, project.stack.warehouse)
    except (ProjectError, WarehouseError, OSError) as error:
        typer.echo(f"mbr write-data-source: {error}", err=True)
        raise typer.Exit(code=1) from None


def prepare_serving(
    anfra_config: Annotated[
        Path, typer.Option(help="Where to write anfra's data_sources.yml.")
    ] = ANFRA_CONFIG,
) -> None:
    """Write anfra's data-source file and, on duckdb, the views it serves."""
    try:
        project = load_project()
        manifest = project.root / MANIFEST
        if not manifest.is_file():
            stop(
                f"{manifest} is missing; mb build parses it into the jobs image "
                "once transform/ has a dbt_project.yml"
            )
        warehouse = load_warehouse(project.stack.warehouse)
        warehouse.prepare_serving(manifest, anfra_config)
    except ServingRefusalError as error:
        typer.echo(str(error), err=True)
        raise typer.Exit(code=1) from None
    except (ProjectError, WarehouseError) as error:
        stop(str(error))


def stop(message: str) -> NoReturn:
    typer.echo(f"mbr prepare-serving: {message}", err=True)
    raise typer.Exit(code=2)
