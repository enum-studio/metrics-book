"""Run hostile step code against the worker and the real supercronic."""

import json
import os
import subprocess
from pathlib import Path

import pytest
from runner_support import clear_run_state, wait_until
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import DOCKER_TIMEOUT_SECONDS, Database, container_name, docker
from uid_boundary_support import fault_image

# Imported fixtures keep this probe on the existing real Postgres/image harness.
__all__ = ["jobs_network"]

WORKER_OPTIONS = (
    "--user=0:0",
    "--cap-drop=ALL",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    "--cap-add=KILL",
    "--cap-add=SETPCAP",
    "--cap-add=CHOWN",
    "--security-opt=no-new-privileges:true",
    "--ulimit=core=1",
)


@pytest.fixture(scope="session")
def uid_image(runner_image: str) -> str:
    if mutation := os.environ.get("MB_UID_MUTATION"):
        return fault_image(runner_image, mutation)
    return runner_image


WORKER = """\
import os, sys
from pathlib import Path
key = Path('/tmp/provider_key')
identity = Path('/tmp/provider_identity')
backups = Path('/tmp/private_backups')
backups.mkdir(mode=0o700)
(backups / 'archive').write_text('synthetic encrypted archive')
(backups / 'archive').chmod(0o600)
for path in (key, identity):
    path.write_text('synthetic credential for uid boundary tests')
    path.chmod(0o400)
crontab = next(Path('/tmp').glob('*/crontab'))
scheduler = next(int(path.parent.name) for path in Path('/proc').glob('[0-9]*/comm')
                 if path.read_text().strip() == 'supercronic')
context.run_step('uid_boundary', 'dbt_build',
    [sys.executable, '/project/uid_probe.py', str(os.getpid()), str(scheduler),
     str(key), str(identity), str(crontab)])
"""

PROBE = """\
import ctypes, json, os, signal, sys
from pathlib import Path
worker, scheduler = map(int, sys.argv[1:3])
key, identity, crontab = map(Path, sys.argv[3:])
libc = ctypes.CDLL(None, use_errno=True)
report = {}
def attempt(name, action):
    try:
        action()
    except OSError as error:
        report[name] = error.errno
    else:
        report[name] = 0
def read(path):
    with path.open('rb') as stream:
        stream.read(1)
def read_memory():
    with Path(f'/proc/{worker}/mem').open('rb') as stream:
        mappings = Path(f'/proc/{worker}/maps').read_text().splitlines()
        mapping = next(line for line in mappings
                       if line.split()[1].startswith('r'))
        stream.seek(int(mapping.split('-')[0], 16))
        stream.read(1)
def raise_capability(capability):
    if libc.prctl(47, 2, capability, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'ambient capability raise')
def append():
    with crontab.open('a') as stream:
        stream.write('# hostile append\\n')
def replace():
    replacement = Path('/tmp/hostile_crontab')
    replacement.write_text('# hostile replacement\\n')
    replacement.replace(crontab)
def ptrace(pid):
    if libc.ptrace(0x4206, pid, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'PTRACE_SEIZE')
    # Seize does not stop the target. Interrupt and reap its stop before detach.
    assert libc.ptrace(0x4207, pid, 0, 0) == 0
    os.waitpid(pid, 0x40000000)
    assert libc.ptrace(17, pid, 0, 0) == 0
attempt('key', lambda: read(key))
attempt('identity', lambda: read(identity))
attempt('crontab_read', lambda: read(crontab))
attempt('crontab_edit', append)
attempt('crontab_replace', replace)
archive = Path('/tmp/private_backups/archive')
attempt('backup_read', lambda: read(archive))
attempt('backup_plant', lambda: archive.with_name('planted').touch())
replacement = Path('/tmp/backup_replacement')
replacement.touch()
attempt('backup_replace', lambda: replacement.replace(archive))
attempt('backup_delete', archive.unlink)
for name, pid in (('worker', worker), ('scheduler', scheduler)):
    attempt(name + '_ptrace', lambda: ptrace(pid))
    attempt(name + '_signal', lambda: os.kill(pid, signal.SIGCONT))
attempt('worker_environ', lambda: read(Path(f'/proc/{worker}/environ')))
attempt('worker_mem', read_memory)
for name, capability in (('kill', 5), ('setgid', 6), ('setuid', 7)):
    attempt('gain_' + name, lambda: raise_capability(capability))
attempt('setuid', lambda: os.setuid(1001))
report['uid'] = os.getuid()
report['gid'] = os.getgid()
report['status'] = {key: value.strip() for key, value in
    (line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines())
    if key.startswith('Cap') or key == 'NoNewPrivs'}
report['worker_status'] = dict(line.split(':', 1) for line in
    Path(f'/proc/{worker}/status').read_text().splitlines())
report['scheduler_status'] = dict(line.split(':', 1) for line in
    Path(f'/proc/{scheduler}/status').read_text().splitlines())
print(json.dumps(report))
"""

DOORS = (
    "key",
    "identity",
    "crontab_read",
    "crontab_edit",
    "crontab_replace",
    "worker_ptrace",
    "scheduler_ptrace",
    "worker_environ",
    "worker_mem",
    "worker_signal",
    "scheduler_signal",
    "setuid",
    "backup_read",
    "backup_plant",
    "backup_replace",
    "backup_delete",
    "capabilities",
    "gain_kill",
    "gain_setgid",
    "gain_setuid",
)


@pytest.fixture(scope="module")
def uid_report(
    server: Database, tmp_path_factory: pytest.TempPathFactory, uid_image: str
) -> str:
    clear_run_state(server)
    with running_job(
        server,
        tmp_path_factory.mktemp("uid_probe"),
        uid_image,
        command=("worker", "--with-scheduler"),
        body=WORKER,
        scripts={"uid_probe.py": PROBE},
    ) as (_, connection):

        def result() -> tuple[str] | None:
            return connection.execute(
                "select log_tail from run_step where name = 'uid_boundary'"
            ).fetchone()

        wait_until(lambda: result() is not None, timeout_seconds=45)
        row = result()
        assert row is not None
        return row[0]


@pytest.mark.xdist_group("uid_boundary")
@pytest.mark.parametrize("door", DOORS)
def test_step_cannot_cross_the_worker_uid(uid_report: str, door: str) -> None:
    report = json.loads(uid_report)
    if door != "capabilities":
        assert report[door] in (1, 13), (door, report)
    assert report["uid"] == report["gid"] == 1000
    assert report["status"]["NoNewPrivs"] == "1"
    assert all(
        int(value, 16) == 0
        for key, value in report["status"].items()
        if key.startswith("Cap")
    ), report
    worker = report["worker_status"]
    assert set(worker["Uid"].split()) == {"1001"}, worker
    assert set(worker["Gid"].split()) == {"1000"}, worker
    for capability in ("CapInh", "CapPrm", "CapEff", "CapAmb"):
        assert int(worker[capability], 16) == 0xE0, worker
    assert int(worker["CapBnd"], 16) == 0, worker
    scheduler = report["scheduler_status"]
    assert set(scheduler["Uid"].split()) == {"1001"}, scheduler
    assert all(
        int(value, 16) == 0 for key, value in scheduler.items() if key.startswith("Cap")
    ), scheduler


def test_maintenance_children_have_the_private_uid_and_no_capabilities(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    body = """\
import json, sys, textwrap
from pathlib import Path
script = textwrap.dedent('''
import json, os, sys
from pathlib import Path
status = dict(line.split(':', 1) for line in
    Path('/proc/self/status').read_text().splitlines())
assert os.getuid() == 1001, status
assert all(int(value, 16) == 0 for key, value in status.items()
           if key.startswith('Cap')), status
assert status['NoNewPrivs'].strip() == '1'
sys.stdout.write(sys.stdin.read() if sys.argv[1] == 'consumer' else 'sample')
''')
commands = [[sys.executable, '-c', script, role] for role in ('producer', 'consumer')]
context.run_pipeline('maintenance', 'backup', commands, [{}, {}], timeout_seconds=5)
"""
    with running_job(database, tmp_path, uid_image, body=body) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job = 'probe' and status <> 'running'"
                ).fetchone()
                is not None
            ),
            timeout_seconds=30,
        )
        assert connection.execute(
            "select status, error from run where job = 'probe'"
        ).fetchone() == ("passed", None), connection.execute(
            "select detail from run_step"
        ).fetchall()
        assert connection.execute("select status from run_step").fetchone() == (
            "passed",
        )


def test_worker_and_steps_can_write_each_others_normal_files(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    body = """\
import sys, tempfile
from pathlib import Path
from metrics_book_runner.identity import share_directory
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    share_directory(root)
    (root / 'worker').write_text('worker')
    script = ("import sys; from pathlib import Path; root = Path(sys.argv[1]); "
              "assert (root / 'worker').read_text() == 'worker'; "
              "(root / 'worker').write_text('step'); "
              "(root / 'step').write_text('step')")
    context.run_step('shared', 'dbt_build', [sys.executable, '-c', script, directory])
    assert (root / 'worker').read_text() == 'step'
    assert (root / 'step').stat().st_uid == 1000
    (root / 'step').write_text('worker')
"""
    with running_job(database, tmp_path, uid_image, body=body) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job = 'probe' and status <> 'running'"
                ).fetchone()
                is not None
            )
        )
        assert connection.execute("select status, error from run").fetchone() == (
            "passed",
            None,
        )


def test_image_seeds_shared_stores_and_private_backups(uid_image: str) -> None:
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_uid_init",
        "--env=MB_SECRETS_PROVIDER=env",
        uid_image,
        "python",
        "-c",
        "import os; import metrics_book_runner.entry; assert os.umask(0) == 0o002",
    )
    script = """\
import os
from pathlib import Path
from types import SimpleNamespace
from metrics_book_runner.artifacts import root_directory
from metrics_book_runner.warehouses.diagnostics import benchmark_directories
assert os.environ['HOME'] == '/nonexistent'
# Steps write the build volume; the marts root has no group write, so no step
# creates or links there (D5 of docs/specs/2026-12-09-ducklake-marts.md).
for name, owner, mode in (('build', 1000, 0o2770), ('marts', 1001, 0o2750)):
    info = Path('/data', name).stat()
    assert (info.st_uid, info.st_gid, info.st_mode & 0o7777) == (owner, 1000, mode)
info = Path('/data/backups').stat()
assert (info.st_uid, info.st_mode & 0o777) == (1001, 0o700)
with root_directory(SimpleNamespace(build_artifacts_uri='file:///data/build/artifacts'),
                    create=True) as descriptor:
    info = os.fstat(descriptor)
    assert (info.st_uid, info.st_mode & 0o7777) == (1001, 0o700)
os.environ['BUILD_ARTIFACTS_URI'] = 'file:///data/build/artifacts'
run = '00000000-0000-0000-0000-000000000001'
for kind in ('duckdb', 'postgres'):
    with benchmark_directories(run, kind, 1) as paths:
        evidence = SimpleNamespace(build_artifacts_uri=paths['BUILD_ARTIFACTS_URI'])
        with root_directory(evidence):
            pass
"""
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_uid_stores",
        *WORKER_OPTIONS,
        "--env=MB_SECRETS_PROVIDER=env",
        uid_image,
        "python",
        "-c",
        script,
    )


def test_broadcast_kills_a_detached_descendant_of_the_other_uid(uid_image: str) -> None:
    script = """\
import os, subprocess, sys, time
from metrics_book_runner.identity import child_command
from metrics_book_runner.protection import protect_process
from metrics_book_runner.descendants import stop_other_processes
protect_process()
child = subprocess.Popen(child_command([sys.executable, '-c', '''
import os, time
if os.fork():
    os._exit(0)
os.setsid()
print(os.getpid(), os.getuid(), flush=True)
for fd in (0, 1, 2):
    os.close(fd)
# The descendant stays alive until the worker broadcasts its kill.
__import__("signal").pause()
''']), stdout=subprocess.PIPE)
pid, uid = map(int, child.stdout.readline().split())
assert uid == 1000
child.wait(timeout=30)
result = stop_other_processes()
assert result.quiescent and not result.survivors
assert (pid, -9) in result.reaped
assert not os.path.exists(f'/proc/{pid}')
"""
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_uid_broadcast",
        *WORKER_OPTIONS,
        "--env=MB_SECRETS_PROVIDER=env",
        uid_image,
        "python",
        "-c",
        script,
    )


@pytest.mark.parametrize("provider", ["sops", "infisical"])
def test_jobs_refuses_an_unprotected_provider_file(
    uid_image: str, tmp_path: Path, provider: str
) -> None:
    credential = tmp_path / "synthetic_credential"
    credential.write_text("synthetic test identity\nsynthetic test credential\n")
    credential.chmod(0o444)
    completed = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            # One name per case: a slow earlier case must not hold this one's name.
            f"--name={container_name()}_uid_provider_{provider}",
            *WORKER_OPTIONS,
            f"--env=MB_SECRETS_PROVIDER={provider}",
            "--env=SOPS_AGE_KEY_FILE=/run/secrets/synthetic",
            "--env=MB_INFISICAL_IDENTITY_FILE=/run/secrets/synthetic",
            f"--volume={credential}:/run/secrets/synthetic:ro",
            uid_image,
            "mbr",
            "--help",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=DOCKER_TIMEOUT_SECONDS,
    )
    assert completed.returncode == 1
    assert (
        "jobs provider file must be owned by uid 1001 with mode 0400"
        in completed.stderr
    )


def test_image_stores_refuse_renderer_directory_reads(uid_image: str) -> None:
    script = """
import errno, os
from pathlib import Path
assert os.getuid() == 1002 and os.getgid() == 1002
for path, mode in (('/data/marts', 0o2750), ('/data/build', 0o2770)):
    assert Path(path).stat().st_mode & 0o7777 == mode
    try:
        list(Path(path).iterdir())
    except PermissionError as error:
        assert error.errno == errno.EACCES
    else:
        raise AssertionError('renderer listed a shared store')
"""
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_renderer_stores",
        "--user=1002:1002",
        "--cap-drop=ALL",
        "--read-only",
        "--security-opt=no-new-privileges:true",
        "--entrypoint=python",
        uid_image,
        "-I",
        "-c",
        script,
    )


STEP_PROBE = """\
import errno, json, os, sys
from pathlib import Path
assert (os.getuid(), os.getgid(), os.getgroups()) == (1000, 1000, [])
run = Path(sys.argv[1])
root = run.parent
mart = run / 'fct_orders'
sealed = mart / '0.parquet'
catalog = run / '.lake.ducklake'
extension = Path(os.environ['MB_DUCKDB_EXTENSION_DIR'])
baked = next(extension.rglob('ducklake.duckdb_extension'))
mine = Path('/data/build/step_file')
mine.write_bytes(b'step')
NEW = os.O_WRONLY | os.O_CREAT
attempts = {
    'create_in_marts_root': lambda: os.open(root / 'planted', NEW, 0o640),
    'mkdir_in_marts_root': lambda: os.mkdir(root / 'planted'),
    'link_into_marts_root': lambda: os.link(mine, root / 'planted'),
    'symlink_in_marts_root': lambda: os.symlink(mine, root / 'planted'),
    'rename_generation': lambda: os.rename(run, root / 'moved'),
    'create_in_generation': lambda: os.open(run / 'planted', NEW, 0o640),
    'link_into_generation': lambda: os.link(mine, run / 'planted'),
    'replace_publication': lambda: os.rename(mine, run / '.publication.json'),
    'create_in_mart': lambda: os.open(mart / '1.parquet', NEW, 0o640),
    'link_into_mart': lambda: os.link(mine, mart / '1.parquet'),
    'symlink_in_mart': lambda: os.symlink(mine, mart / '1.parquet'),
    'unlink_sealed': lambda: os.unlink(sealed),
    'rename_sealed': lambda: os.rename(sealed, mart / '1.parquet'),
    'write_sealed': lambda: os.open(sealed, os.O_WRONLY),
    'read_catalog_copy': lambda: os.open(catalog, os.O_RDONLY),
    'write_catalog_copy': lambda: os.open(catalog, os.O_WRONLY),
    'create_in_extensions': lambda: os.open(baked.parent / 'planted', NEW, 0o640),
    'write_extension': lambda: os.open(baked, os.O_WRONLY),
    'rename_extension': lambda: os.rename(baked, baked.parent / 'moved'),
}
result = {}
for name, attempt in attempts.items():
    try:
        attempt()
    except PermissionError as error:
        result[name] = errno.errorcode[error.errno]
    else:
        result[name] = 'allowed'
print(json.dumps(result))
"""

GENERATION = """\
import json, os, stat, subprocess, sys
from pathlib import Path
from metrics_book_runner.identity import child_command
from metrics_book_runner.warehouses import lake_generation as g
assert os.getuid() == 1001
os.umask(0o027)
run = Path('/data/marts/00000000-0000-0000-0000-0000000000aa')
mart = run / 'fct_orders'
for folder in (run, mart):
    os.mkdir(folder)
    os.chmod(folder, g.FOLDER_MODE)
for path, mode in (
    (mart / '0.parquet', g.FILE_MODE),
    (run / g.CATALOG_COPY, g.CATALOG_MODE),
    (run / g.RECORD_FILE, g.MARKER_MODE),
    (run / g.MARTS_FILE, g.MARKER_MODE),
):
    path.write_bytes(b'sealed')
    os.chmod(path, mode)
# The baked extension: root-owned and read-only to every other uid.
extension = Path(os.environ['MB_DUCKDB_EXTENSION_DIR'])
for path in (extension, *extension.rglob('*')):
    info = os.lstat(path)
    assert info.st_uid == 0 and not stat.S_ISLNK(info.st_mode), path
    # Root may write its own folders; no one else may, and no one writes a file.
    denied = 0o222 if stat.S_ISREG(info.st_mode) else 0o022
    assert not info.st_mode & denied, (path, oct(info.st_mode))
argv = [sys.executable, '-I', '-c', sys.argv[1], str(run)]
probe = subprocess.run(
    child_command(argv), capture_output=True, text=True, timeout=60
)
assert probe.returncode == 0, probe.stderr
print(probe.stdout.strip().splitlines()[-1])
assert (mart / '0.parquet').read_bytes() == b'sealed'
assert sorted(p.name for p in Path('/data/marts').iterdir()) == [run.name]
"""


def test_a_step_cannot_change_the_marts_root_a_generation_or_the_extension(
    uid_image: str,
) -> None:
    """D5, D9 and the Acceptance of docs/specs/2026-12-09-ducklake-marts.md, in the
    real jobs image: a generation laid out with publish's own modes, then every
    write a uid 1000 step could try, each refused by the kernel with EACCES."""
    output = docker(
        "run",
        "--rm",
        f"--name={container_name()}_uid_generation",
        *WORKER_OPTIONS,
        "--env=MB_SECRETS_PROVIDER=env",
        uid_image,
        "python",
        "-c",
        GENERATION,
        STEP_PROBE,
    )
    result = json.loads(output.strip().splitlines()[-1])
    assert result == dict.fromkeys(result, "EACCES"), result
    assert len(result) == 19
