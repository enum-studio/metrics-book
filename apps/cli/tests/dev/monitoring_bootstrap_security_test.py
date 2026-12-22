import fcntl
import json
import os
import shutil
import socket
import stat
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import yaml
from cli_support import resource_prefix
from monitoring_bundle_support import bootstrap_bundle

from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import Stack
from metrics_book.output.refusal import Refusal, RefusalError

ROOT = Path(__file__).resolve().parents[4]


class RecordingExecutor(SubprocessExecutor):
    def __init__(self, stack: Stack, publication: str | None = None) -> None:
        self.stack = stack
        self.publication = publication
        self.calls: list[tuple[Sequence[str], Path, Mapping[str, str] | None]] = []

    def capture(
        self,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        if argv[:3] == ["docker", "context", "inspect"]:
            return super().capture(
                argv, cwd, env, timeout=timeout, stdin=stdin, refusals=refusals
            )
        assert timeout == 5
        self.calls.append((argv, cwd, env))
        assert env is not None and env["DOCKER_HOST"].startswith("unix:///")
        allowed = (
            argv == self.stack.compose("port", "api", "3000")
            and cwd == self.stack.root
            and env
            == {
                **self.stack.environment(),
                "DOCKER_HOST": env["DOCKER_HOST"],
                "DOCKER_CONTEXT": "",
            }
        )
        assert allowed, "Executor may receive only the public port lookup"
        return (
            self.publication
            if self.publication is not None
            else (f"127.0.0.1:{self.stack.identity.port}\n")
        )


class PortTakenError(Exception):
    """Another process holds the port derived from the harness's folder."""


class Harness:
    def __init__(self, root: Path) -> None:
        self.root = root
        (root / "compose.yml").write_text("services: {api: {image: unused}}\n")
        (root / "overlay.yml").write_text("{}\n")
        (root / "stack.yml").write_bytes(
            (ROOT / "examples/ecommerce/stack.yml").read_bytes()
        )
        (root / "access").mkdir()
        (root / "access/service_accounts.yml").write_bytes(
            (ROOT / "examples/ecommerce/access/service_accounts.yml").read_bytes()
        )
        # mb dev up builds images in threads, and each may ask the harness a question.
        self.asking = threading.Lock()
        self.stack = Stack(
            root,
            derive_dev_identity(root),
            project_images("test", "a" * 40),
            root / "overlay.yml",
            (),
        )
        docker = root / ".docker"
        docker.mkdir()
        plugin = shutil.which("docker-compose")
        (docker / "config.json").write_text(
            json.dumps(
                {"cliPluginsExtraDirs": [str(Path(plugin).parent)]} if plugin else {}
            )
        )
        self.executor = RecordingExecutor(self.stack)
        host = subprocess.check_output(
            ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
            text=True,
        ).strip()
        marker = (
            ROOT
            / ".metrics_book/state"
            / (f"cli-harness-{os.environ['MB_CLI_RUN_ID']}.used")
        )
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        self.process = subprocess.Popen(
            [
                shutil.which("node") or "node",
                str(bootstrap_bundle()),
                str(root),
                str(self.stack.identity.port),
            ],
            cwd=ROOT / "apps/api",
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(root),
                "DOCKER_HOST": host,
                "MB_CLI_RUN_ID": os.environ["MB_CLI_RUN_ID"],
                "PYTEST_XDIST_WORKER": os.environ.get("PYTEST_XDIST_WORKER", "main"),
            },
        )
        assert self.process.stdout is not None
        while True:
            line = self.process.stdout.readline()
            if not line:
                raise AssertionError(
                    "real API harness failed to start: "
                    + self.process.communicate(timeout=10)[1]
                )
            if line.startswith('{"listen_error":"EADDRINUSE"}'):
                self.process.communicate(timeout=60)
                raise PortTakenError(self.stack.identity.port)
            if line.startswith('{"ready":'):
                break

    def command(self, **values: str) -> dict[str, int]:
        assert self.process.stdin is not None and self.process.stdout is not None
        # Without the lock one thread can read both answers and leave the other waiting.
        with self.asking:
            self.process.stdin.write(json.dumps(values) + "\n")
            self.process.stdin.flush()
            line = self.process.stdout.readline()
        if not line:
            raise AssertionError(
                "real API harness stopped: " + self.process.communicate(timeout=10)[1]
            )
        return json.loads(line)

    def close(self) -> None:
        assert self.process.stdin is not None
        if self.process.poll() is not None:
            raise AssertionError("real API harness already stopped")
        self.process.stdin.write('{"action":"close"}\n')
        self.process.stdin.flush()
        self.process.communicate(timeout=60)
        assert self.process.returncode == 0, "real API harness cleanup failed"


def start_harness(parent: Path) -> Harness:
    """Start a harness in a new folder below parent.

    The api's port is derived from the folder's path, so a port another process
    already holds is left behind with its folder and the next folder tries
    another port.
    """
    taken: list[int] = []
    for _ in range(3):
        try:
            return Harness(Path(tempfile.mkdtemp(prefix="project-", dir=parent)))
        except PortTakenError as error:
            taken.append(error.args[0])
    raise AssertionError(f"real API harness found every port taken: {taken}")


@pytest.fixture
def harness(docker_engine: None) -> Iterator[Harness]:
    state = ROOT / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=resource_prefix() + "-monitoring-test-", dir=state
    ) as folder:
        instance = start_harness(Path(folder))
        try:
            yield instance
        finally:
            instance.close()


def provision(harness: Harness) -> None:
    from metrics_book.dev.monitoring import provision_monitoring

    assert provision_monitoring(harness.stack, harness.executor) is None


@pytest.fixture(name="provision")
def provision_harness(docker_engine: None) -> Callable[[Harness], None]:
    return provision


def test_monitoring_harnesses_own_only_their_database(
    provision: Callable[[Harness], None], tmp_path: Path
) -> None:
    first = start_harness(tmp_path)
    try:
        provision(first)
        second = start_harness(tmp_path)
        try:
            assert second.command(action="stats")["count"] == 0
            assert first.command(action="stats")["count"] == 1
        finally:
            second.close()
        assert first.command(action="stats")["count"] == 1
    finally:
        first.close()


def saved(harness: Harness) -> dict[str, str]:
    # Synthetic material stays in this process and never enters assertion output.
    path = harness.root / ".metrics_book/state/dev/monitoring/monitoring.env"
    return dict(line.split("=", 1) for line in path.read_text().splitlines())


def refused(harness: Harness) -> str:
    from metrics_book.dev import DevError

    with pytest.raises(DevError) as caught:
        provision(harness)
    return str(caught.value)


def test_bootstrap_refuses_either_missing_dev_lock_before_key_creation(
    harness: Harness,
) -> None:
    for mode, flag in (("production", "1"), ("", "1"), ("test", "0"), ("test", "")):
        harness.command(mode=mode, flag=flag)
        refused(harness)
        assert harness.command(action="stats") == {
            "attempts": 0,
            "count": 0,
            "scrapes": 0,
        }
    for name, content in (
        ("assignments", []),
        (
            "assignments",
            [
                {
                    "email": "dev@metrics-book.test",
                    "provider": "dev",
                    "roles": ["viewer"],
                }
            ],
        ),
        ("service_accounts", []),
    ):
        path = harness.root / "access" / f"{name}.yml"
        before = path.read_text() if path.exists() else None
        path.write_text(yaml.safe_dump(content))
        harness.command()
        if name == "assignments":
            with pytest.raises(RefusalError) as caught:
                provision(harness)
            assert caught.value.refusals[0].code == "project.assignments_retired"
        else:
            refused(harness)
        assert harness.command(action="stats") == {
            "attempts": 0,
            "count": 0,
            "scrapes": 0,
        }
        if before is None:
            path.unlink()
        else:
            path.write_text(before)


def test_bootstrap_issues_one_reused_private_scrape_key(harness: Harness) -> None:
    provision(harness)
    assert harness.command(action="stats")["scrapes"] == 1
    first = saved(harness)
    assert set(first) == {"MONITORING_API_KEY", "GATUS_TOKEN"}
    directory = harness.root / ".metrics_book/state/dev/monitoring"
    assert stat.S_IMODE(directory.stat().st_mode) == 0o700
    for path in directory.iterdir():
        info = path.lstat()
        assert info.st_uid == os.getuid() and stat.S_ISREG(info.st_mode)
        assert stat.S_IMODE(info.st_mode) == 0o600
    provision(harness)
    unchanged = saved(harness) == first
    assert unchanged
    assert harness.command(action="stats") == {"attempts": 1, "count": 1, "scrapes": 2}
    harness.command(action="revoke")
    provision(harness)
    current = saved(harness)
    replaced = current["MONITORING_API_KEY"] != first["MONITORING_API_KEY"]
    retained = current["GATUS_TOKEN"] == first["GATUS_TOKEN"]
    assert replaced and retained
    assert harness.command(action="stats") == {"attempts": 2, "count": 2, "scrapes": 3}


@contextmanager
def foreign_listener(port: int = 0) -> Iterator[tuple[str, list[str]]]:
    requests: list[str] = []

    class Foreign(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(self.path)
            self.send_response(200)
            self.end_headers()

        def do_POST(self) -> None:
            self.do_GET()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", port), Foreign)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/stolen", requests
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


@pytest.mark.parametrize("transport", ["redirect", "drop"])
def test_redirect_or_proxy_cannot_receive_bootstrap_credentials(
    harness: Harness,
    transport: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    with foreign_listener() as (foreign, requests):
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy"):
            monkeypatch.setenv(name, foreign)
        monkeypatch.setenv("NO_PROXY", "")
        harness.command(transport=transport, foreign=foreign)
        message = refused(harness)
        assert "uncertain" in message
        assert harness.command(action="stats") == {
            "attempts": 1,
            "count": 1,
            "scrapes": 0,
        }
        harness.command()
        assert "uncertain" in refused(harness)
        assert harness.command(action="stats") == {
            "attempts": 1,
            "count": 1,
            "scrapes": 0,
        }
        assert requests == []
    captured = capsys.readouterr()
    assert "mb_sk_" not in message + captured.out + captured.err
    assert "session_token" not in message + captured.out + captured.err


def test_bootstrap_refuses_unsafe_private_state(harness: Harness) -> None:
    provision(harness)
    path = harness.root / ".metrics_book/state/dev/monitoring/monitoring.env"
    outside = harness.root / "synthetic-saved"
    outside.write_bytes(path.read_bytes())
    outside.chmod(0o600)
    path.unlink()
    path.symlink_to(outside)
    assert "monitoring_storage" in refused(harness)
    assert harness.command(action="stats")["attempts"] == 1
    path.unlink()
    path.write_bytes(outside.read_bytes())
    path.chmod(0o644)
    assert "monitoring_storage" in refused(harness)
    path.chmod(0o600)
    path.parent.chmod(0o755)
    assert "monitoring_storage" in refused(harness)
    path.parent.chmod(0o700)
    path.unlink()
    os.link(outside, path)
    assert "monitoring_storage" in refused(harness)
    assert harness.command(action="stats")["attempts"] == 1


def test_normal_issuance_exposes_no_material(
    harness: Harness,
    capsys: pytest.CaptureFixture[str],
) -> None:
    provision(harness)
    material = saved(harness)
    captured = capsys.readouterr()
    private = all(
        value not in captured.out + captured.err for value in material.values()
    )
    assert private
    assert len(harness.executor.calls) == 1
    assert harness.command(action="session_stats") == {"sessions": 0}
    provision(harness)
    assert harness.command(action="session_stats") == {"sessions": 0}
    harness.command(action="revoke")
    shutil.rmtree(harness.root / ".metrics_book/state/dev/monitoring")
    provision(harness)
    independent = saved(harness)["GATUS_TOKEN"] != material["GATUS_TOKEN"]
    assert independent


@pytest.mark.parametrize("transport", ["post401", "post503", "error_body", "nested"])
def test_uncertain_reply_or_first_scrape_retains_pending(
    harness: Harness,
    transport: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    harness.command(transport=transport)
    message = refused(harness)
    assert "monitoring_" in message
    directory = harness.root / ".metrics_book/state/dev/monitoring"
    assert (directory / "pending").is_file()
    private = not any(
        marker in message for marker in ("mb_sk_", '"key"', "session_token")
    )
    assert private
    harness.command()
    assert "uncertain" in refused(harness)
    assert harness.command(action="stats")["count"] == 1
    assert harness.command(action="session_stats") == {"sessions": 0}
    captured = capsys.readouterr()
    private = "mb_sk_" not in captured.out + captured.err
    assert private
    # The existing admin metadata read finds IDs even when the reply was lost.
    harness.command(action="revoke")


def test_connection_close_preserves_issued_key(harness: Harness) -> None:
    harness.command(transport="close")
    provision(harness)
    harness.command()
    provision(harness)
    assert harness.command(action="stats")["count"] == 1


def test_saved_key_requires_live_locks_and_successful_scrape(harness: Harness) -> None:
    provision(harness)
    for status in (403, 429, 500, 502, 503):
        harness.command(transport=f"metrics{status}")
        refused(harness)
        assert harness.command(action="stats")["count"] == 1
    for mode, flag in (("production", "1"), ("test", "0")):
        harness.command(mode=mode, flag=flag)
        refused(harness)
        assert harness.command(action="stats")["count"] == 1
    assert harness.command(action="stats")["scrapes"] == 6


def test_foreign_listener_receives_no_saved_key(harness: Harness) -> None:
    provision(harness)
    harness.command(action="move")
    harness.executor.publication = ""
    with foreign_listener(harness.stack.identity.port) as (_, requests):
        assert "monitoring_origin" in refused(harness)
        assert requests == []


def test_publication_is_checked_after_waiting_for_lock(
    harness: Harness, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import monitoring

    provision(harness)
    harness.command(action="move")
    waiting = threading.Event()
    acquire = monitoring._lock

    def wait(lock: int) -> None:
        waiting.set()
        acquire(lock)

    monkeypatch.setattr(monitoring, "_lock", wait)
    directory = harness.root / ".metrics_book/state/dev/monitoring"
    with foreign_listener(harness.stack.identity.port) as (_, requests):
        with (directory / ".lock").open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with ThreadPoolExecutor(max_workers=1) as worker:
                result = worker.submit(refused, harness)
                try:
                    assert waiting.wait(60), "bootstrap did not reach the held lock"
                    harness.executor.publication = ""
                finally:
                    fcntl.flock(lock, fcntl.LOCK_UN)
                assert "monitoring_origin" in result.result(timeout=60)
        assert requests == []


@pytest.mark.parametrize("publication", ["", "wildcard", "ipv6", "other", "two"])
def test_publication_requires_one_exact_ipv4_binding(
    harness: Harness, publication: str
) -> None:
    port = harness.stack.identity.port
    harness.executor.publication = {
        "": "",
        "wildcard": f"0.0.0.0:{port}",
        "ipv6": f"[::1]:{port}",
        "other": f"127.0.0.1:{port + 1}",
        "two": f"127.0.0.1:{port}\n0.0.0.0:{port}",
    }[publication]
    assert "monitoring_origin" in refused(harness)
    assert harness.command(action="stats")["attempts"] == 0


def test_recursive_declarations_are_a_safe_refusal(harness: Harness) -> None:
    (harness.root / "access/service_accounts.yml").write_text("[" * 200_000)
    assert "monitoring_declarations" in refused(harness)
    assert harness.command(action="stats")["attempts"] == 0


@pytest.mark.parametrize(
    "transport",
    ["signout", "error_body_signout", "drop_signout", "error_body_drop_signout"],
)
def test_signout_failure_preserves_issuance_recovery(
    harness: Harness, transport: str
) -> None:
    harness.command(transport=transport)
    message = refused(harness)
    if transport in {"signout", "drop_signout"}:
        assert (
            "monitoring_transport"
            if transport == "drop_signout"
            else "monitoring_sign_out"
        ) in message
    else:
        assert "monitoring_write_uncertain" in message
        assert "POST /api/auth/dev/sign-in" in message
    assert "mb_sk_" not in message
    assert harness.command(action="stats")["count"] == 1
    assert harness.command(action="session_stats")["sessions"] == 0


@pytest.mark.parametrize("host", ["tcp://127.0.0.1:2375", "ssh://elsewhere"])
def test_remote_daemon_refuses_before_requests(
    harness: Harness, monkeypatch: pytest.MonkeyPatch, host: str
) -> None:
    monkeypatch.setenv("DOCKER_HOST", host)
    with pytest.raises(RefusalError, match="verified local Docker daemon") as caught:
        provision(harness)
    assert "monitoring_origin" in str(caught.value)
    (refusal,) = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "dev.remote_target",
        "DOCKER_HOST",
        host.partition(":")[0],
    )
    assert harness.executor.calls == []
    assert harness.command(action="stats")["attempts"] == 0


@pytest.mark.parametrize("scheme", ["ssh", "tcp"])
def test_remote_context_refuses_before_bootstrap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scheme: str
) -> None:
    from metrics_book.dev.monitoring import provision_monitoring

    monkeypatch.setenv("DOCKER_CONFIG", str(tmp_path / "docker"))
    monkeypatch.setenv("DOCKER_CONTEXT", "synthetic_remote")
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    subprocess.run(
        [
            "docker",
            "context",
            "create",
            "synthetic_remote",
            "--docker",
            f"host={scheme}://synthetic.invalid:2376",
        ],
        check=True,
        capture_output=True,
    )
    stack = Stack(
        tmp_path,
        derive_dev_identity(tmp_path),
        project_images("test", "a" * 40),
        tmp_path / "overlay.yml",
        (),
    )
    with pytest.raises(RefusalError, match="verified local Docker daemon") as caught:
        provision_monitoring(stack, SubprocessExecutor())
    assert "monitoring_origin" in str(caught.value)
    (refusal,) = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "dev.remote_target",
        "DOCKER_CONTEXT",
        scheme,
    )
    assert not (tmp_path / ".metrics_book").exists()


@pytest.mark.parametrize(
    "answer", ["public", "mixed", "empty", "ipv6", "malformed", "wrong_identity"]
)
def test_loopback_and_checkout_identity_refuse(
    answer: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.dev import DevError
    from metrics_book.dev.monitoring import _loopback

    identity = derive_dev_identity(ROOT)
    stack = Stack(
        ROOT, identity, project_images("test", "a" * 40), ROOT / "overlay", ()
    )
    ipv4 = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", identity.port))
    public = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.1", identity.port))
    ipv6 = (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", identity.port, 0, 0))
    malformed = (
        socket.AF_INET,
        socket.SOCK_STREAM,
        6,
        "",
        ("no-address", identity.port),
    )
    answers = {
        "public": [public],
        "mixed": [ipv4, public],
        "empty": [],
        "ipv6": [ipv6],
        "malformed": [malformed],
        "wrong_identity": [ipv4],
    }
    monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **kwargs: answers[answer])
    if answer == "wrong_identity":
        stack = replace(stack, identity=identity._replace(port=identity.port + 1))
    with pytest.raises(DevError, match="monitoring_origin"):
        _loopback(stack)


def test_source_range_refusal_cannot_accumulate_keys(harness: Harness) -> None:
    path = harness.root / "access/service_accounts.yml"
    accounts = yaml.safe_load(path.read_text())
    accounts[0]["source_cidrs"] = ["192.0.2.0/24"]
    path.write_text(yaml.safe_dump(accounts))
    harness.command()
    for _ in range(3):
        refused(harness)
    assert harness.command(action="stats")["count"] == 1


def test_lock_wait_is_bounded_and_crash_files_are_removed(harness: Harness) -> None:
    provision(harness)
    directory = harness.root / ".metrics_book/state/dev/monitoring"
    crash = directory / ".write-crashed"
    crash.write_text("synthetic throwaway material")
    crash.chmod(0o600)
    with (directory / ".lock").open("r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert "monitoring_lock_timeout" in refused(harness)
    provision(harness)
    assert not crash.exists()


def test_monitoring_lock_expires_at_five_seconds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import DevError, monitoring

    ticks = iter([0.0, 4.999, 5.0])
    sleeps: list[float] = []
    path = tmp_path / "lock"
    with path.open("w+") as holder, path.open("r+") as contender:
        fcntl.flock(holder, fcntl.LOCK_EX)
        monkeypatch.setattr(time, "monotonic", lambda: next(ticks))
        monkeypatch.setattr(time, "sleep", sleeps.append)
        with pytest.raises(DevError, match="monitoring_lock_timeout"):
            monitoring._lock(contender.fileno())
    assert sleeps == [0.05]


@pytest.mark.parametrize("transport", ["oversized", "slow"])
def test_http_body_and_deadline_are_bounded(
    harness: Harness, transport: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dev import monitoring

    intervals: list[float] = []
    timer = threading.Timer

    def observe(interval: float, function: object) -> threading.Timer:
        intervals.append(interval)
        assert callable(function)
        return timer(interval, function)

    monkeypatch.setattr(monitoring, "Timer", observe)
    harness.command(transport=transport)
    assert "uncertain" in refused(harness)
    assert intervals and set(intervals) == {5}
    assert harness.command(action="stats")["count"] == 1


@pytest.mark.parametrize(
    "case", ["mode", "hardlink", "symlink", "fifo", "directory", "size", "owner"]
)
def test_private_file_table(case: str, monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book.dev import DevError
    from metrics_book.dev.monitoring import _file

    with tempfile.TemporaryDirectory(dir=ROOT / ".metrics_book/state") as folder:
        root = Path(folder)
        path = root / "private"
        path.write_text("synthetic")
        path.chmod(0o600)
        if case == "mode":
            path.chmod(0o644)
        if case == "hardlink":
            os.link(path, root / "link")
        if case in ("symlink", "fifo", "directory"):
            path.unlink()
        if case == "symlink":
            target = root / "target"
            target.write_text("synthetic")
            target.chmod(0o600)
            path.symlink_to(target)
        if case == "fifo":
            os.mkfifo(path, 0o600)
        if case == "directory":
            path.mkdir(mode=0o600)
        if case == "size":
            path.write_bytes(b"x" * (1024 * 1024 + 1))
        if case == "owner":
            identity = os.getuid()
            monkeypatch.setattr(os, "getuid", lambda: identity + 1)
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with pytest.raises((DevError, OSError)):
                descriptor = _file(directory, "private")
                os.close(descriptor)
        finally:
            os.close(directory)


@pytest.mark.parametrize("case", ["symlink", "mode", "owner"])
def test_private_directory_table(case: str, monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book.dev import DevError
    from metrics_book.dev.monitoring import _directory

    with tempfile.TemporaryDirectory(dir=ROOT / ".metrics_book/state") as folder:
        root = Path(folder)
        private = root / ".metrics_book/state/dev/monitoring"
        private.mkdir(parents=True, mode=0o700)
        if case == "mode":
            private.chmod(0o755)
        if case == "owner":
            identity = os.getuid()
            monkeypatch.setattr(os, "getuid", lambda: identity + 1)
        if case == "symlink":
            target = root / "target"
            private.rename(target)
            private.symlink_to(target, target_is_directory=True)
        with pytest.raises((DevError, OSError)), _directory(root):
            pass


@pytest.mark.parametrize("field", ["roles", "credential_kinds", "account_roles"])
def test_malformed_declarations_refuse(harness: Harness, field: str) -> None:
    from metrics_book.dev import DevError
    from metrics_book.dev.monitoring import check_declarations

    name = "assignments" if field == "roles" else "service_accounts"
    path = harness.root / "access" / f"{name}.yml"
    content = yaml.safe_load(path.read_text()) if path.exists() else [{"roles": []}]
    content[0]["roles" if field == "account_roles" else field] = (
        ["ops_reader"] if field == "account_roles" else None
    )
    path.write_text(yaml.safe_dump(content))
    with pytest.raises(RefusalError if field == "roles" else DevError) as caught:
        check_declarations(harness.stack.root)
    if field == "roles":
        assert isinstance(caught.value, RefusalError)
        assert caught.value.refusals[0].code == "project.assignments_retired"
    else:
        assert str(caught.value).startswith("monitoring_")
    if field == "account_roles":
        assert "access/policies/ops.yaml" in str(caught.value)
        assert "R.id == 'metrics'" in str(caught.value)
    assert harness.command(action="stats")["attempts"] == 0


def test_atomic_private_writes_are_fsynced(
    harness: Harness,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events: list[str] = []
    sync = os.fsync
    rename = os.replace

    def fsync(descriptor: int) -> None:
        events.append(
            "directory" if stat.S_ISDIR(os.fstat(descriptor).st_mode) else "file"
        )
        sync(descriptor)

    def replace_file(
        source: str | Path,
        destination: str | Path,
        *,
        src_dir_fd: int | None = None,
        dst_dir_fd: int | None = None,
    ) -> None:
        if src_dir_fd is None and dst_dir_fd is None:
            assert Path(destination).parent == harness.root / ".metrics_book/state"
            assert Path(destination).name.startswith("test-ownership-")
            rename(source, destination)
            return
        assert isinstance(source, str)
        assert source.startswith(".write-")
        assert events[-1] == "file"
        events.append(f"replace:{destination}")
        rename(source, destination, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "replace", replace_file)
    provision(harness)
    assert "replace:monitoring.env" in events
    for index, event in enumerate(events):
        if event.startswith("replace:"):
            assert events[index + 1] == "directory"


def test_bootstrap_verifies_real_compose_publication(harness: Harness) -> None:
    # A pinned TCP relay supplies only transport. All auth and policy decisions
    # remain in the same listening API, Postgres and Cerbos as every issuance.
    port = harness.command(action="move")["port"]
    compose = harness.root / "compose.yml"
    compose.write_text(
        yaml.safe_dump(
            {
                "services": {
                    "api": {
                        "image": (
                            "node:24-slim@sha256:"
                            "be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c"
                        ),
                        "user": "65534:65534",
                        "read_only": True,
                        "healthcheck": {
                            "test": [
                                "CMD",
                                "node",
                                "-e",
                                "fetch('http://127.0.0.1:3000/health').then(()=>process.exit(0)).catch(()=>process.exit(1))",
                            ],
                            "interval": "1s",
                            "timeout": "2s",
                            "retries": 15,
                        },
                        "security_opt": ["no-new-privileges:true"],
                        "cap_drop": ["ALL"],
                        "mem_limit": "128m",
                        "cpus": "0.25",
                        "network_mode": "bridge",
                        "extra_hosts": ["host.docker.internal:host-gateway"],
                        "ports": [f"127.0.0.1:{harness.stack.identity.port}:3000"],
                        "command": [
                            "node",
                            "-e",
                            "const n=require('node:net');n.createServer(s=>{"
                            f"const t=n.connect({port},'host.docker.internal');"
                            "s.pipe(t);t.pipe(s);s.on('error',()=>t.destroy());"
                            "t.on('error',e=>{console.error(e.code);s.destroy()})}).listen(3000)",
                        ],
                    }
                }
            }
        )
    )
    harness.stack.overlay.write_text("services: {}" + chr(10))
    executor = SubprocessExecutor()
    try:
        from metrics_book.dev import DevError

        try:
            executor.run(
                harness.stack.compose("up", "--detach", "--wait", "api"),
                harness.root,
                harness.stack.environment(),
            )
        except DevError:
            diagnostic = executor.capture(
                harness.stack.compose("logs", "--no-color", "api"),
                harness.root,
                harness.stack.environment(),
            )
            raise AssertionError("relay readiness failed: " + diagnostic) from None
        publication = executor.capture(
            harness.stack.compose("port", "api", "3000"),
            harness.root,
            harness.stack.environment(),
        )
        assert publication.strip() == f"127.0.0.1:{harness.stack.identity.port}"
        from metrics_book.dev.monitoring import provision_monitoring

        provision_monitoring(harness.stack, executor)
        assert harness.command(action="stats")["count"] == 1
    finally:
        executor.run(
            harness.stack.compose("down"), harness.root, harness.stack.environment()
        )


@pytest.mark.parametrize(
    ("cookie", "accepted"),
    [
        ("better-auth.session_token=abc", True),
        ("better-auth-39538.session_token=abc", True),
        ("better-auth-39539.session_token=abc", False),
        ("better-auth-٣٩.session_token=abc", False),
        ("better-auth-.session_token=abc", False),
        ("other.session_token=abc", False),
        ("better-auth-39538.session_tokenX=abc", False),
    ],
)
def test_session_cookie_name_is_the_stacks_own(cookie: str, accepted: bool) -> None:
    from metrics_book.dev.monitoring import _is_session_cookie

    assert _is_session_cookie(cookie, 39538) is accepted
