import json
import os
import select
import shutil
import signal
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
import typer
import yaml
from cli_support import resource_prefix

from metrics_book.commands.dev import DEV_CODES, stack_refused
from metrics_book.dev import DevError
from metrics_book.dev.images import project_images
from metrics_book.dev.monitoring import MONITORING_ENV_FILE, PREVIEW_ENV_FILE
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import PASSWORDS_FILE, RECEIVER_ENV_FILE, Stack, open_stack
from metrics_book.dev.workspace import locate
from metrics_book.output.result import REFUSAL_CODES, refusing
from metrics_book.project import load_project

CANARY = "synthetic-i-3pp3-preflight-scalar"
ENV_FILES = [
    str(PASSWORDS_FILE),
    ".metrics_book/state/dev/restore.env",
    ".env.local",
    str(MONITORING_ENV_FILE),
    str(RECEIVER_ENV_FILE),
    str(PREVIEW_ENV_FILE),
]
BAD_VALUES = {
    "compact_key": json.dumps({"kty": "OKP", "d": CANARY}, separators=(",", ":")),
    "quote": "OPENAI_API_KEY='" + CANARY + "\n",
    "interpolation": "OPENAI_API_KEY=${MB_COMPOSE_REVIEW_ABSENT:?" + CANARY + "}\n",
    "dollar": "KEY=abc$" + CANARY.replace("-", "_") + "\n",
    "double_dollar": 'KEY="abc$' + CANARY.replace("-", "_") + '"\n',
    "extra_assignment": "A='x' ALERT_X=" + CANARY + "\n",
}


@pytest.fixture
def selected_stack(acme: Path) -> Stack:
    (acme / ".env.local").write_text("OPENAI_API_KEY=synthetic-valid\n")
    monitoring = acme / MONITORING_ENV_FILE
    monitoring.parent.mkdir(parents=True, exist_ok=True)
    monitoring.write_text(
        "MONITORING_API_KEY=synthetic-monitor\nGATUS_TOKEN=synthetic-gatus\n"
    )
    receiver = acme / RECEIVER_ENV_FILE
    receiver.write_text("ALERT_SMTP_PASSWORD=synthetic-smtp\n")
    receiver.chmod(0o600)
    preview = acme / PREVIEW_ENV_FILE
    preview.write_text("REPORT_PREVIEW_PRIVATE_JWK='synthetic-preview'\n")
    return replace(
        open_stack(
            locate(acme), project_images("acme", "a" * 40), with_monitoring=True
        ),
        with_previews=True,
    )


@pytest.mark.parametrize(
    "file,case,command,json_output",
    [(file, case, "ps", True) for file in ENV_FILES for case in BAD_VALUES]
    + [
        (ENV_FILES[0], "compact_key", command, json_output)
        for command in ("up", "down", "logs", "ps")
        for json_output in (False, True)
        if (command, json_output) != ("ps", True)
    ]
    + [(".env.local", "dollar", "ps", False)],
)
def test_every_env_file_refuses_without_exposing_parser_diagnostics(
    selected_stack: Stack,
    file: str,
    case: str,
    command: str,
    json_output: bool,
    capfd: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (selected_stack.root / file).write_text(BAD_VALUES[case])
    executor = SubprocessExecutor()
    # Compose's ps case has no registered CLI command to restore.
    monkeypatch.setitem(
        REFUSAL_CODES, "dev " + command, REFUSAL_CODES.get("dev " + command, DEV_CODES)
    )

    @refusing("dev " + command, DEV_CODES)
    def invoke(*, json_output: bool) -> None:
        try:
            arguments = [command]
            if command == "up":
                arguments += ["--detach"]
            elif command == "logs":
                arguments += ["jobs", "--tail", "1"]
            method = executor.run if command in {"up", "down"} else executor.capture
            method(
                selected_stack.compose(*arguments),
                selected_stack.root,
                selected_stack.environment(),
            )
        except DevError as error:
            raise stack_refused(error) from error

    with pytest.raises(typer.Exit) as caught:
        invoke(json_output=json_output)
    assert caught.value.exit_code == 1
    output = capfd.readouterr()
    assert CANARY not in output.out + output.err
    assert CANARY.replace("-", "_") not in output.out + output.err
    if json_output:
        (reason,) = json.loads(output.out)["refusals"]
        assert reason["code"] == "dev.refused"
        assert reason["value"] == 1
        assert reason["suggestion"]
        assert reason["field"] == file
        assert "line 1" in reason["rule"]
        assert output.err == ""
    else:
        assert output.out == ""
        assert file in output.err


@pytest.mark.parametrize("file", ENV_FILES)
@pytest.mark.parametrize("kind", ["symlink", "directory", "fifo"])
def test_every_selected_env_file_needs_a_regular_file_without_links(
    selected_stack: Stack,
    file: str,
    kind: str,
) -> None:
    target = selected_stack.root / file
    target.unlink()
    if kind == "symlink":
        source = selected_stack.root / "synthetic-target"
        source.write_text("OK=synthetic\n")
        target.symlink_to(source)
    elif kind == "directory":
        target.mkdir()
    else:
        os.mkfifo(target)
    script = """
import json, sys
from dataclasses import replace
from pathlib import Path
from metrics_book.dev import DevError
from metrics_book.dev.process import ComposeCommand, SubprocessExecutor
try:
    SubprocessExecutor().capture(
        ComposeCommand(tuple(json.loads(sys.argv[1])),
                       tuple(json.loads(sys.argv[3])),
                       tuple(Path(p) for p in json.loads(sys.argv[4]))),
        Path.cwd(), json.loads(sys.argv[2])
    )
except DevError as error:
    print(json.dumps({'field': error.field, 'rule': str(error)}))
    sys.exit(1)
"""
    with subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-c",
            script,
            json.dumps(list(selected_stack.compose("ps"))),
            json.dumps(selected_stack.environment()),
            json.dumps(list(selected_stack.compose("ps").preflight)),
            json.dumps([str(p) for p in selected_stack.compose("ps").env_files]),
        ],
        cwd=selected_stack.root,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            pytest.fail("env file guard blocked on a FIFO")
        assert process.returncode == 1
    reason = json.loads(stdout)
    assert reason["field"] == file
    assert "regular file without symlinks" in reason["rule"]
    assert stderr == ""


def test_invalid_compose_model_has_a_safe_manual_diagnostic_command(
    selected_stack: Stack,
) -> None:
    (selected_stack.root / "compose.yml").write_text("services: []\n")
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().capture(
            selected_stack.compose("logs", "jobs"),
            selected_stack.root,
            selected_stack.environment(),
        )
    assert caught.value.field == "compose.config"
    assert caught.value.value == 1
    assert "config --quiet" in (caught.value.suggestion or "")
    assert str(selected_stack.root / "compose.yml") in (caught.value.suggestion or "")
    assert "person" in (caught.value.suggestion or "")


@pytest.mark.parametrize("method", ["run", "capture"])
def test_other_children_keep_failure_diagnostics(
    tmp_path: Path,
    method: str,
    capfd: pytest.CaptureFixture[str],
) -> None:
    argv = [
        sys.executable,
        "-c",
        "import sys; print('synthetic child failure', file=sys.stderr); sys.exit(1)",
    ]
    with pytest.raises(DevError) as caught:
        getattr(SubprocessExecutor(), method)(argv, tmp_path, {})
    output = capfd.readouterr()
    if method == "run":
        assert "synthetic child failure" in output.err
    else:
        assert "synthetic child failure" in str(caught.value)
    assert caught.value.field == "process.exit_code"
    assert caught.value.value == 1


def test_run_streams_progress_before_the_child_finishes(tmp_path: Path) -> None:
    # Only the parent releases the child, after observing its progress.
    wrapper = """
import sys
from dataclasses import replace
from pathlib import Path
from metrics_book.dev.process import SubprocessExecutor
SubprocessExecutor().run([sys.executable, '-c',
    "import time; from pathlib import Path; print('synthetic progress', flush=True); "
    "\\nwhile not Path('release').exists(): time.sleep(0.02)"
], Path.cwd(), {})
"""
    with subprocess.Popen(
        [sys.executable, "-I", "-c", wrapper],
        cwd=tmp_path,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as child:
        try:
            assert child.stderr is not None
            ready, _, _ = select.select([child.stderr], [], [], 60)
            assert ready, "progress must arrive while the child is still running"
            assert child.stderr.readline() == b"synthetic progress\n"
            assert child.poll() is None
        finally:
            (tmp_path / "release").touch()
            child.communicate(timeout=60)
        assert child.returncode == 0


def test_git_capture_keeps_stderr(tmp_path: Path) -> None:
    with pytest.raises(DevError, match="not a git command") as caught:
        SubprocessExecutor().capture(["git", "i-3pp3-invalid-command"], tmp_path)
    assert caught.value.field == "process.exit_code"
    assert caught.value.value == 1


def test_real_up_preserves_preflight_metadata(
    tmp_path: Path,
    repo_root: Path,
    build_core_checkout: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = load_project(
        testkit.project(
            tmp_path / "up",
            resource_prefix().replace("-", "_"),
            code_owner="@test-operator",
        )
    )
    compose = project.root / "compose.yml"
    model = yaml.safe_load(compose.read_text())
    model["services"]["jobs"]["ports"] = "invalid"
    compose.write_text(yaml.safe_dump(model))
    docker = shutil.which("docker")
    assert docker is not None
    commands = tmp_path / "bin"
    commands.mkdir()
    build_seen = tmp_path / "build-seen"
    shim = commands / "docker"
    # Builds do not affect this refusal; every other Docker call stays real.
    shim.write_text(
        f"#!{sys.executable}\nimport os, sys\nfrom pathlib import Path\n"
        "if sys.argv[1] == 'build':\n"
        f"    Path({str(build_seen)!r}).touch()\n    sys.exit(0)\n"
        f"os.execv({docker!r}, [{docker!r}, *sys.argv[1:]])\n"
    )
    shim.chmod(0o700)
    with monkeypatch.context() as patch:
        patch.setenv("PATH", str(commands) + os.pathsep + os.environ["PATH"])
        with subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book",
                "dev",
                "up",
                "--core",
                str(build_core_checkout),
                "--json",
            ],
            cwd=project.root,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        ) as process:
            try:
                stdout, stderr = process.communicate(timeout=300)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate()
                pytest.fail("real CLI build did not finish in five minutes")
        evidence = repo_root / ".metrics_book/state" / resource_prefix()
        evidence.mkdir(parents=True, exist_ok=True)
        (evidence / "up-adapter-stdout.txt").write_text(stdout)
        (evidence / "up-adapter-stderr.txt").write_text(stderr)
        assert process.returncode == 1
        (reason,) = json.loads(stdout)["refusals"]
        assert reason["field"] == "compose.config"
        assert reason["value"] == 1
        assert "config --quiet" in reason["suggestion"]
        assert "person" in reason["suggestion"]
        assert build_seen.is_file()


MULTILINE_VALUES = {
    "comment_alert": 'A="first\n# " ALERT_SMTP_PASSWORD=' + CANARY + "\n",
    "comment_preview": 'A="first\n# " REPORT_PREVIEW_PRIVATE_JWK=' + CANARY + "\n",
    "assignment_close": 'A="first\nB=1" ALERT_X=' + CANARY + "\n",
    "comment_interpolation": 'A="first\n# $' + CANARY.replace("-", "_") + '"\n',
    "single_quote": "A='first\n# ' ALERT_X=" + CANARY + "\n",
    "escaped_close": 'A="first\\"\n# " ALERT_X=' + CANARY + "\n",
}


@pytest.mark.parametrize("file", ENV_FILES)
@pytest.mark.parametrize("case", MULTILINE_VALUES)
def test_every_env_file_refuses_an_open_quote_on_its_first_line(
    selected_stack: Stack, file: str, case: str, capfd: pytest.CaptureFixture[str]
) -> None:
    (selected_stack.root / file).write_text(MULTILINE_VALUES[case])
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().capture(
            selected_stack.compose("ps"),
            selected_stack.root,
            selected_stack.environment(),
        )
    assert caught.value.field == file
    assert caught.value.value == 1
    assert "line 1" in str(caught.value)
    assert "multiline" in (caught.value.suggestion or "")
    output = capfd.readouterr()
    assert CANARY not in str(caught.value) + output.out + output.err
    assert CANARY.replace("-", "_") not in str(caught.value) + output.out + output.err


def test_alert_receiver_never_reaches_a_cli_refusal(selected_stack: Stack) -> None:
    from metrics_book.dev.stack import PROFILE_STATE

    source = selected_stack.root / "stack.yml"
    with source.open("a") as file:
        file.write(
            "\nmonitoring:\n  alert_receiver: https://example.invalid/" + CANARY + "\n"
        )
    profile = selected_stack.root / PROFILE_STATE
    profile.write_text("restarts_only\n")
    (selected_stack.root / "compose.yml").write_text(
        "services:\n  api:\n    image: fixture:test\n    ports: invalid\n"
    )
    result = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book", "dev", "logs", "api", "--json"],
        cwd=selected_stack.root,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert CANARY not in result.stdout + result.stderr
    (reason,) = json.loads(result.stdout)["refusals"]
    assert reason["field"] == "compose.config"
    assert reason["value"] == 1
    assert "ALERT_RECEIVER" in reason["suggestion"]
    assert "monitoring.alert_receiver" in reason["suggestion"]


@pytest.mark.parametrize(
    "name",
    [
        "MB_API_IMAGE",
        "MB_JOBS_IMAGE",
        "MB_ANFRA_IMAGE",
        "MB_CERBOS_IMAGE",
        "MB_API_PORT",
        "MB_DEV_SUBNET_PREFIX",
        "MB_DEV_PREVIEW_ENV_FILE",
        "MB_DEV_VICTORIAMETRICS_URL",
        "MB_DEV_GATUS_URL",
    ],
)
def test_other_diagnostic_assignments_use_generated_values(
    selected_stack: Stack,
    name: str,
) -> None:
    from metrics_book.dev.stack import PROFILE_STATE

    root = selected_stack.root
    (root / ".env.local").write_text(name + "=" + CANARY + "\n")
    (root / PROFILE_STATE).write_text("restarts_only\n")
    (root / "compose.yml").write_text(
        "services:\n  api:\n    image: fixture:test\n    ports: invalid\n"
    )
    result = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book", "dev", "logs", "api", "--json"],
        cwd=root,
        env={**os.environ, name: CANARY},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert CANARY not in result.stdout + result.stderr
    (reason,) = json.loads(result.stdout)["refusals"]
    assert reason["field"] == "compose.config"
    assert reason["value"] == 1
    assert name + "=" in reason["suggestion"]
