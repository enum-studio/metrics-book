"""A lake, a job context and a stand-in for Google's two clients, for `marts_copy`.

The step is the real one: the supervisor starts a child under `python -I`, and the
child runs marts_copy_child.main with the lake, the pinned extension and its own
environment. Only the two clients are stood in for, by the `clients` argument of
that main. No argument, setting or environment variable of a run reaches it, so the
stand-in is a script this module writes and a test points the supervisor at.

A stand-in reads Arrow files the test wrote, `<mart>.arrow` for each mart or, where
the dataset has a folder, `<dataset>/<mart>.arrow`. It writes what it saw to saw.json.
"""

import hashlib
import inspect
import json
import os
import re
import signal
import sys
import textwrap
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any, NoReturn

import pyarrow as pa
from google.cloud import bigquery
from google.cloud.bigquery.job import QueryJob
from google.cloud.bigquery.table import RowIterator

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.warehouses import lake, lake_step, marts_copy, marts_copy_child
from metrics_book_runner.warehouses.cloud_source import SourceColumn, SourceTable

SECRET_TEXT = "a-key-nobody-may-see"
CREDENTIAL = json.dumps(
    {
        "type": "service_account",
        "project_id": "example",
        "private_key": SECRET_TEXT,
        "private_key_id": "throwaway",
        "client_email": "owner@example.iam.gserviceaccount.com",
        "token_uri": "https://oauth2.googleapis.com/token",
    }
)
SOURCE = marts_copy.BigQuerySource("example", "EU", "marts__run", 10**9, 60)
MEMORY = "512MB"
PLENTY = 10**9


# The stand-in, which runs in the child.


def bound(method: Any, *args: Any, **options: Any) -> dict[str, Any]:
    """The call as the real client's method would take it, or its TypeError."""
    return dict(inspect.signature(method).bind(None, *args, **options).arguments)


class StandInJob:
    def __init__(self, stand_in: "StandIn", dataset: str, mart: str) -> None:
        self.stand_in, self.dataset, self.mart = stand_in, dataset, mart

    def result(self, **options: Any) -> "StandInJob":
        call = bound(QueryJob.result, **options)
        self.stand_in.saw["queries"][-1]["result"] = {
            "timeout": call["timeout"],
            "job_retry": call["job_retry"],
        }
        self.stand_in.write()
        return self

    def to_arrow_iterable(self, **options: Any) -> Iterator[Any]:
        assert options["bqstorage_client"] is self.stand_in.storage
        call = bound(RowIterator.to_arrow_iterable, **options)
        self.stand_in.saw["streams"] = call["max_stream_count"]
        self.stand_in.write()
        if made := self.stand_in.script.get("made_batches"):
            yield from self.made(made)
            return
        folder = self.stand_in.folder
        if (folder / self.dataset).is_dir():
            folder /= self.dataset
        file = folder / f"{self.mart}.arrow"
        with pa.ipc.open_stream(file.read_bytes()) as reader:
            for index, batch in enumerate(reader):
                if index and self.stand_in.script.get("kill") == "during":
                    os.kill(os.getpid(), signal.SIGKILL)
                yield batch
        if text := self.stand_in.script.get("stream_error"):
            raise RuntimeError(text)

    def made(self, count: int) -> Iterator[Any]:
        """Batches of 100,000 orders, made as they are asked for, and the most
        Arrow memory that was in use at any of them."""
        size, most = 100_000, 0
        for start in range(count):
            yield pa.record_batch(
                {
                    "order_id": pa.array(range(start * size, (start + 1) * size)),
                    "ordered_at": pa.array([18_262] * size, pa.int32()).cast(
                        pa.date32()
                    ),
                }
            )
            most = max(most, pa.total_allocated_bytes())
        self.stand_in.saw["most_bytes"] = most
        self.stand_in.write()


class StandIn:
    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.script = json.loads((folder / "script.json").read_text())
        self.storage = object()
        self.saw: dict[str, Any] = {
            "environment": dict(os.environ),
            "arguments": sys.orig_argv,
            "queries": [],
        }

    def write(self) -> None:
        (self.folder / "saw.json").write_text(json.dumps(self.saw))

    def clients(
        self, source: Mapping[str, Any], account: Mapping[str, str]
    ) -> tuple[Any, Any]:
        self.saw["source"] = dict(source)
        self.saw["has_credential"] = account["private_key"] == SECRET_TEXT
        self.saw["key_digest"] = key_digest(account["private_key"])
        self.write()
        if self.script.get("kill") == "before":
            os.kill(os.getpid(), signal.SIGKILL)
        return self, self.storage

    def query(self, sql: str, **options: Any) -> StandInJob:
        call = bound(bigquery.Client.query, sql, **options)
        config = call["job_config"]
        found = re.search(r"`([a-z0-9_]+)`\.`([a-z0-9_]+)`$", sql)
        assert found is not None
        dataset, mart = found.groups()
        self.saw["queries"].append(
            {
                "mart": mart,
                "sql": sql,
                "maximum_bytes_billed": config.maximum_bytes_billed,
                "job_timeout_ms": config.job_timeout_ms,
                "job_retry": call["job_retry"],
            }
        )
        self.write()
        if reason := self.script.get("query_error"):
            from google.api_core.exceptions import from_http_status

            raise from_http_status(
                self.script.get("status", 500),
                f"a row said {SECRET_TEXT}",
                errors=[{"reason": reason, "message": SECRET_TEXT}],
            )
        return StandInJob(self, dataset, mart)


def stand_in(folder: str) -> NoReturn:
    made = StandIn(Path(folder))
    if made.script.get("kill") == "after":

        def ended(descriptor: int, reply: Mapping[str, Any]) -> None:
            os.kill(os.getpid(), signal.SIGKILL)

        marts_copy_child.answer = ended
    if "reply" in made.script:
        os.write(int(sys.argv[2]), made.script["reply"].encode())
        os._exit(made.script["exit"])
    marts_copy_child.main(sys.argv[1:], clients=made.clients)


# What a test uses.


def column(name: str, kind: str, declared: str = "") -> SourceColumn:
    return SourceColumn(name, declared or kind, kind)


ORDER_COLUMNS = (column("order_id", "BIGINT"), column("ordered_at", "DATE"))


def orders(rows: int, name: str = "fct_orders", **changes: Any) -> SourceTable:
    return SourceTable(name, ORDER_COLUMNS, rows, 1000, **changes)


def order_batches(count: int, *, batches: int = 2) -> list[Any]:
    """Orders over three years, none of them in order."""
    size = count // batches
    return [
        pa.record_batch(
            {
                "order_id": pa.array(
                    range(start * size, (start + 1) * size), pa.int64()
                ),
                "ordered_at": pa.array(
                    [18_262 + (index * 577) % 1096 for index in range(size)],
                    pa.int32(),
                ).cast(pa.date32()),
            }
        )
        for start in range(batches)
    ]


def key_digest(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def child_script(folder: Path) -> Path:
    """The step's script, with the stand-in that reads folder for Google's clients."""
    script = folder / "child.py"
    script.write_text(
        textwrap.dedent(f"""
            import sys

            sys.path.insert(0, {str(Path(__file__).parent)!r})
            from marts_copy_support import stand_in

            stand_in({str(folder)!r})
        """)
    )
    return script


class CopyContext(JobContext):
    """A job context with no database: the run's locks are held and the steps it
    records are kept in a list. The child, its environment, its descriptors and its
    output are all the real context's."""

    steps: list[dict[str, Any]]

    def _confirm_locks(self, step: str) -> None:
        return

    @property
    def warehouse(self) -> Any:
        raise AssertionError("marts_copy asked the warehouse for a monitor")


class Copier:
    """One lake and one stand-in, for as many copies as a test makes."""

    def __init__(self, folder: Path, project: Project, monkeypatch: Any) -> None:
        self.folder = folder / "stand_in"
        self.folder.mkdir()
        self.settings = lake.LakeSettings(folder / "lake", 1024**3)
        self.context = CopyContext(
            connection=None,  # type: ignore[arg-type]
            run_id="run",
            project=project,
            git_sha="0" * 40,
            args={},
            secret_values=(),
        )
        self.context.steps = []
        self.reserved: list[int] = []
        monkeypatch.setattr(
            records,
            "insert_step",
            lambda connection, **step: self.context.steps.append(step),
        )
        monkeypatch.setattr(marts_copy, "CHILD_SCRIPT", child_script(self.folder))
        self.script()
        self.empty_lake()

    def script(self, **script: Any) -> None:
        """What the stand-in does beyond answering with the rows it was given."""
        (self.folder / "script.json").write_text(json.dumps(script))

    def give(self, mart: str, batches: Sequence[Any]) -> None:
        with pa.ipc.new_stream(
            self.folder / f"{mart}.arrow", batches[0].schema
        ) as writer:
            for batch in batches:
                writer.write_batch(batch)

    def empty_lake(self) -> None:
        """A lake as lake_prepare leaves one when nothing is served."""
        self.settings.data.mkdir(parents=True)
        with self.lake() as connection:
            for option, value in lake_step.SET_AT_CREATION:
                connection.execute("call lake.set_option(?, ?)", [option, value])
            connection.execute("create schema lake.marts")

    def lake(self) -> Any:
        return lake_step.attach(
            self.settings.folder, os.environ[lake.EXTENSION_DIRECTORY], MEMORY, 2
        )

    def rows(self, sql: str) -> list[tuple[Any, ...]]:
        with self.lake() as connection:
            return list(connection.execute(sql).fetchall())

    def copy(
        self,
        *tables: SourceTable,
        sorted_by: Mapping[str, tuple[str, ...]] | None = None,
        limit: int = PLENTY,
        reserve: Callable[[int], None] | None = None,
    ) -> None:
        (self.folder / "saw.json").unlink(missing_ok=True)
        marts_copy.copy_marts(
            self.context,
            settings=self.settings,
            tables=tables,
            sorted_by=sorted_by or {},
            source=SOURCE,
            credential=CREDENTIAL,
            reserve=reserve or self.reserved.append,
            max_copy_bytes=limit,
            memory_limit=MEMORY,
            threads=2,
        )

    @property
    def started(self) -> bool:
        """Whether the child got as far as making its clients."""
        return (self.folder / "saw.json").exists()

    @property
    def saw(self) -> dict[str, Any]:
        document: dict[str, Any] = json.loads((self.folder / "saw.json").read_text())
        return document
