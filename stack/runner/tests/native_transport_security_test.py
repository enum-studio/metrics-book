"""Exercise hostile replies and the parser compromise boundary in the jobs image."""

import json
from pathlib import Path

from runner_support import REPOSITORY
from testkit.postgres import container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

__all__ = ["uid_image"]


def test_benchmark_state_is_writable_without_access_to_private_artifacts(
    uid_image: str, tmp_path: Path
) -> None:
    worker = tmp_path / "benchmark_state.py"
    worker.write_text("""
import json, os, subprocess, sys, uuid
import metrics_book_runner.entry
from pathlib import Path
from metrics_book.project import WarehouseConfig
from metrics_book_runner.identity import child_command
from metrics_book_runner.warehouses import load_warehouse
from metrics_book_runner.warehouses.diagnostics import benchmark_directories
parent = Path('/tmp/benchmark_state')
parent.mkdir()
os.environ['BUILD_ARTIFACTS_URI'] = (parent / 'live_artifacts').as_uri()
with benchmark_directories(str(uuid.uuid4()), 'duckdb', 1) as configuration:
    os.environ.update(configuration)
    load_warehouse(WarehouseConfig('duckdb', {})).check_serving()
    artifacts = Path.from_uri(configuration['BUILD_ARTIFACTS_URI'])
    private = artifacts / 'worker_only'
    private.touch()
    script = '''
import json, os, sys
from pathlib import Path
state = Path(sys.argv[1])
state.mkdir(parents=True)
(state / 'pipeline_state').touch()
try:
    Path(sys.argv[2]).open().close()
except PermissionError:
    private_denied = True
else:
    private_denied = False
try:
    (state.parent.parent / 'step_planted').touch()
except PermissionError:
    parent_denied = True
else:
    parent_denied = False
print(json.dumps({'uid': os.getuid(), 'private_denied': private_denied,
    'parent_denied': parent_denied}))
'''
    state = str(Path.from_uri(configuration['MARTS_URI']) / '.dlt')
    subprocess.run(child_command([sys.executable, '-c', script, state, str(private)]),
                   check=True)
""")
    report = docker(
        "run",
        "--rm",
        f"--name={container_name()}-benchmark-state",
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
    )
    assert json.loads(report) == {
        "uid": 1000,
        "private_denied": True,
        "parent_denied": True,
    }


CHILD = """
import duckdb
import errno, json, os, sys, time
from pathlib import Path

def main(configuration):
    if configuration == ['withhold-ready']:
        time.sleep(3600)
    print('{"ready":true}', flush=True)
    for line in sys.stdin:
        operation = json.loads(line)[0]
        if operation == 'identity':
            report = {'uid': os.getuid(), 'names': sorted(os.environ),
                      'caps': next(line.split()[1] for line in
                          Path('/proc/self/status').read_text().splitlines()
                          if line.startswith('CapEff:'))}
            for key, path, mode in [
                    ('write', '/data/anfra_config/catalog', 'wb'),
                    ('read', '/data/anfra_config/private', 'rb')]:
                try:
                    with open(path, mode):
                        pass
                except OSError as error:
                    report[key] = error.errno
                else:
                    report[key] = 0
            print(json.dumps({'result': report}), flush=True)
        elif operation == 'explain_model':
            print(json.dumps({'result': [[['id', 'VARCHAR VARCHAR']]]}), flush=True)
        elif operation == 'columns':
            Path('/tmp/columns-asked').touch()
            print(json.dumps({'result': [[['id', 'VARCHAR']]]}), flush=True)
        elif operation == 'surrogate':
            print(json.dumps({'result': chr(0xD800)}), flush=True)
        elif operation == 'descendant':
            pid = os.fork()
            if pid == 0:
                os.setsid()
                Path('/tmp/native-descendant').write_text(str(os.getpid()))
                while True:
                    time.sleep(0.2)
            print(json.dumps({'result': pid}), flush=True)
        elif operation == 'crash':
            os._exit(7)
        elif operation == 'kill':
            os.kill(os.getpid(), 9)
        elif operation == 'oversized':
            sys.stdout.write('x' * (4 * 1024 * 1024 + 1)); sys.stdout.flush()
        elif operation == 'malformed':
            print('{"result":null,"extra":0}', flush=True)
        elif operation == 'duplicate':
            print('{"result":1,"result":2}', flush=True)
        elif operation == 'fifo':
            Path('/tmp/entered').touch()
            duckdb.connect('/tmp/blocked.duckdb')

if __name__ == '__main__':
    main(sys.argv[1:])
"""

WORKER = """
import json, os, sys, time
from pathlib import Path
from types import SimpleNamespace
from metrics_book_runner.warehouses import native
catalog = Path('/data/anfra_config/catalog')
catalog.write_text('worker catalog'); catalog.chmod(0o644)
private = Path('/data/anfra_config/private')
private.write_text('synthetic private fixture'); private.chmod(0o600)
os.environ['MB_NATIVE_TEST_SECRET_NAME'] = 'synthetic-not-a-secret'
os.mkfifo('/tmp/blocked.duckdb')
results = {}
with native.session([]) as child:
    results['identity'] = child.call('identity')
for operation in (
    'crash', 'kill', 'oversized', 'malformed', 'duplicate', 'surrogate', 'fifo',
):
    try:
        with native.session([], timeout=60) as child:
            child.call('identity')
            if operation == 'fifo':
                clock = native.time
                # Charge the deadline only once the hostile child enters the FIFO.
                native.time = SimpleNamespace(monotonic=lambda: (
                    0.3 if Path('/tmp/entered').exists() else 0.0))
                child.started = 0.0
                child.deadline = 0.3
                try:
                    child.call(operation)
                finally:
                    native.time = clock
            else:
                child.call(operation)
    except native.WarehouseRefusalError as error:
        results[operation] = json.loads(str(error))
    else:
        results[operation] = None
with native.session([]) as child:
    pid = child.call('descendant')
    limit = time.monotonic() + 30
    while not Path('/tmp/native-descendant').exists() and time.monotonic() < limit:
        time.sleep(0.01)
    assert Path('/tmp/native-descendant').exists()
try:
    os.kill(pid, 0)
except ProcessLookupError:
    results['descendant_reaped'] = True
else:
    results['descendant_reaped'] = False
# Sessions side by side: each is refused alone, and nothing outlives them.
from metrics_book_runner.descendants import descendant_ids
asked = ['identity', 'crash', 'descendant', 'fifo']
beside = {}
def work(child):
    operation = asked.pop()
    beside[operation] = child.call(operation)
refused = native.side_by_side([], 4, work, timeout=10)
try:
    os.kill(beside['descendant'], 0)
except ProcessLookupError:
    reaped = True
else:
    reaped = False
results['side_by_side'] = {
    'refused': refused, 'answered': sorted(beside), 'reaped': reaped,
    'uid': beside['identity']['uid'], 'left': sorted(descendant_ids(set()))}
# A stop during a read ends as the stop, not as a failed cleanup, which would
# refuse every later child of this process.
import signal
from metrics_book_runner.cli import stop
def stopped(count):
    entered = []
    def work(child):
        entered.append(child.process.pid)
        if entered.index(child.process.pid) == count - 1:
            os.kill(os.getpid(), signal.SIGTERM)
        child.call('no answer')
    previous = signal.signal(signal.SIGTERM, stop)
    try:
        native.side_by_side([], count, work, timeout=60)
    except BaseException as error:
        ended = type(error).__name__
    else:
        ended = None
    finally:
        signal.signal(signal.SIGTERM, previous)
    return [len(entered), ended, sorted(descendant_ids(set()))]
results['stopped'] = [stopped(1), stopped(3)]
# A child that never says it is ready is stopped at the session's start bound.
from metrics_book_runner.context import BENCHMARK_DEADLINE
token = BENCHMARK_DEADLINE.set(time.monotonic() + 2)
try:
    with native.session(['withhold-ready']) as child:
        pass
except native.WarehouseRefusalError as error:
    results['withhold_ready'] = json.loads(str(error))
else:
    results['withhold_ready'] = None
finally:
    BENCHMARK_DEADLINE.reset(token)
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
warehouse = DuckdbWarehouse(build_path=Path('/tmp/build'), marts=Path('/data/marts'))
try:
    warehouse.explain_model('select 1')
except native.WarehouseRefusalError as error:
    results['schema'] = json.loads(str(error))
else:
    results['schema'] = None
# A planted generation with no sealed record: serving reads the record, never a
# file's own schema, so the child is not asked and nothing is served.
mart = warehouse.marts/'00000000-0000-0000-0000-000000000001'/'bad'
mart.mkdir(parents=True)
(mart/'0.parquet').write_bytes(b'invalid parquet')
from metrics_book_runner.warehouses import WarehouseError
try:
    warehouse._replace_serving('00000000-0000-0000-0000-000000000001', ['bad'])
except WarehouseError as error:
    results['record'] = str(error)
else:
    results['record'] = None
results['columns_asked'] = Path('/tmp/columns-asked').exists()
results['served'] = sorted(p.name for p in Path('/data/anfra_config').glob('serve*'))
results['entered_fifo'] = Path('/tmp/entered').exists()
results['catalog'] = catalog.read_text()
print(json.dumps(results))
"""


def test_compromised_native_child_has_only_the_steps_authority(
    uid_image: str, tmp_path: Path
) -> None:
    child = tmp_path / "native_child.py"
    support = (
        REPOSITORY / "stack/runner/src/metrics_book_runner/warehouses/native_child.py"
    ).read_text()
    child.write_text(support.rsplit('\nif __name__ == "__main__":', 1)[0] + CHILD)
    worker = tmp_path / "worker.py"
    worker.write_text(WORKER)
    result = docker(
        "run",
        "--rm",
        f"--name={container_name()}-native-parser",
        *WORKER_OPTIONS,
        "--entrypoint=/app/.venv/bin/python3",
        f"--volume={child}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/warehouses/native_child.py:ro",
        f"--volume={worker}:/probe.py:ro",
        uid_image,
        "-I",
        "-m",
        "metrics_book_runner.identity",
        "/app/.venv/bin/python3",
        "-I",
        "/probe.py",
    )
    report = json.loads(result)
    assert report["identity"] == {
        "uid": 1000,
        "caps": "0000000000000000",
        "names": ["LC_CTYPE", "PATH", "RUNTIME__DLTHUB_TELEMETRY"],
        "write": 13,
        "read": 13,
    }
    assert report["catalog"] == "worker catalog"
    for operation, code in (
        ("crash", "warehouse_child_crashed"),
        ("kill", "warehouse_child_crashed"),
        ("oversized", "warehouse_child_oversized"),
        ("malformed", "warehouse_child_malformed"),
        ("duplicate", "warehouse_child_malformed"),
        ("surrogate", "warehouse_child_malformed"),
        ("schema", "warehouse_child_malformed"),
        ("fifo", "warehouse_child_timeout"),
        ("withhold_ready", "warehouse_child_timeout"),
    ):
        assert report[operation]["code"] == code
        assert set(report[operation]) == {
            "code",
            "field",
            "value",
            "rule",
            "suggestion",
        }
    assert report["descendant_reaped"]
    assert report["side_by_side"] == {
        "refused": 2,
        "answered": ["descendant", "identity"],
        "reaped": True,
        "uid": 1000,
        "left": [],
    }
    assert report["stopped"] == [[1, "Stopped", []], [3, "Stopped", []]]
    assert report["record"].startswith("rollback_no_nonempty_run:")
    assert not report["columns_asked"]
    assert report["served"] == []
    assert report["fifo"]["value"] == 300
    assert report["entered_fifo"]


def test_first_write_prune_creates_its_directory_as_the_step(
    uid_image: str, tmp_path: Path
) -> None:
    worker = tmp_path / "first_write.py"
    worker.write_text("""
import json, os
from pathlib import Path
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
warehouse = DuckdbWarehouse(
    build_path=Path('/data/build/first-write/build.duckdb'), marts=Path('/data/marts'))
assert os.getuid() == 1001
with warehouse.prune_session(write=True) as connection:
    connection.execute('create table example as select 42 as id')
with warehouse.prune_session(write=False) as connection:
    assert connection.execute('select * from example').fetchall() == [(42,)]
print(json.dumps({'directory_uid': warehouse.build_path.parent.stat().st_uid,
                  'file_uid': warehouse.build_path.stat().st_uid}))
""")
    result = docker(
        "run",
        "--rm",
        f"--name={container_name()}-native-first-write",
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
    )
    assert json.loads(result) == {"directory_uid": 1000, "file_uid": 1000}
