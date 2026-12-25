"""The process that fetches an app's feed, in the jobs image as the worker starts it.

The container has the rights it has in production, and the worker holds a real provider
key: no more is given for this.
"""

import subprocess
from pathlib import Path

from feed_support import TOKEN, made_certificate
from runner_support import wait_until
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]

BODY = r'''
import json, os, subprocess, sys, time
from pathlib import Path
from metrics_book_runner import feed_fetch, identity
from metrics_book_runner.descendants import (
    FEED_UID, lane_processes, process_status, process_uid)
from metrics_book_runner.feed_page import HEAD
from metrics_book_runner.feed_read import FeedError

ORIGIN = "https://purchasing.example.com"
KEY = "/run/secrets/test_identity"
assert Path(KEY).read_bytes(), "the worker reads its provider key"

def gone(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False

# The child itself: it answers, and its token is in no argument.
with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader:
    page = reader.page(None, 20)
    # This network knows no such app.
    assert page.reason in ("network", "timeout") and page.status is None, page
    [pid] = lane_processes("feeds")
    status = process_status(pid)
    for name in (b"Uid", b"Gid"):
        assert status[name].split() == [str(FEED_UID).encode()] * 4, status
    assert status[b"Groups"].split() == [] and status[b"NoNewPrivs"].strip() == b"1"
    for held in (b"CapInh", b"CapPrm", b"CapEff", b"CapBnd", b"CapAmb"):
        assert int(status[held], 16) == 0, status
    assert os.getsid(pid) == pid
    assert TOKEN.encode() not in Path(f"/proc/{pid}/cmdline").read_bytes()
    assert Path(f"/proc/{pid}/oom_score_adj").read_text().strip() == "1000"
    # Not dumpable, so not even the worker reads what it holds.
    try:
        Path(f"/proc/{pid}/environ").read_bytes()
    except PermissionError:
        pass
    else:
        raise AssertionError("the child can be read")
assert gone(pid) and not lane_processes("feeds")

# Other code, started as start_feed_child starts the child.
real_command = identity.lane_command
def started_with(code):
    def command(uid, argv):
        assert argv[1:] == ["-I", "-m", "metrics_book_runner.feed_child"], argv
        return real_command(uid, [argv[0], "-I", "-c", code])
    identity.lane_command = command
    try:
        return identity.start_feed_child()
    finally:
        identity.lane_command = real_command

step = subprocess.Popen(
    identity.child_command([sys.executable, "-I", "-c", "import time; "
                            "print('ready', flush=True); time.sleep(300)"]),
    env={"STEP_SECRET": "synthetic"}, stdout=subprocess.PIPE)
assert step.stdout.readline() == b"ready\n"
reach = r"""
import json, os, stat, sys
asked = json.loads(sys.stdin.readline())
found = {}
def attempt(name, action):
    try:
        action()
    except PermissionError:
        found[name] = "refused"
    except OSError as error:
        found[name] = type(error).__name__
    else:
        found[name] = "reached"
for pid in asked["processes"]:
    for leaf in ("environ", "mem", "maps"):
        attempt(f"{pid} {leaf}", lambda: open(f"/proc/{pid}/{leaf}", "rb").read(1))
    attempt(f"{pid} fd", lambda: os.listdir(f"/proc/{pid}/fd"))
    attempt(f"{pid} signal", lambda: os.kill(pid, 0))
for path in asked["files"]:
    attempt(path, lambda: open(path, "rb").read(1))
for path in asked["folders"]:
    attempt(path, lambda: os.listdir(path))
attempt("root", lambda: os.setuid(0))
attempt("worker", lambda: os.setuid(1001))
kinds = {}
for descriptor in range(256):
    try:
        kinds[descriptor] = stat.S_ISFIFO(os.fstat(descriptor).st_mode)
    except OSError:
        pass
print(json.dumps({"found": found, "environment": sorted(os.environ), "cwd": os.getcwd(),
                  "descriptors": kinds, "stderr": os.fstat(2).st_rdev
                  == os.stat("/dev/null").st_rdev}), flush=True)
"""
child = started_with(reach)
said, _ = child.communicate(json.dumps({
    "processes": [os.getpid(), step.pid], "files": [KEY],
    "folders": ["/data/marts", "/data/build", "/data/anfra_config", "/data/backups"],
}).encode() + b"\n", timeout=60)
reached = json.loads(said)
assert len(reached["found"]) == 17, reached
assert set(reached["found"].values()) == {"refused"}, reached
# The interpreter sets this one itself.
assert set(reached["environment"]) <= {"LC_CTYPE"} and reached["cwd"] == "/", reached
assert reached["descriptors"] == {"0": True, "1": True, "2": False}, reached
assert reached["stderr"], reached

# What the child gives up before it hears of the app. Name lookup, TLS and gzip work.
gives_up = r"""
import ctypes, gzip, json, os, signal, socket, ssl, sys, threading
import certifi
from metrics_book_runner.feed_confine import confine
from metrics_book_runner.protection import protect_feed_child
protect_feed_child()
libc = ctypes.CDLL(None, use_errno=True)
confine()
found = {}
def attempt(name, action):
    try:
        action()
    except PermissionError:
        found[name] = "refused"
    except OSError as error:
        found[name] = type(error).__name__
    else:
        found[name] = "reached"
def by_call(name, *arguments):
    if libc[name](*arguments) == -1:
        raise OSError(ctypes.get_errno(), name)
def write():
    with open("/tmp/feed_child_wrote", "wb") as file:
        file.write(b"x")
attempt("fork", os.fork)
attempt("vfork", lambda: by_call("vfork"))
attempt("exec", lambda: os.execv("/bin/true", ["true"]))
attempt("spawn", lambda: os.posix_spawn("/bin/true", ["true"], {}))
attempt("signal", lambda: os.kill(os.getpid(), signal.SIGCONT))
attempt("thread signal", lambda: signal.pthread_kill(threading.get_ident(), 0))
attempt("trace", lambda: by_call("ptrace", 0, 0, 0, 0))
attempt("write", write)
attempt("shared memory", lambda: by_call("shmget", 0, 4096, 0o1600))
attempt("folder", lambda: os.mkdir("/tmp/feed_child_made"))
attempt("link", lambda: os.symlink("x", "/tmp/feed_child_linked"))
# The empty file its own write left, so nothing but the filter refuses this one.
attempt("hard link", lambda: os.link("/tmp/feed_child_wrote", "/tmp/feed_child_too"))
attempt("queue", lambda: by_call("syscall", 425, 1, 0))
looked = []
def look():
    looked.extend(socket.getaddrinfo("localhost", 443))
thread = threading.Thread(target=look)
thread.start()
thread.join(10)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
context.load_verify_locations(cafile=certifi.where())
page = os.urandom(1) * (5 * 1024 * 1024)
print(json.dumps({"found": found, "looked": bool(looked),
                  "authorities": context.cert_store_stats()["x509_ca"],
                  "page": gzip.decompress(gzip.compress(page)) == page}), flush=True)
"""
child = started_with(gives_up)
said, _ = child.communicate(timeout=60)
kept = json.loads(said)
assert kept["found"] == {
    "fork": "refused", "vfork": "refused", "exec": "refused", "spawn": "refused",
    "signal": "refused", "thread signal": "refused", "trace": "refused",
    "write": "OSError", "shared memory": "refused", "folder": "refused",
    "link": "refused", "hard link": "refused", "queue": "refused"}, kept
assert kept["looked"] and kept["authorities"] > 50 and kept["page"], kept
assert child.returncode == 0 and not lane_processes("feeds")

# Whole pages over real TLS, by the child's own steps: only the address the name has,
# where the dial goes and the authority are the test's.
import gzip, ssl, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from metrics_book_runner.feed_page import FEED_PAGE_BYTES
asked = []
class App(BaseHTTPRequestHandler):
    def log_message(self, *_):
        return
    def do_GET(self):
        asked.append((self.path, self.headers["Authorization"], self.headers["Host"]))
        body = b"x" * FEED_PAGE_BYTES if len(asked) == 1 else b"{}"
        body = gzip.compress(body)
        self.send_response(200)
        self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
app = HTTPServer(("127.0.0.1", 0), App)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/project/certificate.pem", "/project/private.pem")
app.socket = context.wrap_socket(app.socket, server_side=True)
threading.Thread(target=app.serve_forever, daemon=True).start()
fetches = r"""
import asyncio, socket, ssl, sys
from metrics_book_runner import sync_sender
from metrics_book_runner.feed_child import serve
from metrics_book_runner.feed_confine import confine
from metrics_book_runner.protection import protect_feed_child
real_lookup, real_open = socket.getaddrinfo, asyncio.open_connection
def lookup(host, port, *given, **named):
    if host != "purchasing.example.com":
        return real_lookup(host, port, *given, **named)
    assert real_lookup("localhost", port, *given, **named)
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", port))]
async def dial(address, port, **named):
    assert (address, port) == ("8.8.8.8", 443)
    return await real_open("127.0.0.1", PORT, **named)
socket.getaddrinfo, asyncio.open_connection = lookup, dial
authority = open("/project/certificate.pem").read()
sync_sender._tls_context = lambda: ssl.create_default_context(cadata=authority)
protect_feed_child()
confine()
serve(sys.stdin.buffer, sys.stdout.buffer)
""".replace("PORT", str(app.server_port))
feed_fetch.start_feed_child = lambda: started_with(fetches)
with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader:
    first, second = reader.page(None, 30), reader.page("a b", 30)
    assert (first.reason, first.status) == ("ok", 200), first
    assert first.body == b"x" * FEED_PAGE_BYTES
    assert (second.reason, second.body) == ("ok", b"{}"), second
app.shutdown()
sent = ("Bearer " + TOKEN, "purchasing.example.com")
assert asked == [("/feeds/orders", *sent), ("/feeds/orders?after=a%20b", *sent)], asked
assert not lane_processes("feeds") and not feed_fetch.is_stuck()

# Whatever it starts and ignores is gone when the read ends. The build's step stays.
ESCAPES = """
import os, signal, sys, time
sys.stdin.buffer.readline(); sys.stdin.buffer.readline()
for each in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(each, signal.SIG_IGN)
if os.fork() == 0:
    os.setsid()
    if os.fork():
        os._exit(0)
    os.write(1, %r + str(os.getpid()).encode().rjust(9))
    time.sleep(300)
%s
"""
for ends in ("time.sleep(300)", "os.wait(); os._exit(0)"):
    code = ESCAPES % (HEAD.pack(0, 200, 9), ends)
    feed_fetch.start_feed_child = lambda: started_with(code)
    for asks_again in (False, True):
        feed_fetch.GRACE_SECONDS = 20.0
        try:
            with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN) as reader:
                escaped = int(reader.page(None, 20).body)
                assert process_uid(escaped) == FEED_UID
                feed_fetch.GRACE_SECONDS = 0.5
                if asks_again:
                    reader.page("1", 0.5)
        except FeedError as error:
            assert str(error) == "feeds.failed: " + feed_fetch.BROKEN, error
        else:
            raise AssertionError("a child that stays was taken for one that ended")
        assert gone(escaped) and not lane_processes("feeds")
        assert not feed_fetch.is_stuck() and step.poll() is None
feed_fetch.start_feed_child = identity.start_feed_child
feed_fetch.GRACE_SECONDS = 20.0

# What a killed worker left behind goes before the next feed is read, also one that ends
# every other process of its user, the cleanup's own among them.
FIGHTS = """
import os, signal
while True:
    for name in os.listdir('/proc'):
        if name.isdecimal() and int(name) != os.getpid():
            try:
                os.kill(int(name), signal.SIGKILL)
            except OSError:
                pass
"""
left = started_with(FIGHTS)
until = time.monotonic() + 20
while process_uid(left.pid) != FEED_UID:
    assert time.monotonic() < until
    time.sleep(.01)
with feed_fetch.reading(ORIGIN, "/feeds/orders", TOKEN):
    assert left.pid not in lane_processes("feeds")
assert step.poll() is None and not lane_processes("feeds")
step.kill()
step.wait(timeout=10)
print("every probe passed", flush=True)
'''


def test_a_feeds_child_in_the_jobs_image_holds_nothing_and_leaves_nothing(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    private, certificate = made_certificate(tmp_path)
    with running_job(
        database,
        tmp_path,
        uid_image,
        "sops",
        body="exec(compile(open('/project/feed_probe.py').read(), 'probe', 'exec'),"
        " {'__name__': 'probe'})",
        scripts={
            "feed_probe.py": f"TOKEN = {TOKEN!r}\n" + BODY,
            "certificate.pem": certificate.read_text(),
            "private.pem": private.read_text(),
        },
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
            timeout_seconds=240,
        )
        logs = subprocess.run(
            ["docker", "logs", name],
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        )
        said = logs.stdout + logs.stderr
        found = connection.execute(
            "select status, row_to_json(run)::text from run where job='probe'"
        ).fetchone()
    assert found is not None and found[0] == "passed", said
    assert "every probe passed" in said
    assert TOKEN not in said and TOKEN not in found[1]
