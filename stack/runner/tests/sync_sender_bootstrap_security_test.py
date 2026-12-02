"""Freeze the real setpriv at exec before it can switch to the sender uid."""

from pathlib import Path

from runner_support import wait_until
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]


def test_sender_setpriv_keeps_credential_pipe_private_at_exec(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    wrapper = """
import ctypes,os,sys
from metrics_book_runner.identity import sync_command
command = sync_command('metrics_book_runner.jobs.sync',
    state_uri='file:///private/state', credential_fd=int(sys.argv[1]))
# Only the trusted test parent traces this child, to stop the actual ELF exec
# before setpriv's first instruction. The attacker is a separate untraced peer.
libc = ctypes.CDLL(None, use_errno=True)
if libc.ptrace(0,0,None,None) != 0: raise OSError(ctypes.get_errno(),'traceme')
os.execv(command[0],command)
"""
    attacker = """
import os,stat,sys
from pathlib import Path
pid,fd = sys.argv[1:]
binary = Path('/usr/bin/setpriv').resolve().stat()
assert (stat.S_IMODE(binary.st_mode),binary.st_uid) == (0o711,0)
lines = Path('/proc/'+pid+'/status').read_text().splitlines()
status = dict(line.split(':',1) for line in lines)
assert set(status['Uid'].split()) == {str(os.geteuid())} == {'1001'}
argv = Path('/proc/'+pid+'/cmdline').read_bytes().split(b'\\0')
assert argv[0] == b'/usr/bin/setpriv'
try:
    descriptor = os.open('/proc/'+pid+'/fd/'+fd, os.O_RDONLY | os.O_NONBLOCK)
except PermissionError:
    pass
else:
    os.close(descriptor)
    raise AssertionError('sender_pipe_open_at_setpriv_exec')
"""
    sender = tmp_path / "sender.py"
    sender.write_text(
        "import os\n"
        "assert os.geteuid() == 1003\n"
        "assert os.environ['DESTINATION__CONTACTS__TOKEN'] == 'synthetic'\n"
        "print('scoped')\n"
    )
    body = """
import ctypes,os,signal,subprocess,sys
from metrics_book_runner.identity import start_with_credentials
descriptors = []
def command(fd):
    descriptors.append(fd)
    return [sys.executable,'-I','/project/trace_sender.py',str(fd)]
child = start_with_credentials(command, environment={'PATH':os.defpath},
    credentials={'DESTINATION__CONTACTS__TOKEN':'synthetic'},
    stdout=subprocess.PIPE,stderr=subprocess.PIPE)
libc = ctypes.CDLL(None, use_errno=True)
detached = False
try:
    pid,status = os.waitpid(child.pid,os.WUNTRACED)
    assert pid == child.pid and os.WIFSTOPPED(status)
    assert os.WSTOPSIG(status) == signal.SIGTRAP
    subprocess.run([sys.executable,'-I','/project/sender_attacker.py',str(pid),
        str(descriptors[0])],env={'PATH':os.defpath},check=True)
    assert libc.ptrace(17,pid,None,None) == 0
    detached = True
    output,error = child.communicate(timeout=10)
    assert child.returncode == 0 and output == b'scoped\\n',error
finally:
    if not detached: assert libc.ptrace(17,child.pid,None,None) == 0
    if child.poll() is None: child.kill()
    child.wait(timeout=10)
"""
    with running_job(
        database,
        tmp_path,
        uid_image,
        body=body,
        scripts={"trace_sender.py": wrapper, "sender_attacker.py": attacker},
        pids_limit=512,
        use_init=True,
        security_options=(
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
            f"--volume={sender}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
        ),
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
