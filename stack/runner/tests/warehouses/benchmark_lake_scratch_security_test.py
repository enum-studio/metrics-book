"""A DuckDB benchmark builds its own lake, in its own scratch folder, and removes it.

The probe runs in the jobs image as the worker (uid 1001), with the lake steps
and the dbt write as the capability-free step identity (uid 1000), as the jobs
lane runs them. Outside the image no uid differs, so no other test can see a
folder the worker cannot remove, or a lake setting the compose file sets."""

from uuid import uuid4

import pytest
from runner_support import REPOSITORY
from testkit.postgres import container_name, docker
from warehouses.lake_container_support import LAKE_BUILD

# Runs as the worker. The first case leaves LAKE_URI unset, so the lake sits
# beside the scratch build file. The second sets it as the compose file does: the
# scratch lake must still be its own, and the live lake must come out unchanged.
WORKER = (
    """
import json, os, sys, uuid
from pathlib import Path
from metrics_book.project import WarehouseConfig
from metrics_book_runner.jobs.bench import environment
from metrics_book_runner.warehouses import load_warehouse
"""
    + LAKE_BUILD
    + """
live = Path('/data/build/lake')
os.environ['MARTS_URI'] = 'file:///data/marts'
os.environ['BUILD_ARTIFACTS_URI'] = 'file:///data/build/artifacts'
if SET_LAKE_URI:
    os.environ['LAKE_URI'] = live.as_uri()
    (live / 'data').mkdir(parents=True)
    (live / 'lake.ducklake').write_bytes(b'live catalog')
    (live / 'data' / 'live.parquet').write_bytes(b'live data')
here = load_warehouse(WarehouseConfig('duckdb', {}))
with here.benchmark_environment(str(uuid.uuid4())) as overrides:
    with environment(overrides):
        config = json.loads(overrides['MB_BENCHMARK_WAREHOUSE_CONFIG'])
        scratch = load_warehouse(WarehouseConfig(config['type'], config['settings']))
        root = Path.from_uri(overrides['MARTS_URI']).parent
        assert scratch.lake.folder != live, scratch.lake.folder
        assert scratch.lake.folder.is_relative_to(root), scratch.lake.folder
        lake_build(scratch, {'fct_orders': 'select 7 as value'})
        assert (scratch.lake.folder / 'lake.ducklake').is_file()
assert not list(Path('/data/build').glob('benchmark-*')), 'scratch was not removed'
if SET_LAKE_URI:
    assert (live / 'lake.ducklake').read_bytes() == b'live catalog'
    assert (live / 'data' / 'live.parquet').read_bytes() == b'live data'
    assert sorted(path.name for path in live.rglob('*')) == [
        'data', 'lake.ducklake', 'live.parquet'], 'the live lake changed'
print('benchmark-lake-ok')
"""
)

LAUNCHER = """
import subprocess, sys
from metrics_book_runner.identity import worker_command
subprocess.run(worker_command([sys.executable, '-c', WORKER]), check=True)
"""


@pytest.mark.parametrize(
    "live_lake", [False, True], ids=["default_lake", "compose_lake_uri"]
)
def test_a_duckdb_benchmark_builds_and_removes_its_own_lake(
    runner_image: str, live_lake: bool
) -> None:
    worker = WORKER.replace("SET_LAKE_URI", repr(live_lake))
    script = f"WORKER = {worker!r}\n{LAUNCHER}"
    output = docker(
        "run",
        "--rm",
        f"--name={container_name()}_bench_lake_{uuid4().hex[:8]}",
        "--pids-limit=512",
        "--init",
        "--user=0:0",
        "--cap-drop=ALL",
        "--cap-add=SETUID",
        "--cap-add=SETGID",
        "--cap-add=SETPCAP",
        "--cap-add=CHOWN",
        "--cap-add=KILL",
        "--security-opt=no-new-privileges:true",
        "--volume",
        f"{REPOSITORY / 'stack/runner/src'}:/override:ro",
        "--env=PYTHONPATH=/override",
        "--env=MB_SECRETS_PROVIDER=env",
        "--entrypoint=/app/.venv/bin/python",
        runner_image,
        "-c",
        script,
        timeout=600,
    )
    assert "benchmark-lake-ok" in output
