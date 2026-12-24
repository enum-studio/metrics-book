"""A handler beside the sender in the jobs image, as the worker starts it.

The container has the rights it has in production: no more are given for this.
"""

import json
import platform
import subprocess
import sys
from pathlib import Path

import pytest
from handler_confinement_support import PROBE, assert_confined
from runner_support import wait_until
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]

BODY = r'''
import json, os, subprocess, sys, time
from pathlib import Path
from metrics_book.handlers.protocol import Channel, HandlerSilentError
from metrics_book_runner.descendants import (
    HANDLER_UID, lane_processes, process_uid, stop_other_processes)
from metrics_book_runner.identity import lane_command, start_handler

ACTION = {"id": "send-1", "entity_key": None, "fields": {},
          "person": {"id": "ida", "email": None, "roles": []}}
MODULES = "    import json\n    modules = json.decoder.scanner.re.enum.sys.modules\n"

def start(source):
    handler_in, sender_out = os.pipe()
    sender_in, handler_out = os.pipe()
    process = start_handler(handler_in, handler_out)
    os.close(handler_in)
    os.close(handler_out)
    channel = Channel(sender_in, sender_out)
    channel.send({"type": "start", "source": "def run(action, call):\n" + source,
                  "name": "probe", "action": ACTION, "steps": []},
                 time.monotonic() + 10)
    return process, channel

def answer(source):
    process, channel = start(source)
    message = channel.receive(time.monotonic() + 20)
    process.wait(timeout=10)
    return message

def as_handler(code, *arguments):
    """The same user with a plain interpreter: what the uid alone keeps out."""
    return subprocess.run(
        lane_command(HANDLER_UID, [sys.executable, "-I", "-c", code, *arguments]),
        env={}, capture_output=True, text=True, timeout=60)

# It works, with nothing of this process's environment.
assert os.environ
told = answer(MODULES + "    return action.done(names=sorted(modules['os'].environ))\n")
assert told["type"] == "done", told
assert set(told["values"]["names"]) <= {"LC_CTYPE"}, told

# The user alone: another user's process, and every store of this container.
reach = r"""
import json, os, sys
victim, found = sys.argv[1], {}
def attempt(name, action):
    try:
        action()
    except OSError:
        found[name] = "refused"
    else:
        found[name] = "reached"
for name in ("environ", "mem", "maps", "fd"):
    path = f"/proc/{victim}/{name}"
    attempt(name, (lambda: os.listdir(path)) if name == "fd"
            else (lambda: open(path, "rb").read(1)))
attempt("signal", lambda: os.kill(int(victim), 0))
for path in ("/data/marts", "/data/build", "/data/anfra_config", "/data/backups"):
    attempt(path, lambda: os.listdir(path))
print(json.dumps({"found": found, "ids": os.getresuid() + os.getresgid(),
                  "groups": os.getgroups()}))
"""
reached = as_handler(reach, str(os.getpid()))
assert reached.returncode == 0, reached.stderr
reached = json.loads(reached.stdout)
assert set(reached["found"].values()) == {"refused"}, reached
assert set(reached["ids"]) == {HANDLER_UID} and reached["groups"] == [], reached

# The kernel's filter, under that user, in this container.
confined = as_handler(PROBE, str(os.getpid()))
assert confined.returncode == 0, confined.stderr
print("confined " + confined.stdout, flush=True)

# One that hangs is found, ended and leaves nothing.
process, channel = start("    while True: pass\n")
try:
    channel.receive(time.monotonic() + 3)
except HandlerSilentError:
    pass
assert process_uid(process.pid) == HANDLER_UID
assert lane_processes("actions") == {process.pid} and not lane_processes("sync")
stopped = stop_other_processes(lane="actions")
assert stopped.quiescent and not lane_processes("actions"), stopped
# Without a handler in the run its user still counts as the lane's.
process, _ = start("    while True: pass\n")
until = time.monotonic() + 10
while process_uid(process.pid) != HANDLER_UID:
    assert time.monotonic() < until
    time.sleep(.01)
stopped = stop_other_processes(lane="actions", handler=False)
assert not lane_processes("actions"), stopped
print("every probe passed", flush=True)
'''


@pytest.mark.skipif(platform.system() != "Linux", reason="seccomp is Linux's")
def test_the_kernel_refuses_every_call_a_handler_has_no_use_for() -> None:
    ran = subprocess.run(
        [sys.executable, "-I", "-c", PROBE, "1"],
        check=False,
        env={},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert ran.returncode == 0, ran.stderr
    assert_confined(json.loads(ran.stdout))


def test_a_handler_in_the_jobs_image_reaches_nothing(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    with running_job(
        database,
        tmp_path,
        uid_image,
        body="exec(compile(open('/project/handler_probe.py').read(), 'probe', 'exec'),"
        " {'__name__': 'probe'})",
        # The script asks the kernel with the same probe the test above does.
        scripts={"handler_probe.py": f"PROBE = {PROBE!r}\n" + BODY},
        pids_limit=512,
        use_init=True,
    ) as (name, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job='probe' "
                    "and finished_at is not null"
                ).fetchone()
                is not None
            ),
            # Several interpreters in turn, and three seconds of waiting on one.
            timeout_seconds=120,
        )
        logs = subprocess.run(
            ["docker", "logs", name],
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        )
        said = logs.stdout + logs.stderr
        status = connection.execute(
            "select status from run where job='probe'"
        ).fetchone()
        assert status == ("passed",), said
    [line] = [each for each in said.splitlines() if each.startswith("confined ")]
    found = json.loads(line.removeprefix("confined "))
    assert_confined(found)
    assert set(found["status"]["Uid"].split()) == {"1004"}
    assert set(found["status"]["Gid"].split()) == {"1004"}
    assert found["status"]["Groups"] == ""
    for held in ("CapEff", "CapPrm", "CapBnd", "CapInh", "CapAmb"):
        assert int(found["status"][held], 16) == 0
