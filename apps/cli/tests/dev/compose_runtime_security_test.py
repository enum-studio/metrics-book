import json
import os
import subprocess
from dataclasses import asdict, replace
from pathlib import Path

import pytest
import yaml
from cli_support import resource_prefix

from metrics_book.commands.dev import stack_refused
from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.monitoring import PREVIEW_ENV_FILE
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import Stack, check_env_file, open_stack
from metrics_book.dev.workspace import locate

CANARY = "MB_COMPOSE_SYNTHETIC_SCALAR"


@pytest.fixture
def runtime_stack(acme: Path, repo_root: Path) -> Stack:
    image = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"][
        "postgres"
    ]["image"]
    (acme / "compose.yml").write_text(
        yaml.safe_dump(
            {
                "services": {
                    "jobs": {
                        "image": image,
                        "tmpfs": ["/var/lib/postgresql"],
                        "mem_limit": "128m",
                        "cpus": 0.5,
                    }
                }
            }
        )
    )
    overlay = acme / "empty.yml"
    overlay.write_text("services: {}\n")
    return replace(
        open_stack(locate(acme), project_images("acme", "a" * 40)), overlay=overlay
    )


@pytest.fixture
def runtime_container(docker_engine: None) -> SubprocessExecutor:
    return SubprocessExecutor()


@pytest.mark.parametrize(
    "arguments",
    [
        ("logs", CANARY),
        ("port", CANARY, "5432"),
        ("exec", "--no-TTY", "jobs", "mbr", "request", "chain"),
    ],
)
def test_runtime_compose_capture_withholds_stderr_from_refusals(
    runtime_container: SubprocessExecutor,
    runtime_stack: Stack,
    arguments: tuple[str, ...],
    capfd: pytest.CaptureFixture[str],
) -> None:
    # exec runs a real failing child in a running Postgres container below.
    stack = runtime_stack
    executor = runtime_container
    if arguments[0] == "exec":
        model = yaml.safe_load((stack.root / "compose.yml").read_text())
        model["services"]["jobs"].update(
            {
                "container_name": "mb_compose_exec-"
                + derive_dev_identity(stack.root).project_name,
                "environment": {"POSTGRES_HOST_AUTH_METHOD": "trust"},
                "tmpfs": ["/var/lib/postgresql"],
                "mem_limit": "128m",
                "cpus": 0.5,
            }
        )
        (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
        # A synthetic command emits the same failing exec diagnostics as mbr.
        arguments = (
            "exec",
            "--no-TTY",
            "jobs",
            "sh",
            "-c",
            "echo " + CANARY + " >&2; exit 7",
        )
    try:
        if arguments[0] == "exec":
            executor.run(
                stack.compose("up", "--detach", "--pull", "never"),
                stack.root,
                stack.environment(),
            )
        with pytest.raises(DevError) as caught:
            executor.capture(stack.compose(*arguments), stack.root, stack.environment())
        assert caught.value.value != 0
        assert caught.value.field == "process.exit_code"
        assert CANARY not in json.dumps(
            [asdict(reason) for reason in stack_refused(caught.value).refusals]
        )
        assert CANARY not in str(caught.value)
        assert "mb dev logs" in (caught.value.suggestion or "")
        output = capfd.readouterr()
        assert CANARY not in output.out + output.err
    finally:
        if arguments[0] == "exec":
            executor.run(stack.compose("down"), stack.root, stack.environment())


@pytest.mark.parametrize(
    "entry",
    [
        "KEY=abc$" + CANARY,
        'KEY="abc$' + CANARY + '"',
        "A='x' ALERT_X=" + CANARY,
        "A='x' REPORT_PREVIEW_PRIVATE_JWK=" + CANARY,
    ],
)
def test_warning_and_extra_assignment_are_refused_by_line_only(
    tmp_path: Path, entry: str
) -> None:
    (tmp_path / ".env.local").write_text(entry + "\n")
    with pytest.raises(DevError) as caught:
        check_env_file(tmp_path, Path(".env.local"))
    assert caught.value.field == ".env.local"
    assert caught.value.value == 1
    assert CANARY not in str(caught.value)
    assert caught.value.suggestion
    if "$" in entry:
        assert "single-quote" in caught.value.suggestion


def test_single_quoted_password_with_dollar_still_works(
    runtime_container: SubprocessExecutor, runtime_stack: Stack
) -> None:
    path = runtime_stack.root / ".env.local"
    path.write_text("KEY='abc$" + CANARY + "'\n")
    stack = replace(runtime_stack, env_files=(*runtime_stack.env_files, path))
    model = yaml.safe_load((stack.root / "compose.yml").read_text())
    model["services"]["jobs"].update({"environment": ["KEY"], "network_mode": "none"})
    # An explicit external default keeps the ownership overlay from adding a bridge.
    model["networks"] = {"default": {"external": True, "name": "none"}}
    (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    executor = runtime_container
    try:
        output = executor.capture(
            stack.compose(
                "run",
                "--rm",
                "--no-deps",
                "--name",
                "mb_compose_dollar-" + stack.identity.project_name,
                "jobs",
                "sh",
                "-c",
                'printf "%s" "$KEY"',
            ),
            stack.root,
            stack.environment(),
        )
        assert output == "abc$" + CANARY
    finally:
        executor.run(stack.compose("down"), stack.root, stack.environment())


def test_preview_service_env_file_is_checked(runtime_stack: Stack) -> None:
    preview = runtime_stack.root / PREVIEW_ENV_FILE
    preview.parent.mkdir(parents=True, exist_ok=True)
    preview.write_text(json.dumps({"kty": "OKP", "d": CANARY}))
    stack = replace(runtime_stack, with_previews=True)
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().capture(
            stack.compose("ps"), stack.root, stack.environment()
        )
    assert caught.value.field == str(PREVIEW_ENV_FILE)
    assert caught.value.value == 1
    assert CANARY not in str(caught.value)


@pytest.mark.parametrize("method", ["run", "capture"])
@pytest.mark.parametrize(
    "arguments", [("--env-file=x", "ps"), ("--unknown", "ps"), ("--env-file",)]
)
def test_executor_refuses_compose_without_explicit_stack_preflight(
    tmp_path: Path,
    arguments: tuple[str, ...],
    method: str,
) -> None:
    with pytest.raises(DevError, match=r"Stack\.compose"):
        getattr(SubprocessExecutor(), method)(
            ["docker", "compose", *arguments], tmp_path, {}
        )


@pytest.mark.parametrize("fault", ["env", "model"])
def test_manual_suggestion_reproduces_real_error_in_clean_environment(
    acme: Path,
    fault: str,
) -> None:
    stack = open_stack(locate(acme), project_images("acme", "a" * 40))
    (acme / ".env.local").write_text(
        "KEY=" + CANARY + "\n" if fault == "env" else "KEY=synthetic\n"
    )
    model = yaml.safe_load((acme / "compose.yml").read_text())
    model["services"]["jobs"]["ports"] = (
        ["${KEY}:5432:5432"] if fault == "env" else "invalid"
    )
    (acme / "compose.yml").write_text(yaml.safe_dump(model))
    stack = replace(stack, env_files=(*stack.env_files, acme / ".env.local"))
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().capture(stack.compose("ps"), acme, stack.environment())
    suggestion = caught.value.suggestion or ""
    command = suggestion.removeprefix("Ask a person to run ").split(" locally;", 1)[0]
    result = subprocess.run(
        ["/bin/sh", "-c", command],
        cwd=acme,
        env={"PATH": os.environ["PATH"]},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert (
        "invalid IP address" if fault == "env" else "services.jobs.ports"
    ) in result.stderr
    assert "MB_API_IMAGE is not set" not in result.stderr
    for name in stack.environment():
        assert name + "=" in command


def test_model_diagnostic_flags_still_read_implicit_env(runtime_stack: Stack) -> None:
    (runtime_stack.root / ".env").write_text('KEY="' + CANARY + "\n")
    command = [
        "docker",
        "compose",
        "--project-directory",
        str(runtime_stack.root),
        "--file",
        str(runtime_stack.root / "compose.yml"),
        "config",
        "--quiet",
        "--no-interpolate",
        "--no-env-resolution",
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    assert result.returncode == 1
    assert CANARY in result.stderr


@pytest.mark.parametrize(
    ("entry", "expected"),
    [
        (b"A=1\rALERT_SMTP_PASSWORD=x\n", {"A": "1\rALERT_SMTP_PASSWORD=x"}),
        (b"A='x' ALERT_X=y\n", {"A": "x", "ALERT_X": "y"}),
        (b"A=1\0ALERT_X=2\n", {"A": "1\0ALERT_X=2"}),
        (b"alert_x=1\n", {"alert_x": "1"}),
        (b'A="first\nB=second"\n', {"A": "first\nB=second"}),
    ],
)
def test_real_compose_assignment_boundaries(
    runtime_stack: Stack, entry: bytes, expected: dict[str, str]
) -> None:
    path = runtime_stack.root / "fixture.env"
    path.write_bytes(entry)
    model = yaml.safe_load((runtime_stack.root / "compose.yml").read_text())
    model["services"]["jobs"]["env_file"] = [str(path)]
    (runtime_stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    result = subprocess.run(
        runtime_stack.compose("config", "--format", "json"),
        env=SubprocessExecutor.environment(runtime_stack.environment()),
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert json.loads(result.stdout)["services"]["jobs"]["environment"] == expected


def test_runtime_bind_error_is_withheld_from_capture_but_streamed_by_run(
    runtime_container: SubprocessExecutor,
    runtime_stack: Stack,
    capfd: pytest.CaptureFixture[str],
) -> None:
    stack = runtime_stack
    path = stack.root / "fixture.env"
    path.write_text("BACKUP_PATH=" + str(stack.root / CANARY) + "\n")
    stack = replace(stack, env_files=(*stack.env_files, path))
    model = yaml.safe_load((stack.root / "compose.yml").read_text())
    model["services"]["jobs"].update(
        {
            "container_name": "mb_compose_bind-"
            + derive_dev_identity(stack.root).project_name,
            "network_mode": "none",
            "volumes": [
                {
                    "type": "bind",
                    "source": "${BACKUP_PATH}",
                    "target": "/fixture",
                    "bind": {"create_host_path": False},
                }
            ],
        }
    )
    model["networks"] = {"default": {"external": True, "name": "none"}}
    (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    executor = runtime_container
    try:
        for method in ("capture", "run"):
            with pytest.raises(DevError) as caught:
                getattr(executor, method)(
                    stack.compose("up", "--no-start", "--pull", "never"),
                    stack.root,
                    stack.environment(),
                )
            assert caught.value.field == "process.exit_code"
            assert CANARY not in str(caught.value)
            output = capfd.readouterr()
            assert output.out == ""
            assert (CANARY in output.err) == (method == "run")
    finally:
        executor.run(stack.compose("down"), stack.root, stack.environment())


def test_invalid_port_value_is_withheld_by_preflight(
    runtime_stack: Stack, capfd: pytest.CaptureFixture[str]
) -> None:
    stack = runtime_stack
    path = stack.root / "fixture.env"
    path.write_text("MB_API_BIND=" + CANARY + "\n")
    stack = replace(stack, env_files=(*stack.env_files, path))
    model = yaml.safe_load((stack.root / "compose.yml").read_text())
    model["services"]["jobs"]["ports"] = ["${MB_API_BIND}:5432:5432"]
    (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().run(
            stack.compose("up", "--no-start"), stack.root, stack.environment()
        )
    assert caught.value.field == "compose.config"
    assert CANARY not in str(caught.value)
    output = capfd.readouterr()
    assert CANARY not in output.out + output.err


@pytest.mark.parametrize(
    ("case", "entry", "hidden"),
    [
        (
            "comment_alert",
            'A="first\n# " ALERT_SMTP_PASSWORD=' + CANARY + "\n",
            "ALERT_SMTP_PASSWORD",
        ),
        (
            "comment_preview",
            'A="first\n# " REPORT_PREVIEW_PRIVATE_JWK=' + CANARY + "\n",
            "REPORT_PREVIEW_PRIVATE_JWK",
        ),
        ("assignment_close", 'A="first\nB=1" ALERT_X=' + CANARY + "\n", "ALERT_X"),
        ("comment_interpolation", 'A="first\n# $' + CANARY + '"\n', None),
    ],
)
def test_measure_compose_multiline_quote_behavior(
    runtime_stack: Stack,
    repo_root: Path,
    case: str,
    entry: str,
    hidden: str | None,
) -> None:
    stack = runtime_stack
    source = stack.root / "fixture.env"
    source.write_text(entry)
    model = yaml.safe_load((stack.root / "compose.yml").read_text())
    model["services"]["jobs"]["env_file"] = [str(source)]
    (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    result = subprocess.run(
        stack.compose("config", "--format", "json"),
        env={
            name: value
            for name, value in SubprocessExecutor.environment(
                stack.environment()
            ).items()
            if name != CANARY
        },
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    evidence = repo_root / ".metrics_book/state" / resource_prefix() / "recheck"
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / ("multiline-" + case + ".json")).write_text(
        json.dumps(
            {
                "exit_code": result.returncode,
                "stdout": result.stdout.replace(CANARY, "<synthetic scalar>"),
                "stderr": result.stderr.replace(CANARY, "<synthetic scalar>"),
            },
            indent=2,
        )
    )
    assert result.returncode == 0
    environment = json.loads(result.stdout)["services"]["jobs"]["environment"]
    if hidden:
        assert environment[hidden] == CANARY
    else:
        assert CANARY in result.stderr


@pytest.mark.parametrize(
    "name", ["MB_API_IMAGE", "MB_JOBS_IMAGE", "MB_ANFRA_IMAGE", "MB_CERBOS_IMAGE"]
)
def test_process_image_assignments_override_env_file_values(
    runtime_stack: Stack,
    name: str,
) -> None:
    stack = runtime_stack
    source = stack.root / "fixture.env"
    source.write_text(name + "=" + CANARY + "\n")
    model = yaml.safe_load((stack.root / "compose.yml").read_text())
    model["services"]["jobs"]["image"] = "${" + name + "}"
    (stack.root / "compose.yml").write_text(yaml.safe_dump(model))
    stack = replace(stack, env_files=(*stack.env_files, source))
    result = subprocess.run(
        stack.compose("config", "--format", "json"),
        env=SubprocessExecutor.environment(stack.environment()),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert CANARY not in result.stdout + result.stderr
    assert (
        json.loads(result.stdout)["services"]["jobs"]["image"]
        == stack.environment()[name]
    )
