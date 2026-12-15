"""Every served mart is detached from the builder, including unsynced marts."""

import inspect
import json
import os
import stat
import subprocess
from pathlib import Path
from uuid import uuid4

import duckdb
import pytest
from runner_support import REPOSITORY
from testkit.postgres import container_name, docker
from warehouses.lake_container_support import LAKE_BUILD
from warehouses.lake_support import ORDERS, built_lake, generation_files, orders
from warehouses_support import (
    ORDER_COLUMNS,
    PUBLISH_MANIFEST,
    mart_node,
    served_path,
    write_duckdb_run,
)

from metrics_book_runner import identity
from metrics_book_runner.warehouses import WarehouseError, lake_steps
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


def lake_files(warehouse: DuckdbWarehouse, mart: str) -> list[Path]:
    """The lake's data files of one mart, as a step can reach them."""
    return sorted(Path(warehouse.lake.data_path).rglob(f"marts/{mart}/*.parquet"))


def with_key_tests(manifest: dict[str, object], model: str, column: str) -> None:
    nodes = manifest["nodes"]
    assert isinstance(nodes, dict)
    nodes[model]["config"]["contract"] = {"enforced": True}
    for kind in ("unique", "not_null"):
        nodes[f"test.acme.{kind}"] = {
            "resource_type": "test",
            "test_metadata": {"name": kind, "kwargs": {"column_name": column}},
            "depends_on": {"nodes": [model]},
        }


@pytest.mark.parametrize("syncs", [False, True])
def test_publish_detaches_every_served_mart(
    duckdb_warehouse: DuckdbWarehouse, syncs: bool
) -> None:
    warehouse = duckdb_warehouse
    run = str(uuid4())
    built_lake(warehouse, {**orders(7), "unsynced": ORDERS.format(net_sales=7)})
    (builder_path,) = lake_files(warehouse, "unsynced")
    manifest: dict[str, object] = {
        "metadata": {"project_name": "acme"},
        "nodes": {
            "model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS),
            "model.acme.unsynced": mart_node("unsynced", ORDER_COLUMNS),
        },
    }
    with_key_tests(manifest, "model.acme.fct_orders", "order_id")
    with builder_path.open("r+b") as builder:
        before = os.fstat(builder.fileno())
        warehouse.publish(
            run,
            manifest=manifest,
            export_models=("model.acme.fct_orders",) if syncs else (),
        )
        (path,) = generation_files(warehouse, run, "unsynced")
        after = path.stat()
        # Served bytes are a supervisor inode, never the lake file a step writes.
        assert (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino)
        assert stat.S_IMODE(after.st_mode) == 0o640
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o2750
        assert stat.S_IMODE(path.parent.parent.stat().st_mode) == 0o2750
        marker = json.loads((path.parent.parent / ".publication.json").read_text())
        assert set(marker["files"]) == {"fct_orders", "unsynced"}
        digested = {
            name for name, files in marker["files"].items() if files[0]["sha256"]
        }
        assert digested == ({"fct_orders"} if syncs else set())
        builder.write(b"broken builder inode")
        builder.flush()
        with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
            assert reader.execute(
                "select net_sales from marts.unsynced"
            ).fetchone() == (7,)
    # A whole new file at the lake path, as a step could write it, changes
    # nothing served either.
    builder_path.unlink()
    builder_path.write_bytes(b"replaced by a step")
    with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
        assert reader.execute("select net_sales from marts.unsynced").fetchone() == (7,)
    inode = path.stat().st_ino
    warehouse.publish(
        run,
        manifest=manifest,
        export_models=("model.acme.fct_orders",) if syncs else (),
    )
    assert path.stat().st_ino == inode


@pytest.mark.parametrize("syncs", [False, True])
def test_step_cannot_change_a_served_unsynced_mart(
    runner_image: str, syncs: bool
) -> None:
    script = r'''
import json, os, subprocess, sys
from pathlib import Path
from uuid import uuid4
from metrics_book_runner.identity import secure_shared_stores, worker_command
HELPER
os.umask(0o002)
root = Path('/tmp/marts')
root.mkdir()
os.chown(root, 1001, 1000)
os.environ['MARTS_URI'] = root.as_uri()
secure_shared_stores()
prefix = ['/usr/bin/setpriv', '--clear-groups', '--inh-caps=-all',
          '--ambient-caps=-all', '--bounding-set=-all',
          '--reuid=1000', '--regid=1000', '--', sys.executable, '-c']
run = str(uuid4())
# Each operation gets a served mart of its own: the served file in its sealed
# folder, and the folder itself.
operations = ('rewrite', 'chmod', 'rename', 'unlink', 'replace')
folder_operations = ('folder_rename', 'folder_chmod', 'folder_add', 'folder_rmdir',
                     'folder_link')
marts = ('synced', *operations, *folder_operations)
common = """
import json, sys
from pathlib import Path
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import prepare_sync_inputs
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
# The lake has its own folder on the build volume, never inside the marts root.
store = DuckdbWarehouse(build_path=Path('/data/build/build.duckdb'),
                        marts=Path('/tmp/marts'))
""" + LAKE_BUILD
def worker(code):
    subprocess.run(worker_command([sys.executable, '-c', common+code, run]), check=True)
if SYNCS:
    worker("prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))")
worker("store.dbt_environment(sys.argv[1])")
worker('lake_build(store, '+repr({name: 'select 7 as value' for name in marts})+')')
manifest = {'metadata': {'project_name': 'acme'}, 'nodes': {}}
for name in marts:
    manifest['nodes']['model.acme.'+name] = {
        'resource_type': 'model', 'package_name': 'acme', 'alias': name,
        'fqn': ['acme', 'marts', name],
        'config': {'materialized': 'table', 'contract': {'enforced': True}},
        'columns': {'value': {'data_type': 'integer',
                             'data_tests': ['unique', 'not_null']}},
    }
models = ('model.acme.synced',) if SYNCS else ()
with_key_tests(manifest, 'model.acme.synced', 'value')
worker('manifest = json.loads('+repr(json.dumps(manifest))+')\n'
       'store.publish(sys.argv[1], manifest=manifest, export_models='+repr(models)+')')
# The step reads a sealed folder's listing, as anfra's group does.
served = json.loads(subprocess.run(prefix+[
    "import json, sys; from pathlib import Path; run = Path('/tmp/marts')/sys.argv[1]; "
    "print(json.dumps({n: sorted(p.name for p in (run/n).iterdir()) "
    "for n in sys.argv[2:]}))", run, *marts],
    check=True, capture_output=True, text=True).stdout)
assert all(len(files) == 1 and files[0].endswith('.parquet')
           for files in served.values()), served
attack = """
import errno, os, sys
from pathlib import Path
run = Path('/tmp/marts')/sys.argv[1]
operation, mart, file = sys.argv[2], sys.argv[3], sys.argv[4]
folder = run/mart
p = folder/file
# The marts root gives a step no write: it cannot stage a file beside the run.
try:
    (run.parent/('replacement-'+operation)).write_bytes(b'changed')
except PermissionError as error:
    assert error.errno == errno.EACCES, error
else:
    raise AssertionError('step created a file in the marts root')
replacement = Path('/tmp')/('replacement-'+operation+'.parquet')
replacement.write_bytes(b'changed')
actions = {
    'rewrite': lambda: p.write_bytes(b'changed'),
    'chmod': lambda: p.chmod(0o666),
    'rename': lambda: p.rename(p.with_name('renamed.parquet')),
    'unlink': lambda: p.unlink(),
    'replace': lambda: replacement.replace(p),
    'folder_rename': lambda: folder.rename(run/'renamed'),
    'folder_chmod': lambda: folder.chmod(0o2770),
    'folder_add': lambda: (folder/'1.parquet').write_bytes(b'changed'),
    'folder_rmdir': lambda: os.rmdir(folder),
    'folder_link': lambda: os.link(replacement, folder/'1.parquet'),
}
try:
    actions[operation]()
except OSError as error:
    # rmdir of a folder that still holds its file could also say ENOTEMPTY:
    # only a refused permission proves the seal.
    assert error.errno in (errno.EACCES, errno.EPERM), (operation, error)
else:
    raise AssertionError('step changed a served mart: '+operation)
"""
for operation in (*operations, *folder_operations):
    subprocess.run(prefix+[attack, run, operation, operation, served[operation][0]],
                   check=True)
# The generation's own files: the catalog copy, the tables anfra opens, the
# publication record and the list of marts are no more a step's to change than the
# served bytes.
metadata = """
import errno, os, sys
from pathlib import Path
run = Path('/tmp/marts')/sys.argv[1]
replacement = Path('/tmp/replacement-metadata')
replacement.write_bytes(b'{}')
for name in ('.lake.ducklake', '.publication.json', '.marts.json',
             '.serve/serve.duckdb'):
    p = run/name
    for action in (lambda: os.open(p, os.O_WRONLY),
                   lambda: p.chmod(0o666),
                   lambda: p.rename(run/'renamed'),
                   lambda: p.unlink(),
                   lambda: replacement.replace(p),
                   lambda: os.link(replacement, p.parent/'linked')):
        try:
            action()
        except PermissionError as error:
            assert error.errno in (errno.EACCES, errno.EPERM), (name, error)
        else:
            raise AssertionError('step changed generation metadata: '+name)
# The catalog copy is the supervisor's alone: a step cannot even read it.
try:
    (run/'.lake.ducklake').read_bytes()
except PermissionError:
    pass
else:
    raise AssertionError('step read the sealed catalog copy')
"""
subprocess.run(prefix+[metadata, run], check=True)
if SYNCS:
    worker("""
import subprocess
from metrics_book_runner.identity import lane_command
served = SERVED
path = store.marts/sys.argv[1]/'synced'/served['synced'][0]
allowed = "from pathlib import Path; assert Path(" + \
    repr(str(path)) + ").read_bytes()[:4] == b'PAR1'"
subprocess.run(lane_command(1003, [sys.executable, '-c', allowed]), check=True)
for operation in OPERATIONS:
    path = store.marts/sys.argv[1]/operation/served[operation][0]
    probe = "from pathlib import Path; Path("+repr(str(path))+").read_bytes()"
    result = subprocess.run(lane_command(1003, [sys.executable, '-c', probe]),
                            capture_output=True)
    assert result.returncode == 1, (operation, result.stderr)
    assert b'PermissionError: [Errno 13]' in result.stderr, (operation, result.stderr)
""".replace('SERVED', repr(served)).replace(
        'OPERATIONS', repr((*operations, *folder_operations))))
worker("""
import duckdb, stat
served = SERVED
run = Path('/tmp/marts')/sys.argv[1]
assert run.stat().st_mode & 0o7777 == 0o2750
for operation in OPERATIONS:
    folder = run/operation
    assert sorted(p.name for p in folder.iterdir()) == served[operation], operation
    assert folder.stat().st_mode & 0o7777 == 0o2750, operation
    assert folder.stat().st_uid == 1001, operation
    path = folder/served[operation][0]
    assert path.stat().st_uid == 1001, operation
    assert stat.S_IMODE(path.stat().st_mode) == 0o640, operation
for name in ('.lake.ducklake', '.publication.json', '.marts.json',
             '.serve', '.serve/serve.duckdb'):
    assert (run/name).stat().st_uid == 1001, name
assert (run/'.serve').stat().st_mode & 0o7777 == 0o2750
assert stat.S_IMODE((run/'.serve/serve.duckdb').stat().st_mode) == 0o640
assert [p.name for p in (run/'.serve').iterdir()] == ['serve.duckdb']
assert stat.S_IMODE((run/'.lake.ducklake').stat().st_mode) == 0o600
assert not (run/'renamed').exists() and not (run/'linked').exists()
marker = json.loads((run/'.publication.json').read_text())
assert set(marker['files']) == set(MARTS)
digested = {name for name, files in marker['files'].items() if files[0]['sha256']}
assert digested == ({'synced'} if SYNCS else set())
import hashlib
tables = run/'.serve/serve.duckdb'
assert marker['served_tables'] == {'size': tables.stat().st_size,
    'sha256': hashlib.sha256(tables.read_bytes()).hexdigest()}
# What anfra opens, and the views that answer when it cannot.
for path in (tables, store._serve_path(sys.argv[1])):
    with duckdb.connect(str(path), read_only=True) as reader:
        for operation in OPERATIONS:
            query = 'select value from marts."'+operation+'"'
            assert reader.execute(query).fetchone() == (7,), (path, operation)
""".replace('SERVED', repr(served)).replace(
    'OPERATIONS', repr((*operations, *folder_operations))).replace(
    'MARTS', repr(marts)))
print('served-unsynced-refused')
'''
    script = script.replace("HELPER", inspect.getsource(with_key_tests))
    script = script.replace("LAKE_BUILD", repr(LAKE_BUILD))
    script = script.replace("SYNCS", repr(syncs))
    name = f"{container_name()}_served_mart_{int(syncs)}"
    try:
        output = docker(
            "run",
            "--name=" + name,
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
            "--entrypoint=/app/.venv/bin/python",
            runner_image,
            "-c",
            script,
        )
        assert "served-unsynced-refused" in output
    finally:
        subprocess.run(
            ["docker", "rm", "--force", "--volumes", name],
            capture_output=True,
            check=False,
        )


@pytest.mark.parametrize(
    "change",
    [
        "folder",
        "mart",
        "mart_folder",
        "metadata_mode",
        "metadata_link",
        "catalog_mode",
    ],
)
def test_rollback_refuses_an_unsealed_generation(
    duckdb_warehouse: DuckdbWarehouse, change: str
) -> None:
    warehouse = duckdb_warehouse
    previous, current = (str(uuid4()) for _ in range(2))
    for run in (previous, current):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, manifest=PUBLISH_MANIFEST, export_models=())
    folder = warehouse.marts / previous
    if change.startswith("metadata"):
        target = folder / ".marts.json"
        if change == "metadata_link":
            os.link(target, folder / "linked_metadata")
        else:
            target.chmod(0o664)
    elif change == "catalog_mode":
        (folder / ".lake.ducklake").chmod(0o640)
    elif change == "mart_folder":
        # Every folder of the generation is checked, not only the top one.
        (folder / "fct_orders").chmod(0o2770)
    else:
        (mart,) = generation_files(warehouse, previous, "fct_orders")
        target = folder if change == "folder" else mart
        target.chmod(0o2770 if change == "folder" else 0o664)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    with pytest.raises(WarehouseError, match="export_unsealed_generation") as caught:
        warehouse.rollback()
    assert caught.value.field == "source_run_id"
    assert caught.value.value == previous
    assert caught.value.rule and caught.value.suggestion
    assert warehouse.current_run() == current
    assert (warehouse.anfra_config / "served.json").read_bytes() == history


def test_rollback_refuses_a_writable_publication_record(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    previous, current = (str(uuid4()) for _ in range(2))
    for run in (previous, current):
        write_duckdb_run(warehouse, run, 7)
        warehouse.publish(run, manifest=PUBLISH_MANIFEST, export_models=())
    (warehouse.marts / previous / ".publication.json").chmod(0o664)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    with pytest.raises(WarehouseError, match="export_changed"):
        warehouse.rollback()
    assert warehouse.current_run() == current
    assert (warehouse.anfra_config / "served.json").read_bytes() == history


def test_a_callers_own_error_passes_through_a_folder_with_no_record(
    tmp_path: Path,
) -> None:
    # What the caller raises while the generation is pinned is the caller's,
    # never the pinned folder's ArtifactError.
    run = str(uuid4())
    (tmp_path / run).mkdir()
    raised = TimeoutError("the caller's own wait")
    with (
        pytest.raises(TimeoutError) as caught,
        lake_steps.served_generation(tmp_path, run, identity.current_uid()) as served,
    ):
        assert served.record is None
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None


def published_run(warehouse: DuckdbWarehouse) -> str:
    run = str(uuid4())
    built_lake(warehouse, orders(7))
    warehouse.publish(run, export_models=(), manifest=PUBLISH_MANIFEST)
    return run


def test_a_callers_own_error_passes_through_a_served_generation(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    warehouse = duckdb_warehouse
    run = published_run(warehouse)
    raised = TimeoutError("the caller's own wait")
    with (
        pytest.raises(TimeoutError) as caught,
        lake_steps.served_generation(
            warehouse.marts.resolve(), run, identity.current_uid()
        ) as served,
    ):
        assert served.record is not None
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None


def test_a_callers_own_error_passes_through_a_resumed_generation(
    duckdb_warehouse: DuckdbWarehouse,
) -> None:
    # A publish that resumes a run checks its generation again; what its own
    # block raises is its own, as on a first attempt.
    warehouse = duckdb_warehouse
    run = published_run(warehouse)
    raised = TimeoutError("the publish's own wait")
    with (
        pytest.raises(TimeoutError) as caught,
        warehouse._generation(
            warehouse.marts / run, run, ("fct_orders",), (), PUBLISH_MANIFEST
        ) as built,
    ):
        assert built.previous is not None
        raise raised
    assert caught.value is raised
    assert caught.value.__context__ is None
