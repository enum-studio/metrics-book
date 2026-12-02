"""Every served mart is detached from the builder, including unsynced marts."""

import inspect
import json
import os
import stat
import subprocess
from uuid import uuid4

import duckdb
import pytest
from runner_support import REPOSITORY
from testkit.postgres import container_name, docker
from warehouses_support import (
    ORDER_COLUMNS,
    PUBLISH_MANIFEST,
    mart_node,
    served_path,
    write_duckdb_run,
)

from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse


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
    write_duckdb_run(warehouse.marts, run, 7)
    path = warehouse.marts / run / "unsynced.parquet"
    path.write_bytes((path.parent / "fct_orders.parquet").read_bytes())
    manifest: dict[str, object] = {
        "metadata": {"project_name": "acme"},
        "nodes": {
            "model.acme.fct_orders": mart_node("fct_orders", ORDER_COLUMNS),
            "model.acme.unsynced": mart_node("unsynced", ORDER_COLUMNS),
        },
    }
    with_key_tests(manifest, "model.acme.fct_orders", "order_id")
    with path.open("r+b") as builder:
        before = os.fstat(builder.fileno())
        warehouse.publish(
            run,
            manifest=manifest,
            export_models=("model.acme.fct_orders",) if syncs else (),
        )
        after = path.stat()
        assert (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino)
        assert stat.S_IMODE(after.st_mode) == 0o640
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o2750
        marker = json.loads((path.parent / ".publication.json").read_text())
        assert set(marker["files"]) == ({"fct_orders"} if syncs else set())
        builder.write(b"broken builder inode")
        builder.flush()
        with duckdb.connect(str(served_path(warehouse)), read_only=True) as reader:
            assert reader.execute(
                "select net_sales from marts.unsynced"
            ).fetchone() == (7,)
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
operations = ('rewrite', 'chmod', 'rename', 'unlink', 'replace')
common = """
import json, sys
from pathlib import Path
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import prepare_sync_inputs
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
store = DuckdbWarehouse(build_path=Path('/tmp/build.duckdb'), marts=Path('/tmp/marts'))
"""
def worker(code):
    subprocess.run(worker_command([sys.executable, '-c', common+code, run]), check=True)
if SYNCS:
    worker("prepare_sync_inputs(WarehouseConfig(type='duckdb', settings={}))")
worker("store.dbt_environment(sys.argv[1])")
build = """
import sys
from pathlib import Path
import duckdb
path = Path('/tmp/marts')/sys.argv[1]
with duckdb.connect() as connection:
    for name in ('synced', 'rewrite', 'chmod', 'rename', 'unlink', 'replace'):
        connection.sql('select 7 as value').write_parquet(str(path/(name+'.parquet')))
"""
subprocess.run(prefix+[build, run], check=True)
manifest = {'metadata': {'project_name': 'acme'}, 'nodes': {}}
for name in ('synced', *operations):
    manifest['nodes']['model.acme.'+name] = {
        'resource_type': 'model', 'package_name': 'acme', 'alias': name,
        'fqn': ['acme', 'marts', name],
        'config': {'materialized': 'external', 'contract': {'enforced': True}},
        'columns': {'value': {'data_type': 'integer',
                             'data_tests': ['unique', 'not_null']}},
    }
models = ('model.acme.synced',) if SYNCS else ()
with_key_tests(manifest, 'model.acme.synced', 'value')
worker('manifest = json.loads('+repr(json.dumps(manifest))+')\n'
       'store.publish(sys.argv[1], manifest=manifest, export_models='+repr(models)+')')
attack = """
import errno, sys
from pathlib import Path
p = Path('/tmp/marts')/sys.argv[1]/(sys.argv[2]+'.parquet')
if sys.argv[2] == 'replace':
    replacement = p.parent.parent/'replacement.parquet'
    replacement.write_bytes(b'changed')
try:
    if sys.argv[2] == 'rewrite':
        p.write_bytes(b'changed')
    elif sys.argv[2] == 'chmod':
        p.chmod(0o666)
    elif sys.argv[2] == 'rename':
        p.rename(p.with_name('renamed.parquet'))
    elif sys.argv[2] == 'unlink':
        p.unlink()
    else:
        replacement.replace(p)
except PermissionError as error:
    assert error.errno in (errno.EACCES, errno.EPERM), (sys.argv[2], error)
else:
    raise AssertionError('step changed a served unsynced mart: '+sys.argv[2])
"""
for operation in operations:
    subprocess.run(prefix+[attack, run, operation], check=True)
if SYNCS:
    worker("""
import subprocess
from metrics_book_runner.identity import lane_command
path = store.marts/sys.argv[1]/'synced.parquet'
allowed = "from pathlib import Path; assert Path(" + \
    repr(str(path)) + ").read_bytes()[:4] == b'PAR1'"
subprocess.run(lane_command(1003, [sys.executable, '-c', allowed]), check=True)
for operation in ('rewrite', 'chmod', 'rename', 'unlink', 'replace'):
    path = path.with_name(operation+'.parquet')
    probe = "from pathlib import Path; Path("+repr(str(path))+").read_bytes()"
    result = subprocess.run(lane_command(1003, [sys.executable, '-c', probe]),
                            capture_output=True)
    assert result.returncode == 1, (operation, result.stderr)
    assert b'PermissionError: [Errno 13]' in result.stderr, (operation, result.stderr)
""")
worker("""
import duckdb
run = Path('/tmp/marts')/sys.argv[1]
assert run.stat().st_mode & 0o7777 == 0o2750
for operation in ('rewrite', 'chmod', 'rename', 'unlink', 'replace'):
    assert (run/(operation+'.parquet')).stat().st_uid == 1001, operation
marker = json.loads((run/'.publication.json').read_text())
assert set(marker['files']) == ({'synced'} if SYNCS else set())
with duckdb.connect(str(store._serve_path(sys.argv[1])), read_only=True) as reader:
    for operation in ('rewrite', 'chmod', 'rename', 'unlink', 'replace'):
        query = 'select value from marts."'+operation+'"'
        assert reader.execute(query).fetchone() == (7,), operation
""")
print('served-unsynced-refused')
'''
    script = script.replace("HELPER", inspect.getsource(with_key_tests))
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


@pytest.mark.parametrize("change", ["folder", "mart", "metadata_mode", "metadata_link"])
def test_rollback_refuses_an_unsealed_generation(
    duckdb_warehouse: DuckdbWarehouse, change: str
) -> None:
    warehouse = duckdb_warehouse
    previous, current = (str(uuid4()) for _ in range(2))
    for run in (previous, current):
        write_duckdb_run(warehouse.marts, run, 7)
        warehouse.publish(run, manifest=PUBLISH_MANIFEST, export_models=())
    folder = warehouse.marts / previous
    if change.startswith("metadata"):
        target = folder / ".marts.json"
        if change == "metadata_link":
            os.link(target, folder / "linked_metadata")
        else:
            target.chmod(0o664)
    else:
        target = folder if change == "folder" else folder / "fct_orders.parquet"
        target.chmod(0o2770 if change == "folder" else 0o664)
    history = (warehouse.anfra_config / "served.json").read_bytes()
    with pytest.raises(WarehouseError, match="export_unsealed_generation") as caught:
        warehouse.rollback()
    assert caught.value.field == "source_run_id"
    assert caught.value.value == previous
    assert caught.value.rule and caught.value.suggestion
    assert warehouse.current_run() == current
    assert (warehouse.anfra_config / "served.json").read_bytes() == history
