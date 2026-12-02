import json
import os
import signal
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from types import ModuleType

import pytest
import testkit
import yaml
from cli_support import resource_prefix

from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import existing_stack, open_stack
from metrics_book.dev.workspace import locate

CANARY = "synthetic-i-3pp3-private-scalar"
COMPACT_KEY = json.dumps({"kty": "OKP", "d": CANARY}, separators=(",", ":"))
CASES = {
    "symlink": (COMPACT_KEY, None),
    "dangling_symlink": ("", None),
    "bare_key": (COMPACT_KEY, 1),
    "pretty_key": (json.dumps({"kty": "OKP", "d": CANARY}, indent=2), 1),
    "bad_line": (f"# comment\n\nOPENAI_API_KEY=test\n{COMPACT_KEY}\n", 4),
    "fifo": ("", None),
    "directory": ("", None),
    "preview": (f"REPORT_PREVIEW_PRIVATE_JWK={COMPACT_KEY}\n", 1),
    "alert": (f"ALERT_SMTP_PASSWORD={CANARY}\n", 1),
    "bad_name": (f"1BAD={CANARY}\n", 1),
    "export": (f"export REPORT_PREVIEW_PRIVATE_JWK={COMPACT_KEY}\n", 1),
    "export_alert": (f"  export ALERT_SMTP_PASSWORD={CANARY}\n", 1),
    "not_utf8": ("", 1),
}
PS = """
import typer
from metrics_book.commands.dev import stack_refused
from metrics_book.dev import DevError
from metrics_book.dev.images import project_images
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import open_stack
from metrics_book.dev.workspace import locate
from metrics_book.output.result import refusing
from pathlib import Path
import sys
@refusing('dev ps')
def command(json_output=False):
    try:
        stack = open_stack(locate(Path.cwd()), project_images('fixture', 'a' * 40))
        SubprocessExecutor().capture(
            stack.compose('ps'), stack.root, stack.environment()
        )
    except DevError as error:
        raise stack_refused(error) from error
try:
    command(json_output='--json' in sys.argv)
except typer.Exit as error:
    sys.exit(error.exit_code)
"""


def invoke(
    root: Path, command: str, json_output: bool, timeout: int = 60
) -> subprocess.CompletedProcess[str]:
    argv = (
        [sys.executable, "-I", "-c", PS]
        if command == "ps"
        else [sys.executable, "-I", "-m", "metrics_book", "dev", command]
    )
    if command == "logs":
        argv += ["jobs", "--tail", "1"]
    if json_output:
        argv += ["--json"]
    # A regressed FIFO check must fail without leaving a blocked Compose child.
    with subprocess.Popen(
        argv,
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            pytest.fail("dev command blocked on developer keys")
        return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "developer_keys_project", "fixture")
    # A regression in up must refuse before builds, not start an expensive build.
    compose = root / "compose.yml"
    model = yaml.safe_load(compose.read_text())
    model.pop("x-base-images")
    compose.write_text(yaml.safe_dump(model))
    return root


@pytest.mark.parametrize(
    "case,command,json_output",
    [(case, "logs", True) for case in CASES]
    + [
        ("bare_key", command, json_output)
        for command in ("up", "down", "logs", "ps")
        for json_output in (False, True)
        if (command, json_output) != ("logs", True)
    ]
    + [("symlink", "logs", False)],
)
def test_developer_file_refuses_without_disclosing_text(
    project: Path, case: str, command: str, json_output: bool
) -> None:
    contents, line = CASES[case]
    path = project / ".env.local"
    if case in {"symlink", "dangling_symlink"}:
        target = project / "synthetic-jwk"
        if case == "symlink":
            target.write_text(contents)
        path.symlink_to(target)
    elif case == "fifo":
        os.mkfifo(path)
    elif case == "directory":
        path.mkdir()
    elif case == "not_utf8":
        path.write_bytes(b"BAD=" + CANARY.encode() + b"\xff\n")
    else:
        path.write_text(contents)

    result = invoke(project, command, json_output)

    assert result.returncode == 1
    assert CANARY not in result.stdout + result.stderr
    if json_output:
        document = json.loads(result.stdout)
        assert document["ok"] is False
        (refusal,) = document["refusals"]
        assert refusal["code"] == "dev.refused"
        assert refusal["field"] == ".env.local"
        assert refusal["value"] == line
        assert refusal["rule"] and refusal["suggestion"]
        assert result.stderr == ""
    else:
        assert result.stdout == ""
        assert ".env.local" in result.stderr
        assert "must" in result.stderr
        if line is not None:
            assert f"line {line}" in result.stderr
        else:
            assert "regular file without symlinks" in result.stderr


@pytest.mark.parametrize("method", ["run", "capture"])
@pytest.mark.parametrize("command", ["up", "down", "logs", "ps"])
def test_other_env_file_diagnostics_never_reach_output_or_refusals(
    project: Path, method: str, command: str, capfd: pytest.CaptureFixture[str]
) -> None:
    opened = open_stack(locate(project), project_images("fixture", "a" * 40))
    other = project / "other.env"
    other.write_text(COMPACT_KEY)
    opened = replace(opened, env_files=(*opened.env_files, other))
    argv = opened.compose(command)
    given = opened.environment()
    # Establish that this real Compose error contains the synthetic file text.
    raw = subprocess.run(
        argv,
        cwd=project,
        env=SubprocessExecutor.environment(given),
        capture_output=True,
        text=True,
        check=False,
    )
    assert raw.returncode != 0 and CANARY in raw.stderr

    with pytest.raises(DevError) as caught:
        getattr(SubprocessExecutor(), method)(argv, project, given)

    output = capfd.readouterr()
    assert CANARY not in output.out + output.err + str(caught.value)
    assert caught.value.field == "other.env"
    assert caught.value.value == 1
    assert "line 1" in str(caught.value)
    assert caught.value.suggestion


def test_good_developer_keys_work_with_real_compose(
    subprocess: ModuleType, project: Path, repo_root: Path
) -> None:
    (project / ".env.local").write_text(
        "# Development source and embedding keys\n\n  # indented comment\n"
        "SOURCES__SHOPIFY__ACCESS_TOKEN=synthetic-test-token\n"
        "  export OPENAI_API_KEY=synthetic=a#b\nGEMINI_API_KEY='synthetic = # value'\n"
    )
    # Real Postgres, with no persistent or anonymous Docker volumes.
    image = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"][
        "postgres"
    ]["image"]
    original_compose = (project / "compose.yml").read_text()
    (project / "compose.yml").write_text(
        yaml.safe_dump(
            {
                "services": {
                    "jobs": {
                        "container_name": f"{resource_prefix()}-keys-"
                        + derive_dev_identity(project).project_name,
                        "image": image,
                        "network_mode": "none",
                        "environment": {"POSTGRES_HOST_AUTH_METHOD": "trust"},
                        "env_file": [".env.local"],
                        "tmpfs": ["/var/lib/postgresql"],
                        "mem_limit": "128m",
                        "cpus": 0.5,
                        "healthcheck": {
                            "test": ["CMD", "pg_isready"],
                            "interval": "1s",
                            "timeout": "2s",
                            "retries": 30,
                        },
                    }
                },
                "networks": {"default": {"external": True, "name": "none"}},
            }
        )
    )
    fixture_compose = (project / "compose.yml").read_text()
    overlay = project / "empty.yml"
    overlay.write_text("services: {}\n")
    opened = replace(
        open_stack(locate(project), project_images("fixture", "a" * 40)),
        overlay=overlay,
    )
    executor = SubprocessExecutor()
    try:
        executor.run(
            opened.compose("up", "--detach", "--wait"), project, opened.environment()
        )
        resolved = json.loads(
            executor.capture(
                opened.compose("config", "--format", "json"),
                project,
                opened.environment(),
            )
        )
        assert (
            resolved["services"]["jobs"]["environment"]["OPENAI_API_KEY"]
            == "synthetic=a#b"
        )
        assert (
            resolved["services"]["jobs"]["environment"]["GEMINI_API_KEY"]
            == "synthetic = # value"
        )
        assert (
            resolved["services"]["jobs"]["environment"][
                "SOURCES__SHOPIFY__ACCESS_TOKEN"
            ]
            == "synthetic-test-token"
        )
        assert (
            json.loads(
                executor.capture(
                    opened.compose("ps", "--format", "json"),
                    project,
                    opened.environment(),
                )
            )["Health"]
            == "healthy"
        )
        assert "ready to accept connections" in executor.capture(
            opened.compose("logs", "jobs"), project, opened.environment()
        )
        (project / "compose.yml").write_text(original_compose)
        live = existing_stack(locate(project), executor)
        for arguments in (
            ["config", "--quiet"],
            ["logs", "--no-color", "--tail", "1", "jobs"],
        ):
            completed = subprocess.run(
                live.compose(*arguments),
                cwd=project,
                env=executor.environment(live.environment()),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=False,
            )
            assert completed.returncode == 0
        assert invoke(project, "logs", True).returncode == 0
        (project / ".env.local").write_text(f"  export ALERT_SMTP_PASSWORD={CANARY}\n")
        for json_output in (False, True):
            refused = invoke(project, "down", json_output)
            assert refused.returncode == 1
            assert CANARY not in refused.stdout + refused.stderr
            if json_output:
                (reason,) = json.loads(refused.stdout)["refusals"]
                assert "receiver.env" in reason["suggestion"]
                assert "Remove" in reason["suggestion"]
        running = subprocess.run(
            [
                "docker",
                "ps",
                "--filter",
                f"label=com.docker.compose.project={live.identity.project_name}",
                "--format",
                "{{.Names}}",
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=True,
        )
        assert f"{resource_prefix()}-keys-" in running.stdout
        (project / ".env.local").write_text("export OPENAI_API_KEY=synthetic=a#b\n")
        stopped = invoke(project, "down", True, timeout=120)
        assert stopped.returncode == 0, stopped.stdout + stopped.stderr
        assert json.loads(stopped.stdout)["volumes_removed"] is False
    finally:
        (project / ".env.local").write_text("OPENAI_API_KEY=synthetic-safe\n")
        (project / "compose.yml").write_text(fixture_compose)
        try:
            executor.run(opened.compose("down"), project, opened.environment())
        finally:
            (project / "compose.yml").write_text(original_compose)


def test_interrupted_key_refusal_still_removes_its_container(
    subprocess: ModuleType,
    project: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original = invoke
    calls: list[tuple[str, bool]] = []

    # A zero budget forces a real timeout while the invalid file remains in place.
    def interrupt(
        root: Path, command: str, json_output: bool, timeout: int = 60
    ) -> subprocess.CompletedProcess[str]:
        calls.append((command, json_output))
        return original(
            root,
            command,
            json_output,
            timeout=0 if command == "down" and not json_output else timeout,
        )

    monkeypatch.setitem(globals(), "invoke", interrupt)
    name = f"{resource_prefix()}-keys-" + derive_dev_identity(project).project_name
    try:
        with pytest.raises(pytest.fail.Exception, match="blocked on developer keys"):
            test_good_developer_keys_work_with_real_compose(
                subprocess, project, repo_root
            )
        assert calls[-1] == ("down", False)
        assert (
            subprocess.check_output(
                ["docker", "ps", "-aq", "--filter", f"name=^{name}$"], text=True
            )
            == ""
        )
    finally:
        (project / ".env.local").write_text("OPENAI_API_KEY=synthetic-safe\n")
        original(project, "down", True, timeout=120)
