"""The trusted observer attaches to delivery state from a process of its own."""

import json
import subprocess
import sys
from pathlib import Path

import dlt
import pytest
from dlt.common.schema import TTableSchema
from dlt.common.typing import TDataItems

from metrics_book_runner.sync_destination import delivery_destination

ATTACH = """
import json, os, sys
os.chdir("/")
import dlt
pipeline = dlt.attach(pipeline_name=sys.argv[1], pipelines_dir=sys.argv[2])
print(json.dumps([
    pipeline.destination.destination_name,
    len(pipeline.list_completed_load_packages()),
    pipeline.has_pending_data,
]))
"""


def test_a_fresh_process_attaches_to_state_written_through_the_delivery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    delivered: list[object] = []

    def deliver(items: TDataItems, table: TTableSchema) -> None:
        delivered.extend(items)

    pipeline = dlt.pipeline(
        pipeline_name="contacts",
        pipelines_dir=str(tmp_path / "state"),
        destination=delivery_destination(deliver, 4),
    )
    pipeline.run([{"contact_id": "a"}], table_name="records")
    assert len(delivered) == 1

    state = tmp_path / "state"
    before = {path: path.read_bytes() for path in state.rglob("*") if path.is_file()}
    # The observer is a new interpreter: nothing this process decorated exists.
    attached = subprocess.run(
        [sys.executable, "-I", "-c", ATTACH, "contacts", str(tmp_path / "state")],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    assert attached.returncode == 0, attached.stderr[-2000:]
    assert json.loads(attached.stdout.splitlines()[-1]) == ["sync_delivery", 1, False]
    # Observing writes nothing back into the session's state.
    assert {
        path: path.read_bytes() for path in state.rglob("*") if path.is_file()
    } == before
