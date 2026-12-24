"""A supervised sync worker receives credentials after protecting its process."""

import ast
import json
import os
import signal
import subprocess
import sys
from pathlib import Path

import pytest
import yaml
from lane_environment_support import FIRST, SECOND, lane_project

from metrics_book.project import load_project
from metrics_book_runner.cli import supervise
from metrics_book_runner.lane_environment import LaneEnvironment, lane_environment

pytestmark = pytest.mark.usefixtures("registered_sync_adapter")


@pytest.mark.parametrize(
    "payload",
    [
        b"{synthetic",
        b"[]",
        pytest.param(b"[" * 16000, id="nested"),
        b'{"DATABASE_URL":1}',
        b'{"FUTURE_SECRET":"synthetic"}',
        b"\xff",
        "synthetic",
        "-1",
        "9999999999999999999999999",
    ],
)
def test_bad_worker_pipe_refuses_without_traceback(payload: bytes | str) -> None:
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb") as reader, os.fdopen(write_fd, "wb") as writer:
        with subprocess.Popen(
            [
                str(Path(sys.executable).with_name("mbr")),
                "--mb-sync-credentials-fd",
                payload if isinstance(payload, str) else str(reader.fileno()),
            ],
            pass_fds=(reader.fileno(),),
            env={"PATH": os.defpath},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as process:
            writer.write(payload if isinstance(payload, bytes) else b"")
            writer.close()
            try:
                stdout, stderr = process.communicate(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
                raise
        result = subprocess.CompletedProcess(
            process.args, process.returncode, stdout, stderr
        )
    assert result.returncode == 1
    refusal = json.loads(result.stderr.strip().splitlines()[-1])
    assert refusal["code"] == "sync.credentials_invalid"
    assert refusal["field"] == "sync.credentials.pipe"
    assert refusal["value"] == "invalid"
    assert refusal["rule"] and refusal["suggestion"]
    assert "Traceback" not in result.stderr
    assert "synthetic" not in result.stdout + result.stderr


def test_worker_credentials_follow_the_lane_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner import lane_environment as policy
    from metrics_book_runner.identity import sync_credentials

    monkeypatch.setattr(
        policy, "SYNC_WORKER_CREDENTIAL_NAMES", frozenset({"TEST_CREDENTIAL"})
    )
    assert sync_credentials({"TEST_CREDENTIAL": "synthetic"}, worker=True) == {
        "TEST_CREDENTIAL": "synthetic"
    }


def test_runner_tracebacks_never_show_locals() -> None:
    from metrics_book_runner import cli
    from metrics_book_runner.cli import app

    assert app.pretty_exceptions_show_locals is False
    # Pin the choice even if Typer changes its default in a later release.
    assert cli.__file__ is not None
    tree = ast.parse(Path(cli.__file__).read_text())
    constructor = next(
        node.value
        for node in ast.walk(tree)
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "app"
            for target in node.targets
        )
    )
    assert isinstance(constructor, ast.Call)
    assert any(
        option.arg == "pretty_exceptions_show_locals"
        and isinstance(option.value, ast.Constant)
        and option.value.value is False
        for option in constructor.keywords
    )


CONNECTION = "CONNECTION__CRM__TOKEN"
SYNC_NAMES = {
    FIRST,
    SECOND,
    "DATABASE_URL",
    "SYNC_GRANT_DATABASE_URL",
    "SYNC_RESULT_WRITER_DATABASE_URL",
    "WAREHOUSE_EXPORT_READER_DATABASE_URL",
    "SYNC_MASKING_KEY",
    "VICTORIAMETRICS_PASSWORD",
    "GATUS_TOKEN",
}
ACTION_NAMES = {CONNECTION, "SYNC_GRANT_DATABASE_URL", "VICTORIAMETRICS_PASSWORD"}


def connected(root: Path) -> Path:
    """The project of the sync lane's tests, with a connection beside its syncs."""
    entries = yaml.safe_load((root / "secrets.yml").read_text())
    entries.append({**entries[0], "name": CONNECTION})
    (root / "secrets.yml").write_text(yaml.safe_dump(entries))
    (root / "connections").mkdir()
    (root / "connections/crm.yml").write_text(
        yaml.safe_dump(
            {
                "kind": "http",
                "origin": "https://public.test",
                "secret_names": [CONNECTION],
                "allow": [
                    {"operation": "create_task", "method": "POST", "path": "/tasks"}
                ],
            }
        )
    )
    return root


@pytest.mark.parametrize(
    "command,lane,names",
    [
        ("sync-worker", "sync", SYNC_NAMES),
        ("action-worker", "actions", ACTION_NAMES),
    ],
)
def test_supervised_worker_starts_without_credentials(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    lane: LaneEnvironment,
    names: set[str],
) -> None:
    project = load_project(connected(lane_project(tmp_path / "project")))
    source = {
        "PATH": os.defpath,
        "PROJECT_ROOT": str(project.root),
        "GIT_SHA": "a" * 40,
        **dict.fromkeys(SYNC_NAMES | ACTION_NAMES, "synthetic"),
        "FUTURE_SECRET": "synthetic",
    }
    report = tmp_path / "report.json"
    script = tmp_path / "worker.py"
    script.write_text(
        "import json,os,signal,time; from pathlib import Path\n"
        "initial = sorted(os.environ)\n"
        "from metrics_book_runner import entry\n"
        f"names = {names!r}\n"
        f"Path({str(report)!r}).write_text(json.dumps([initial, sorted(os.environ), "
        "all(os.environ.get(k) == 'synthetic' for k in names)]))\n"
        "while True:\n"
        "    os.kill(os.getppid(), signal.SIGTERM); time.sleep(.01)\n"
    )
    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        signal.signal(signal.SIGTERM, lambda *_: None)
        with monkeypatch.context() as patched:
            patched.setattr(os, "environ", source)
            status = supervise(
                [[sys.executable, "-I", str(script), command]], project=project
            )
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    assert status == 143
    initial, received, intact = json.loads(report.read_text())
    everything = SYNC_NAMES | ACTION_NAMES
    assert not everything.intersection(initial), "credentials entered the exec"
    # Its own names and none of the other lane's.
    assert everything.intersection(received) == names
    assert set(received) - {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"} == set(
        lane_environment(lane, project, source)
    )
    assert intact
