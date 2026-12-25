"""Exercise sync identity, dlt state and lane cleanup in the core jobs image."""

import json
import subprocess
from dataclasses import replace
from pathlib import Path

import psycopg
import pytest
import test_secret_reach_security_test as reach
import yaml
from runner_support import REPOSITORY, wait_until
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database, container_name, docker
from uid_boundary_security_test import WORKER_OPTIONS, uid_image

from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner.context import JobContext, SyncEnvironmentPolicy
from metrics_book_runner.lock import take_build_lock

__all__ = ["jobs_network", "uid_image"]
pytestmark = pytest.mark.usefixtures("registered_sync_adapter")


def test_selected_sync_environment(
    context: JobContext, monkeypatch: pytest.MonkeyPatch
) -> None:
    names = (
        "DESTINATION__FIRST__TOKEN",
        "DESTINATION__SECOND__TOKEN",
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
    )
    entries = yaml.safe_load((context.project.root / "secrets.yml").read_text())
    collisions = ("DBT_ENV_SECRET_DEST_A", "SOURCES__SHOP__DEST_B")
    for name in (*names[:2], *collisions):
        entries.append(
            dict(
                name=name,
                used_by=["jobs"],
                description="Synthetic",
                required=True,
                rotate_days=90,
            )
        )
    for name in (*names, *collisions):
        monkeypatch.setenv(name, "synthetic-value")
    (context.project.root / "secrets.yml").write_text(yaml.safe_dump(entries))
    # The manifest admits a sync destination name only while syncs.yml declares it.
    declared = [
        {
            "name": name,
            "owner": "@owner",
            "principal": "sync_" + name,
            "model": "model.project.customers",
            "columns": {"id": "id"},
            "primary_key": ["id"],
            "trigger": "manual",
            "destination": {
                "adapter": "test_contacts",
                "origin": "https://example.com",
                "secret_names": [secret],
            },
        }
        for name, secret in zip(("first", "second"), names[:2], strict=True)
    ]
    (context.project.root / "syncs.yml").write_text(
        yaml.safe_dump({"version": 1, "syncs": declared})
    )
    definitions = tuple(
        SyncDefinition(
            name,
            "owner",
            "sync_" + name,
            "model.project.customers",
            {"id": "id"},
            ("id",),
            SyncDestination("test_contacts", "https://example.com", (secret,)),
            "manual",
            SyncLimits(),
        )
        for name, secret in zip(("first", "second"), names[:2], strict=True)
    )
    context.project = replace(
        context.project,
        syncs=definitions,
        stack=replace(
            context.project.stack,
            warehouse=replace(context.project.stack.warehouse, type="postgres"),
        ),
    )
    context.sync_environment = SyncEnvironmentPolicy(
        frozenset(names[2:4]), frozenset({names[4]})
    )
    first, second = definitions
    destination = replace(first.destination, secret_names=("SOURCES__SHOP__DEST_B",))
    invalid = replace(first, destination=destination)
    context.project = replace(context.project, syncs=(invalid, second))
    with pytest.raises(ValueError, match="sync_destination_names"):
        context._step_environment("first", "sync", None)
    context.project = replace(context.project, syncs=definitions)
    for name, secret in zip(("first", "second"), names[:2], strict=True):
        environment = context._step_environment(name, "sync", None)
        assert set(environment) & set(names) == {secret, *names[2:]}
        with pytest.raises(ValueError, match="cannot receive"):
            context._step_environment(
                name,
                "sync",
                {names[1] if name == "first" else names[0]: "synthetic-value"},
            )
    for kind in ("dbt_build", "lineage", "dlt_pipeline"):
        assert not set(context._step_environment("shop", kind, None)) & set(names)
    with pytest.raises(ValueError, match="sync_environment"):
        context._step_environment("missing", "sync", None)
    context.sync_environment = None
    for kind in ("dbt_build", "lineage", "dlt_pipeline"):
        assert not set(context._step_environment("shop", kind, None)) & set(names)

    context.benchmark_environment = {key: "synthetic-value" for key in names}
    for kind in ("dbt_build", "lineage", "dlt_pipeline"):
        assert not set(context._step_environment("shop", kind, None)) & set(names)
    with pytest.raises(ValueError, match="sync_environment"):
        context._step_environment("first", "sync", None)

    context.benchmark_environment = None
    colliding = replace(first.destination, secret_names=collisions)
    context.project = replace(
        context.project, syncs=(replace(first, destination=colliding), second)
    )
    for kind in ("dbt_build", "lineage", "dlt_pipeline"):
        assert not set(context._step_environment("shop", kind, None)) & set(collisions)


PRELUDE = """
import ctypes, json, os, signal, subprocess, sys, time
from pathlib import Path
from metrics_book_runner.identity import (
    child_command, lane_command, render_command, sync_command, start_sync)
from metrics_book_runner.protection import protect_process
from metrics_book_runner.descendants import lane_processes, stop_other_processes
protect_process()
python = sys.executable
def wait_file(path):
    until = time.monotonic() + 10
    while not path.exists():
        assert time.monotonic() < until, 'child readiness deadline'
        time.sleep(.01)
def start_action(arguments, environment={}):
    return start_sync(arguments, action=True, environment=environment)
def as_uid(uid):
    return lambda argv: lane_command(uid, argv)
def launch(command, body, *args):
    if command is start_action:
        return start_action(['hold', body])
    if command is start_sync:
        return start_sync(['hold', body], state_uri='file:///private/guard/state',
                          environment={})
    return subprocess.Popen(
        command([python, '-I', '-c', body, *map(str, args)]),
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
"""

ISOLATION = r'''
from metrics_book_runner.protection import observe_sync_state
# A peer-planted global config must not be parsed by the sync child.
Path('/tmp/dlt').mkdir(mode=0o777)
Path('/tmp/dlt/config.toml').write_text('not valid TOML')
# Run the trusted sync setup in a core module using isolated imports.
child = start_sync(
    ['prepare', 'file:///private/guard/state', 'customers'],
    state_uri='file:///private/guard/state',
    environment={'DESTINATION__TEST__TOKEN': 'synthetic-sync-token'})
assert child.stdin is not None and child.stdout is not None
line = child.stdout.readline()
assert line == b'ready\n', child.stderr.read() if not line else 'invalid readiness'
try:
    extra = start_sync(['hold', 'pass'], state_uri='file:///private/guard/state',
                       environment={})
except ValueError as error:
    assert str(error) == 'sync_lane_not_quiescent'
else:
    extra.communicate(timeout=5)
    raise AssertionError('occupied sync lane admitted another child')
pid = child.pid
Path('/tmp/sync_pid').write_text(str(pid))
wait_file(Path('/tmp/environment_checked'))
assert os.waitpid(int(Path('/tmp/environment_checked').read_text()), 0)[1] == 0
package, descriptor = json.loads(child.stdout.readline())
probe = r"""
import ctypes, errno, json, os, signal, sys
from pathlib import Path
pid = int(sys.argv[1])
package = Path(sys.argv[2])
descriptor = int(sys.argv[3])
Path('/tmp/peer_' + str(os.getuid())).touch()
until = __import__('time').monotonic() + 5
while not all(Path('/tmp/peer_' + str(uid)).exists()
              for uid in (1000, 1002, 1004, 1005, 1006)):
    assert __import__('time').monotonic() < until
    __import__('time').sleep(.01)
assert os.getuid() in (1000, 1002, 1004, 1005, 1006) and os.getgroups() == []
from metrics_book_runner.descendants import process_status
assert not any(int(v, 16) for k, v in process_status().items() if k.startswith(b'Cap'))
results = []
def denied(action):
    try:
        action()
    except OSError as error:
        assert error.errno in (errno.EACCES, errno.EPERM), error.errno
    else:
        raise AssertionError('peer crossed sync boundary')
def read(path):
    with Path(path).open('rb') as stream:
        stream.read(1)
for leaf in ('environ', 'mem', 'fd'):
    if leaf == 'fd':
        denied(lambda: list(Path(f'/proc/{pid}/fd').iterdir()))
    else:
        denied(lambda: read(f'/proc/{pid}/{leaf}'))
denied(lambda: read(f'/proc/{pid}/fd/{descriptor}'))
denied(lambda: os.kill(pid, signal.SIGCONT))
libc = ctypes.CDLL(None, use_errno=True)
assert libc.ptrace(0x4206, pid, 0, 0) == -1
assert ctypes.get_errno() == errno.EPERM
root = Path('/private/guard/state')
link = Path('/tmp/attack_' + str(os.getuid()))
link.symlink_to(package)
denied(lambda: link.replace(package))
for action in (lambda: list(root.iterdir()), lambda: (root/'forged').touch(),
               lambda: root.rename('/private/replaced'),
               lambda: Path('/private/guard').rename('/private/replaced'),
               lambda: (root/'injected_link').symlink_to('/tmp'),
               lambda: (root/'customers').unlink(),
               lambda: read(package),
               lambda: package.write_text('forged'),
               lambda: Path('/tmp/peer_' + str(os.getuid())).replace(package),
               lambda: package.parent.rename(package.parent.with_name('replaced_jobs')),
               lambda: package.unlink()):
    denied(action)
print('denied')
"""
peers = [launch(command, probe, pid, package, descriptor)
         for command in (child_command, render_command, as_uid(1004), as_uid(1005),
                         as_uid(1006))]
for peer in peers:
    out, err = peer.communicate(timeout=15)
    assert peer.returncode == 0, err.decode()
    assert out.strip() == b'denied'
child.stdin.close()
assert child.wait(timeout=15) == 0, child.stderr.read().decode()
observation = subprocess.run(sync_command('metrics_book_runner.protection',
    ['observe', 'file:///private/guard/state', 'customers']),
    input=b'{"run_statuses":["failed"]}', capture_output=True, timeout=15)
assert observation.returncode == 0, observation.stderr.decode()
first = json.loads(observation.stdout)
assert first['pending'] and first['normalized_packages'] == 1
assert first['possible_ambiguity'] and first['bytes'] > 0
# The observer opens dlt again on every call. No cached projection is accepted.
second = subprocess.run(sync_command('metrics_book_runner.protection',
    ['observe', 'file:///private/guard/state', 'customers']),
    input=b'{"run_statuses":["passed"]}', capture_output=True, timeout=15)
assert second.returncode == 0, second.stderr.decode()
assert not json.loads(second.stdout)['possible_ambiguity']
corrupt = subprocess.run(sync_command('metrics_book_runner.protection',
    ['observe', 'file:///private/guard/state', 'corrupt']), input=b'{}',
    capture_output=True, timeout=15)
assert corrupt.returncode == 1 and corrupt.stdout == b''
assert corrupt.stderr == b'sync_observation_refused\n'
'''

# The action lane's child, against every other user of this container.
SENDERS = r'''
hold = "import sys; print('ready', flush=True); sys.stdin.buffer.read(1)"
child = start_action(['hold', hold],
                     {'CONNECTION__CRM__TOKEN': 'synthetic-action-token'})
assert child.stdout.readline() == b'ready\n'
try:
    start_action(['hold', 'pass'])
except ValueError as error:
    assert str(error) == 'action_lane_not_quiescent'
else:
    raise AssertionError('occupied action lane admitted another child')
# A sync starts beside it, and neither lane takes the other's child for its own.
peer = start_sync(['hold', hold], state_uri='file:///private/guard/state',
                  environment={'DESTINATION__TEST__TOKEN': 'synthetic-sync-token'})
assert peer.stdout.readline() == b'ready\n'
assert lane_processes('actions') == {child.pid}
assert lane_processes('sync') == {peer.pid}
# Each has a session of its own: within one, any user may send SIGCONT.
assert os.getsid(child.pid) == child.pid and os.getsid(peer.pid) == peer.pid
probe = r"""
import ctypes, errno, os, signal, sys
from pathlib import Path
pid = int(sys.argv[1])
def denied(action):
    try:
        action()
    except OSError as error:
        assert error.errno in (errno.EACCES, errno.EPERM), error.errno
    else:
        raise AssertionError('peer crossed action boundary')
for leaf in ('environ', 'mem', 'maps'):
    denied(lambda: Path(f'/proc/{pid}/{leaf}').open('rb').read(1))
denied(lambda: list(Path(f'/proc/{pid}/fd').iterdir()))
denied(lambda: os.kill(pid, signal.SIGCONT))
assert ctypes.CDLL(None, use_errno=True).ptrace(0x4206, pid, 0, 0) == -1
assert ctypes.get_errno() == errno.EPERM
print('denied')
"""
def refused(uid, pid):
    result = subprocess.run(lane_command(uid, [python, '-I', '-c', probe, str(pid)]),
                            capture_output=True, timeout=15, start_new_session=True)
    assert result.returncode == 0, (uid, result.stderr.decode())
    assert result.stdout.strip() == b'denied'
for uid in (1000, 1002, 1003, 1004, 1006):
    refused(uid, child.pid)
refused(1005, peer.pid)
# The credential is in no argument, which every user can read.
arguments = Path(f'/proc/{child.pid}/cmdline').read_bytes()
assert b'synthetic-action-token' not in arguments
for process in (child, peer):
    process.stdin.close()
    assert process.wait(timeout=15) == 0, process.stderr.read().decode()
'''

CLEANUP = r'''
lane = sys.argv[1]
others = [each for each in ('build', 'sync', 'actions', 'feeds') if each != lane]
commands = {'build': child_command, 'renderer': render_command,
    'sync': start_sync, 'actions': start_action, 'handler': as_uid(1004),
    'feeds': as_uid(1006)}
# Escaped grandchildren retain their stdout pipe until cleanup.
body = """
import os, sys, time
if os.fork(): os._exit(0)
os.setsid()
__import__('ctypes').CDLL(None).prctl(15, bytes([255]), 0, 0, 0)
if os.fork(): os._exit(0)
print(os.getpid(), flush=True)
time.sleep(120)
"""
peers = []
for other in others:
    peer = launch(commands[other], body)
    peers.append((other, peer, int(peer.stdout.readline())))
    peer.wait(timeout=3)
targets = []
for target in {'build': ('build', 'renderer'), 'sync': ('sync',),
               'actions': ('actions', 'handler'), 'feeds': ('feeds',)}[lane]:
    process = launch(commands[target], body)
    pid = int(process.stdout.readline())
    process.wait(timeout=3)
    targets.append((process, pid))
result = stop_other_processes(lane=lane)
assert result.quiescent and result.failed_lane == lane and not result.survivors, result
for other, _, peer_pid in peers:
    assert Path(f'/proc/{peer_pid}').exists(), other + ' lane was killed'
assert os.getuid() == 1001
for process, pid in targets:
    assert process.stdout.read() == b'', 'escaped child retained pipe'
    assert not Path(f'/proc/{pid}').exists()
for other, peer, _ in peers:
    assert stop_other_processes(lane=other).quiescent
    assert peer.stdout.read() == b''
'''

FAILURE = r'''
lane = sys.argv[1].split('_')[1]
mode = sys.argv[1].split('_')[0]
command = {'build': child_command, 'sync': start_sync, 'actions': start_action}[lane]
body = "import os,time; print(os.getpid(),flush=True); time.sleep(120)"
if mode == 'death':
    holder_script = """
import os, subprocess, sys, time
from metrics_book_runner.identity import child_command, start_sync
from metrics_book_runner.protection import protect_process
protect_process()
body = 'import os,time; print(os.getpid(),flush=True); time.sleep(120)'
child = (subprocess.Popen(child_command([sys.executable, '-I', '-c', body]))
         if sys.argv[1] == 'build' else start_sync(['hold', body],
         state_uri='file:///private/guard/state', environment={})
         if sys.argv[1] == 'sync' else start_sync(['hold', body],
         action=True, environment={}))
if sys.argv[1] != 'build':
    print(child.stdout.readline().decode(), end='', flush=True)
assert child.wait() == 0
"""
    holder = subprocess.Popen([python, '-I', '-c', holder_script, lane],
                              stdout=subprocess.PIPE)
    pid = int(holder.stdout.readline())
    holder.kill()
    holder.wait(timeout=5)
    assert Path(f'/proc/{pid}').exists(), 'parent death lost target'
else:
    target = launch(command, body)
    pid = int(target.stdout.readline())
    # A sibling with no capabilities cannot start the required UID reaper.
    # Targeted traversal in that sibling cannot reach this target either.
    observer = """
import json, sys
from dataclasses import asdict
from metrics_book_runner.descendants import stop_other_processes
from metrics_book_runner.protection import protect_process
protect_process()
print(json.dumps(asdict(stop_other_processes(lane=sys.argv[1]))))
"""
    result = subprocess.run(child_command([python, '-I', '-c', observer, lane],
        maintenance=True), capture_output=True, timeout=10)
    assert result.returncode == 0, result.stderr.decode()
    report = json.loads(result.stdout)
    assert report['failed_lane'] == lane and not report['quiescent']
    assert report['error'] == 'lane_reaper_failed' and pid in report['survivors']
    assert Path(f'/proc/{pid}').exists()
assert stop_other_processes(lane=lane).quiescent
assert not Path(f'/proc/{pid}').exists()
'''


UNSAFE = r"""
for uri in ('file:///tmp/unsafe', 'file:///data/build/unsafe',
            'file:///private/link', 'file:///private/wrong',
            'file:///private/guard/state/../state'):
    result = subprocess.run(sync_command('metrics_book_runner.protection',
        ['observe', uri, 'customers']), input=b'{}',
        capture_output=True, timeout=5)
    assert result.returncode == 1, uri
    assert result.stdout == b''
readonly = start_sync(['hold', "print('unsafe startup')"],
    state_uri='file:///private/readonly', environment={})
out, err = readonly.communicate(timeout=5)
assert readonly.returncode == 1 and out == b''
assert err == b'sync_observation_refused\n'
for unexpected in (False, True):
    refused = subprocess.run(sync_command('metrics_book_runner.jobs.sync',
        ['hold', "print('unsafe bootstrap')"], state_uri='file:///private/guard/state',
        credential_fd=0 if unexpected else None), input=b'{}',
        env={'UNRELATED_SYNTHETIC': 'synthetic-value'} if unexpected else {},
        capture_output=True, timeout=5)
    assert refused.returncode == 1 and refused.stdout == b''
    assert refused.stderr == b'sync_observation_refused\n'
# Each lane's user runs that lane's work alone.
def bootstrap(uid, *arguments):
    return subprocess.run(lane_command(uid, [python, '-I', '-m',
        'metrics_book_runner.protection', *arguments]), input=b'{}', env={},
        capture_output=True, timeout=5)
state = 'file:///private/guard/state'
hold = ('hold', "print('unsafe bootstrap')")
for uid, arguments in (
    (1005, ('credentials', '0', 'exec', 'metrics_book_runner.jobs.sync', state, *hold)),
    (1005, ('credentials', '0', 'exec',
            'metrics_book_runner.notification_child', state)),
    (1005, ('observe', state, 'customers')),
    (1003, ('credentials', '0', 'exec', 'metrics_book_runner.action_lane', *hold)),
    (1004, ('credentials', '0', 'exec', 'metrics_book_runner.action_lane', *hold)),
    # Its own user, with an environment that did not come through the pipe.
    (1005, ('exec', 'metrics_book_runner.action_lane', *hold)),
):
    refused = bootstrap(uid, *arguments)
    assert refused.returncode == 1 and refused.stdout == b'', (uid, arguments)
    assert refused.stderr == b'sync_observation_refused\n', refused.stderr
# A generic interpreter or project module is never an accepted sync command.
for module in ('pipelines.shop', 'os', '-c'):
    try: sync_command(module)
    except ValueError: pass
    else: raise AssertionError('non-core sync import accepted')
"""


GUARD = r"""
from metrics_book_runner.descendants import INITIAL_PID_NAMESPACE, pid_namespace_is_own
assert NESTED or os.readlink('/proc/self/ns/pid') == INITIAL_PID_NAMESPACE
assert not pid_namespace_is_own()
result = stop_other_processes()
assert not result.quiescent and result.error == 'lane_cleanup_namespace'
# A privileged supervisor cannot use the broadcast entrypoint.
refused = subprocess.run([python, '-I', '-m',
    'metrics_book_runner.lane_reaper', '1000'], capture_output=True, timeout=5)
assert refused.returncode == 1
assert refused.stderr.strip() == b'lane_reaper_identity_refused'
"""


SYNC_PROBE = r"""
import os, sys, ctypes
from pathlib import Path
from metrics_book_runner.protection import protect_sync_process, private_sync_state
protect_sync_process()
assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0
assert os.getuid() == os.getgid() == 1003 and os.getgroups() == []
assert os.getcwd() == '/' and '/project' not in sys.path
assert os.environ['HOME'] == '/private/guard/state'
assert os.environ['RUNTIME__DLTHUB_TELEMETRY'] == 'false'
if sys.argv[1] == 'hold':
    exec(sys.argv[2])
else:
    root = private_sync_state(sys.argv[2])
    os.chdir('/')
    import dlt
    import tempfile
    from dlt.common.runtime.run_context import global_dir
    assert Path(tempfile.gettempdir()) == root
    # Later HOME write failure must not select peer-controlled /tmp/dlt.
    os.environ['HOME'] = '/private/readonly'
    assert Path(global_dir()).is_relative_to(root)
    os.environ['HOME'] = str(root)
    pipeline = dlt.pipeline(pipeline_name=sys.argv[3], pipelines_dir=str(root),
        destination='dummy', dataset_name='customers', enable_runtime_trace=False)
    pipeline.extract([{'id': 1}], table_name='customers')
    pipeline.normalize()
    assert pipeline.has_pending_data
    load_id = pipeline.list_normalized_load_packages()[0]
    jobs = pipeline.get_load_package_info(load_id).jobs['new_jobs']
    package = Path(next(job.file_path for job in jobs
                        if job.job_file_info.table_name == 'customers'))
    assert package.is_file() and package.is_relative_to(root)
    with package.open('rb') as stream:
        import json
        assert dlt.secrets['destination.test.token'] == 'synthetic-sync-token'
        print('ready', flush=True)
        print(json.dumps([str(package), stream.fileno()]), flush=True)
        sys.stdin.buffer.read(1)
    from metrics_book_runner.protection import observe_sync_state
    assert observe_sync_state(sys.argv[2], sys.argv[3], []).possible_ambiguity
    # A dlt schema corruption must not leak dlt's diagnostic or contents.
    (root / 'corrupt').mkdir(mode=0o700)
    (root / 'corrupt' / 'state.json').write_text('synthetic-corrupt-state')
"""


# In place of the action's sender, held to the sync child's checks. It has no state
# directory, so its home is a place nobody can make.
ACTION_PROBE = r"""
import ctypes, os, sys, tempfile
from metrics_book_runner.protection import SENDER_LIBRARY_PATHS, protect_sync_process
protect_sync_process(1005)
assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0
assert os.getuid() == os.getgid() == 1005 and os.getgroups() == []
assert os.umask(0o077) == 0o077
assert os.getcwd() == '/' and '/project' not in sys.path
assert all(os.environ[name] == value for name, value in SENDER_LIBRARY_PATHS.items())
assert os.environ['HOME'] == tempfile.gettempdir() == '/nonexistent'
try:
    os.mkdir('/nonexistent')
except OSError:
    pass
else:
    raise AssertionError('the missing home can be made')
try:
    os.listdir('/private/guard/state')
except PermissionError:
    pass
else:
    raise AssertionError('the sender reads the private dlt state')
assert sys.argv[1] == 'hold'
exec(sys.argv[2])
"""


@pytest.mark.parametrize(
    "vector",
    [
        "isolation",
        "senders",
        "build",
        "sync",
        "actions",
        "feeds",
        "unsafe",
        "failure_build",
        "failure_sync",
        "failure_actions",
        "death_build",
        "death_sync",
        "death_actions",
        "guard",
    ],
)
def test_sync_boundary_in_core_image(
    uid_image: str, tmp_path: Path, vector: str, declared: bool = False
) -> None:
    script = tmp_path / "probe.py"
    body = (
        ISOLATION
        if vector == "isolation"
        else SENDERS
        if vector == "senders"
        else UNSAFE
        if vector == "unsafe"
        else f"NESTED = {reach.HOST_MAY_BE_NESTED!r}\n" + GUARD
        if vector == "guard"
        else FAILURE
        if "_" in vector
        else CLEANUP
    )
    declaration = (
        "from metrics_book.project import load_project\n"
        "assert load_project(Path('/project')).syncs\n"
        if declared
        else ""
    )
    script.write_text(PRELUDE + declaration + body)
    setup = """
from pathlib import Path
import os
Path('/private/link').symlink_to('/private/guard/state')
Path('/private/wrong').mkdir(mode=0o777)
from metrics_book_runner.identity import worker_command
import sys, subprocess
if sys.argv[1] == 'isolation':
    subprocess.Popen([sys.executable, '-I', '-c', '''
import os, time
from pathlib import Path
until = time.monotonic() + 10
while not Path('/tmp/sync_pid').exists():
    assert time.monotonic() < until
    time.sleep(.01)
pid = Path('/tmp/sync_pid').read_text()
environment = Path('/proc/' + pid + '/environ').read_bytes()
assert b'synthetic-sync-token' not in environment
Path('/tmp/environment_checked').write_text(str(os.getpid()))
'''])
os.execv('/usr/bin/setpriv',
    worker_command([sys.executable, '-I', '/probe.py', sys.argv[1]]))
"""
    core_probe = tmp_path / "sync.py"
    core_probe.write_text(SYNC_PROBE)
    action_probe = tmp_path / "action_lane.py"
    action_probe.write_text(ACTION_PROBE)
    # The probe starts its own sync child. A project declaration would also
    # start the automatic sync worker beside that child.
    name = container_name() + "_sync_" + vector
    try:
        result = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--name=" + name,
                *WORKER_OPTIONS,
                "--network=none",
                *(["--cap-add=SYS_PTRACE"] if vector == "isolation" else []),
                *(
                    [f"--security-opt=seccomp={reach.only_broadcast_kills(tmp_path)}"]
                    if vector in ("build", "sync", "actions", "feeds")
                    else []
                ),
                *(
                    [
                        "--pid=host",
                        f"--security-opt=seccomp={reach.denied_signals(tmp_path)}",
                    ]
                    if vector == "guard"
                    else []
                ),
                "--read-only",
                "--tmpfs=/tmp:mode=1777",
                "--tmpfs=/private:mode=0755",
                "--tmpfs=/private/guard/state:uid=1003,gid=1003,mode=0700",
                "--tmpfs=/private/readonly:ro,uid=1003,gid=1003,mode=0700",
                "--tmpfs=/tmp/unsafe:uid=1003,gid=1003,mode=0700",
                "--tmpfs=/data/build/unsafe:uid=1003,gid=1003,mode=0700",
                "--tmpfs=/data/build:uid=1000,gid=1000,mode=2770",
                f"--volume={script}:/probe.py:ro",
                f"--volume={core_probe}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
                f"--volume={action_probe}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/action_lane.py:ro",
                "--entrypoint=python",
                uid_image,
                "-I",
                "-c",
                setup,
                vector,
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
    except subprocess.TimeoutExpired:
        subprocess.run(
            ["docker", "rm", "--force", name], check=True, capture_output=True
        )
        raise
    assert result.returncode == 0, result.stdout + result.stderr
    if vector in ("build", "sync", "actions", "feeds"):
        reaper = tmp_path / "lane_reaper.py"
        uid = {"build": 1002, "sync": 1003, "actions": 1005, "feeds": 1006}[vector]
        source = (
            REPOSITORY / "stack/runner/src/metrics_book_runner/lane_reaper.py"
        ).read_text()
        reaper.write_text(
            source.replace(
                "os.kill(-1, signal.SIGKILL)",
                f"os.kill(-1, signal.SIGKILL) if uid != {uid} else None",
            )
        )
        command = result.args.copy()
        command.insert(
            command.index("--entrypoint=python"),
            f"--volume={reaper}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/lane_reaper.py:ro",
        )
        mutated = subprocess.run(
            command, check=False, capture_output=True, text=True, timeout=60
        )
        assert mutated.returncode != 0 and "quiescent=False" in mutated.stderr


@pytest.mark.parametrize("failed_stderr", [False, True])
def test_failed_lane_retains_locks(
    database: Database, tmp_path: Path, uid_image: str, failed_stderr: bool
) -> None:
    profile = tmp_path / "deny_cleanup.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["kill", "pidfd_send_signal"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 1,
                    }
                ],
            }
        )
    )
    core_probe = tmp_path / "sync.py"
    core_probe.write_text(SYNC_PROBE)
    body = r"""
import subprocess, sys, threading
from metrics_book_runner.cli import build_lane_quiet, take_and_run
from metrics_book_runner.identity import child_command, start_sync
from pathlib import Path
Path('/control/session').write_text(str(context.connection.execute(
    "select pg_backend_pid()").fetchone()[0]))
peer = start_sync(['hold',
    "import os,time; from pathlib import Path; "
    "Path('/control/peer').write_text(str(os.getpid())); time.sleep(120)"],
    state_uri="file:///private/guard/state", environment={})
helper = subprocess.Popen(child_command([sys.executable, '-c',
    "import sys; print('ready', flush=True); sys.stdin.buffer.read()"]),
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={})
assert helper.stdout.readline() == b'ready\n'
for _ in range(2):
    assert not take_and_run(context.connection, context.project, context.git_sha)
helper.stdin.close()
waiter = threading.Thread(target=helper.wait)
waiter.start()
assert build_lane_quiet(wait=2)
waiter.join(timeout=3)
context.run_step('survivor', 'dbt_build', [sys.executable, '-c',
    "import os,time; from pathlib import Path; "
    "\nif os.fork():\n"
    "    while not Path('/control/survivor').exists(): time.sleep(.005)\n"
    "    os._exit(0)\n"
    "os.setsid(); "
    "__import__('ctypes').CDLL(None).prctl(15, bytes([255]), 0, 0, 0); "
    "Path('/control/survivor').write_text(str(os.getpid())); time.sleep(120)"],
    timeout_seconds=.5)
"""
    if failed_stderr:
        body = "import os; os.dup2(os.open('/dev/full', os.O_WRONLY), 2)\n" + body
    with running_job(
        database,
        tmp_path,
        uid_image,
        command=("worker", "--with-scheduler"),
        body=body,
        # This probe launches its own isolated sync child directly; declaring
        # a project sync would also start the automatic worker beside it.
        scripts={
            "jobs/next.py": (
                "from pathlib import Path\nPath('/control/next').touch()\n"
                "def run(context): pass\n"
            ),
        },
        security_options=(
            f"--security-opt=seccomp={profile}",
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/guard/state:uid=1003,gid=1003,mode=0700",
            f"--volume={core_probe}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
        ),
    ) as (name, connection):
        wait_until((tmp_path / "control/peer").exists, timeout_seconds=15)
        wait_until((tmp_path / "control/survivor").exists, timeout_seconds=15)
        wait_until(
            lambda: (
                connection.execute(
                    "select id from run where job = 'probe' and status = 'failed'"
                ).fetchone()
                is not None
            ),
            timeout_seconds=15,
        )
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as competing:
            assert not take_build_lock(competing, 10)
        # The sync lane writes its marker with a private umask. Read it as
        # that lane's uid on real Linux, where the bind mount keeps ownership.
        peer_pid = docker("exec", "--user=1003:1003", name, "cat", "/control/peer")
        survivor_pid = (tmp_path / "control/survivor").read_text()
        for pid in (peer_pid, survivor_pid):
            docker("exec", name, "test", "-d", "/proc/" + pid)
        assert connection.execute("select name, status from run_step").fetchall() == [
            ("survivor", "failed")
        ]

        connection.execute(
            "select pg_terminate_backend(%s)",
            (int((tmp_path / "control/session").read_text()),),
        )
        docker(
            "exec", "--detach", name, "mbr", "run", "next", "--max-wait-seconds", "0"
        )
        wait_until(
            lambda: (
                connection.execute(
                    "select 1 from run where job = 'next' and status = 'failed' "
                    "and error = 'build_lane_not_quiescent'"
                ).fetchone()
                == (1,)
            )
        )
        assert not (tmp_path / "control/next").exists()
        with psycopg.connect(database.url("jobs_rw"), autocommit=True) as competing:
            assert not take_build_lock(competing, 0)


def test_declared_project_preserves_the_isolated_lane(
    project_images, tmp_path: Path
) -> None:
    # This path loads a checked declaration while retaining the hostile-child
    # assertions. Startup refusals are covered separately before any queue claim.
    test_sync_boundary_in_core_image(
        project_images[0], tmp_path, "isolation", declared=True
    )
