"""A previous step cannot block the next unbounded step with a spill FIFO."""

import os
import shutil
from pathlib import Path

import pytest
from jobs.jobs_support import FIXTURE, steps

from metrics_book_runner.catalog.dbt import generate_artifacts
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import load, transform
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


@pytest.mark.parametrize("operation", ["load", "build", "docs"])
def test_spill_fifo_refuses_the_next_unbounded_step(
    context: JobContext, tmp_path: Path, operation: str
) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    context = JobContext(
        connection=context.connection,
        run_id=context.run_id,
        project=context.project,
        warehouse=warehouse,
        git_sha=context.git_sha,
        args={},
        secret_values=context.secret_values,
    )
    warehouse.marts.mkdir()
    temporary = Path(f"{warehouse.build_path}.tmp")
    temporary.mkdir()
    os.mkfifo(temporary / "duckdb_temp_storage_DEFAULT-0.tmp")
    shutil.copytree(FIXTURE, context.project.root / "transform")
    package = context.project.root / "pipelines" / "probe"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text(
        "import dlt\n"
        "@dlt.resource\n"
        "def items():\n    yield {'id': 1}\n"
        "@dlt.source\n"
        "def source():\n    return items()\n"
    )
    with pytest.raises(WarehouseError, match="build_file_unsafe"):
        if operation == "load":
            load.run(context)
        elif operation == "build":
            transform.run(context)
        else:
            output = tmp_path / "artifacts"
            output.mkdir()
            generate_artifacts(context, output)
    assert steps(context.run_id) == []
