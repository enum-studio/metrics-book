"""Real spilling writes meet the step identity's filesystem permissions."""

import json
from pathlib import Path

import pytest
from testkit.postgres import container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

__all__ = ["uid_image"]

SPILL = r'''
import json, os, sys
from pathlib import Path
from metrics_book_runner import identity
from metrics_book_runner.warehouses import native
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

configuration = Path('/data/anfra_config')
manifest = configuration / 'data_sources.yml'
before = b'synthetic serving configuration\n'
manifest.write_bytes(before)
manifest.chmod(0o644)
configuration.chmod(0o755)
marker = Path('/data/build/spill-attempt.json')
bootstrap = """
import duckdb, json, runpy, sys
from contextlib import contextmanager
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
def failed(kind, error, traceback):
    text = str(error)
    Path('/data/build/spill-attempt.json').write_text(json.dumps({
        'message': text[:512],
        'permission_denied': 'Permission denied' in text,
        'spill_file': '/build.duckdb.tmp/duckdb_temp_' in text,
        'default_spill_file': '_storage_DEFAULT-0.tmp' in text}))
prune = DuckdbWarehouse._prune_session
@contextmanager
def observed(self, **options):
    try:
        with prune(self, **options) as connection:
            yield connection
    except duckdb.Error as error:
        failed(type(error), error, error.__traceback__)
        raise
DuckdbWarehouse._prune_session = observed
runpy.run_module('metrics_book_runner.warehouses.native_child', run_name='__main__')
"""
def launch(argv, environment, **options):
    return identity.launch_child(
        [argv[0], '-I', '-c', bootstrap, *argv[4:]], environment, **options)
native.launch_child = launch
warehouse = DuckdbWarehouse(
    build_path=Path('/data/build/build.duckdb'), marts=Path('/data/marts'))
with warehouse.prune_session(write=True) as connection:
    connection.execute('create table example as select 42 as id')
temporary = Path(str(warehouse.build_path) + '.tmp')
kind = sys.argv[1]
if kind == 'directory':
    temporary.symlink_to(configuration)
elif kind == 'file':
    temporary.mkdir(mode=0o777)
    temporary.chmod(0o777)
    # DuckDB puts the process and a count of its databases in the name.
    for process in range(1, 1000):
        for database in range(4):
            name = f'duckdb_temp_{process}_{database}_storage_DEFAULT-0.tmp'
            (temporary / name).symlink_to(manifest)
profile = Path('/data/build/sort-profile.txt')
refused = False
try:
    with warehouse.prune_session(write=True) as connection:
        connection.execute("set memory_limit = '64MB'")
        connection.execute('set threads = 1')
        connection.execute("set profiling_output = '/data/build/sort-profile.txt'")
        connection.execute("set enable_profiling = 'json'")
        connection.execute(
            "copy (select i, repeat(md5(i::varchar), 4) as value "
            "from range(3000000) t(i) order by value) to '/dev/null'")
        # The session's own last statement would write its profile over this one.
        connection.execute('pragma disable_profiling')
except native.WarehouseRefusalError as error:
    refused = True
    refusal = json.loads(str(error))
report = {'refused': refused, 'unchanged': manifest.read_bytes() == before}
if refused:
    report['refusal'] = refusal
if marker.exists():
    report.update(json.loads(marker.read_text()))
if profile.exists():
    measured = json.loads(profile.read_text())['system']
    report['spill_bytes'] = measured['peak_temp_dir_size']
print(json.dumps(report))
'''


@pytest.mark.parametrize("plant", ["control", "directory", "file"])
def test_real_spill_cannot_write_worker_configuration(
    uid_image: str, tmp_path: Path, plant: str
) -> None:
    worker = tmp_path / "spill.py"
    worker.write_text(SPILL)
    result = docker(
        "run",
        "--rm",
        f"--name={container_name()}-native-spill-{plant}",
        *WORKER_OPTIONS,
        "--entrypoint=/app/.venv/bin/python3",
        f"--volume={worker}:/probe.py:ro",
        uid_image,
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "/app/.venv/bin/python3",
        "-I",
        "/probe.py",
        plant,
    )
    report = json.loads(result)
    print(json.dumps({"plant": plant, **report}))
    assert report["unchanged"]
    if plant == "control":
        assert not report["refused"], report
        assert report["spill_bytes"] > 0
    else:
        assert report["refused"]
        assert report["permission_denied"]
        assert report["spill_file"], report
        if plant == "file":
            assert report["default_spill_file"]


NOWHERE = """
import duckdb, json, os
with duckdb.connect(config={'threads': 1, 'memory_limit': '64MB'}) as connection:
    setting = "select current_setting('temp_directory')"
    (folder,) = connection.execute(setting).fetchone()
    try:
        connection.execute(
            "select * from (select repeat(md5(i::varchar), 8) as value "
            "from range(600000) t(i) order by value offset 500000) limit 50").fetchall()
    except duckdb.Error as error:
        refusal = str(error)
    else:
        refusal = None
print(json.dumps({'uid': os.getuid(), 'folder': folder, 'refusal': refusal}))
"""


def test_an_in_memory_duckdb_has_nowhere_to_spill_in_the_jobs_container(
    uid_image: str,
) -> None:
    """Model samples turn spilling off: here it never worked (compose.yml gives
    jobs a read-only root, and no volume holds the working directory)."""
    report = json.loads(
        docker(
            "run",
            "--rm",
            f"--name={container_name()}-native-spill-nowhere",
            "--user=1000:1000",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--read-only",
            "--tmpfs=/tmp:size=512m",
            "--entrypoint=/app/.venv/bin/python3",
            uid_image,
            "-I",
            "-c",
            NOWHERE,
        )
    )
    assert (report["uid"], report["folder"]) == (1000, ".tmp")
    assert "Read-only file system" in report["refusal"], report
