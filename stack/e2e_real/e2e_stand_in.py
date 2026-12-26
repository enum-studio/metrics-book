"""A stand-in for the BigQuery account, so that the whole scenario runs on a laptop
without one: the folder of cloud_build_support, filled by dbt itself.

`dbt build` is the project's own build on DuckDB (e2e_stand_in_dbt), started from the
marts the core copied, and dlt loads into the same DuckDB file (e2e_stand_in_load). So
the models, their tests and the changes between runs are real. What is not is BigQuery:
its SQL, its types, its partition records, its copy jobs and its bill."""

import json
import sys
import textwrap
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest
from cloud_build_dbt import read_table
from cloud_build_support import INSTALLATION, LocalCloud, LocalCloudBuild
from e2e_compare import Rows
from e2e_scenario import Stack, table_in
from e2e_stand_in_load import FILE
from google.api_core.exceptions import BadRequest
from marts_copy_support import child_script

from metrics_book_runner.context import JobContext, StepResult
from metrics_book_runner.jobs import load, transform
from metrics_book_runner.warehouses import marts_copy

HERE = Path(__file__).parent
DBT = """#!{python}
import sys
from pathlib import Path

sys.path[:0] = {paths!r}
from e2e_stand_in_dbt import build

raise SystemExit(build(Path({cloud!r}), sys.argv[1:]))
"""


class StandInContext(JobContext):
    """A runner whose dlt child loads into the stand-in's file."""

    cloud: Path

    def _run_step(
        self, name: str, kind: str, argv: Sequence[str], *arguments: Any
    ) -> StepResult:
        if list(argv[1:3]) == ["-m", load.MODULE]:
            script = str(HERE / "e2e_stand_in_load.py")
            argv = [argv[0], script, str(self.cloud), *argv[3:]]
        return super()._run_step(name, kind, argv, *arguments)


class StandInCloud(LocalCloud):
    """The account beside the core, as e2e_account.Account has it for a real one."""

    installation = INSTALLATION

    def datasets(self) -> set[str]:
        return set(self.list_datasets())

    def tables(self, dataset: str) -> set[str]:
        return set(self.table_names(dataset))

    def rows(self, dataset: str, name: str) -> Any:
        if dataset.startswith("raw_"):
            return table_in(self.folder / FILE, dataset, name)
        table = read_table(self.folder / dataset / f"{name}.arrow")
        documents = {each.name for each in table.schema if each.type == pa.json_()}
        rows = [tuple(row.values()) for row in table.to_pylist()]
        return Rows(tuple(table.column_names), rows, frozenset(documents))

    def counts(self, dataset: str, name: str) -> dict[str, int]:
        table = self.rows(dataset, name)
        return {row[0]: row[1] for row in table.rows}

    def expire(self, dataset: str, name: str, days: int) -> None:
        path = self.folder / dataset / f"{name}.arrow"
        table = read_table(path)
        oldest = date.today() - timedelta(days=days)
        rows = [
            row
            for row in table.to_pylist()
            if row["happened_on"] is None or row["happened_on"] >= oldest
        ]
        assert len(rows) < table.num_rows
        with pa.ipc.new_stream(path, table.schema) as writer:
            writer.write_table(pa.Table.from_pylist(rows, schema=table.schema))

    def add_decoy(self, name: str, labels: Mapping[str, str]) -> None:
        self.create_dataset(name, "EU", labels)

    @contextmanager
    def somebody_let_in(self, name: str) -> Iterator[None]:
        meta = self._meta(name)
        alone = meta.read_text()
        meta.write_text(json.dumps({**json.loads(alone), "owned": False}))
        try:
            yield
        finally:
            meta.write_text(alone)

    @contextmanager
    def measured(self, evidence: dict[str, Any]) -> Iterator[None]:
        yield

    def query(
        self, sql: str, parameters: Sequence[Any] = (), *, most_bytes: int
    ) -> list[tuple[Any, ...]]:
        if "INFORMATION_SCHEMA" not in sql:
            raise BadRequest(f"Query exceeded limit for bytes billed: {most_bytes}.")
        return super().query(sql, parameters, most_bytes=most_bytes)


def stand_in(stack: Stack, folder: Path, patch: pytest.MonkeyPatch) -> StandInCloud:
    """Points the stack at a new stand-in in folder."""
    cloud = StandInCloud(folder)
    tests = Path(sys.modules["cloud_build_dbt"].__file__ or "").parent
    script = folder / "dbt"
    script.write_text(
        textwrap.dedent(DBT).format(
            python=sys.executable, paths=[str(HERE), str(tests)], cloud=str(folder)
        )
    )
    script.chmod(0o755)
    patch.setattr(transform, "DBT", script)
    patch.setattr(marts_copy, "CHILD_SCRIPT", child_script(folder))
    context = type("Context", (StandInContext,), {"cloud": folder})
    patch.setattr(stack, "context_class", context)
    patch.setattr(
        stack,
        "fresh",
        lambda: LocalCloudBuild(stack.project.stack.warehouse, cloud),
    )
    return cloud
