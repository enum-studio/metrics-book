"""A same-uid job probes the relaunched worker before Python protection."""

from pathlib import Path

from lane_environment_support import FIRST, SECOND, lane_project
from runner_support import wait_until
from sync_adapter_test_support import adapter_mount
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]


def test_job_cannot_read_restarted_worker_credentials(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    definitions = lane_project(tmp_path / "definitions")
    names = {
        FIRST,
        SECOND,
        "DATABASE_URL",
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
        "VICTORIAMETRICS_PASSWORD",
        "GATUS_TOKEN",
    }
    worker = """
import ctypes,json,os,signal,stat,sys,time
from pathlib import Path
pid = os.getpid()
binary = Path(sys.executable).resolve().stat()
# This records kernel protection before entry.py or protect_process() runs.
Path('/control/exec_'+str(pid)).write_text(json.dumps({
    'dumpable': ctypes.CDLL(None).prctl(3,0,0,0,0), 'uid': os.geteuid(),
    'binary_mode': stat.S_IMODE(binary.st_mode), 'binary_owner': binary.st_uid}))
with Path('/control/pids').open('a') as output: output.write(str(pid)+'\\n')
# Hold the vulnerable point deterministically instead of racing Python startup.
os.kill(pid, signal.SIGSTOP)
from metrics_book_runner import entry
assert all(name in os.environ for name in NAMES)
Path('/control/ready_' + str(pid)).touch()
while True: time.sleep(.01)
""".replace("NAMES", repr(names))
    attacker = """
import json,os,signal,sys,time
from pathlib import Path
def failed(kind,error,traceback):
    Path('/control/probe_error').write_text(kind.__name__)
    for pid in Path('/control/pids').read_text().splitlines():
        try:
            os.kill(int(pid), signal.SIGCONT)
        except ProcessLookupError:
            continue
    while True:
        os.kill(os.getppid(), signal.SIGTERM)
        time.sleep(.01)
sys.excepthook = failed
def wait_for(predicate):
    while not predicate(): time.sleep(.01)
def stopped(pid):
    return '\\nState:\\tT' in Path('/proc/'+pid+'/status').read_text()
def assert_private_from_exec(pid):
    initial = json.loads(Path('/control/exec_'+pid).read_text())
    assert initial['uid'] == os.geteuid() == 1001
    assert initial['dumpable'] in (0,2)
    assert (initial['binary_mode'], initial['binary_owner']) == (0o711,0)
    argv = Path('/proc/'+pid+'/cmdline').read_bytes().split(b'\\0')
    assert b'--mb-sync-credentials-fd' in argv
    fd = argv[argv.index(b'--mb-sync-credentials-fd')+1].decode()
    try:
        descriptor = os.open('/proc/'+pid+'/fd/'+fd, os.O_RDONLY | os.O_NONBLOCK)
    except PermissionError:
        return
    os.close(descriptor)
    raise AssertionError('credential_pipe_open_before_python_protection')
pids = Path('/control/pids')
wait_for(lambda: pids.exists() and pids.read_text().splitlines())
first = pids.read_text().splitlines()[0]
wait_for(lambda: stopped(first))
assert_private_from_exec(first)
os.kill(int(first), signal.SIGCONT)
wait_for(lambda: Path('/control/ready_'+first).exists())
os.kill(int(first), signal.SIGKILL)
wait_for(lambda: len(pids.read_text().splitlines()) == 2)
second = pids.read_text().splitlines()[1]
assert second != first
wait_for(lambda: stopped(second))
assert_private_from_exec(second)
leaked = set()
try:
    raw = Path('/proc/'+second+'/environ').read_bytes()
    leaked.update(item.split(b'=',1)[0].decode() for item in raw.split(b'\\0') if item)
except PermissionError:
    pass
argv = Path('/proc/'+second+'/cmdline').read_bytes().split(b'\\0')
if b'--mb-sync-credentials-fd' in argv:
    fd = argv[argv.index(b'--mb-sync-credentials-fd')+1].decode()
    try:
        descriptor = os.open('/proc/'+second+'/fd/'+fd, os.O_RDONLY | os.O_NONBLOCK)
    except PermissionError:
        pass
    else:
        try:
            leaked.update(json.loads(os.read(descriptor,16385)))
        finally:
            os.close(descriptor)
leaked.intersection_update(NAMES)
Path('/control/leaked').write_text(json.dumps(sorted(leaked)))
os.kill(int(second), signal.SIGCONT)
if not leaked: wait_for(lambda: Path('/control/ready_'+second).exists())
while True:
    os.kill(os.getppid(), signal.SIGTERM)
    time.sleep(.01)
""".replace("NAMES", repr(names))
    body = """
import json,os,signal,sys
from pathlib import Path
from metrics_book_runner.cli import supervise
mbr = Path(sys.executable).with_name('mbr')
shebang = mbr.read_text().splitlines()[0]
assert shebang.startswith('#!')
assert Path(shebang[2:]).resolve() == Path(sys.executable).resolve()
probe = Path('/control/mbr')
script = mbr.read_text()
assert 'from metrics_book_runner.entry import main' in script
probe.write_text(script.replace(
    'from metrics_book_runner.entry import main',
    Path('/project/worker_probe.py').read_text()))
probe.chmod(0o755)
os.environ.update(dict.fromkeys(NAMES - {'DATABASE_URL'}, 'synthetic'))
handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT,signal.SIGTERM)}
try:
    assert supervise([
        [str(probe), 'sync-worker'],
        [sys.executable, '-I', '/project/attacker_probe.py', 'worker'],
    ], project=context.project) == 143
finally:
    for sig, handler in handlers.items(): signal.signal(sig, handler)
assert not Path('/control/probe_error').exists()
assert json.loads(Path('/control/leaked').read_text()) == []
""".replace("NAMES", repr(names))
    with running_job(
        database,
        tmp_path,
        uid_image,
        body=body,
        scripts={
            "syncs.yml": (definitions / "syncs.yml").read_text(),
            "worker_probe.py": worker,
            "attacker_probe.py": attacker,
        },
        extra_secrets=dict.fromkeys((FIRST, SECOND), "synthetic"),
        security_options=(adapter_mount(tmp_path),),
        pids_limit=512,
        use_init=True,
    ) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job='probe' "
                    "and finished_at is not null"
                ).fetchone()
                is not None
            )
        )
        assert connection.execute(
            "select status from run where job='probe'"
        ).fetchone() == ("passed",)
