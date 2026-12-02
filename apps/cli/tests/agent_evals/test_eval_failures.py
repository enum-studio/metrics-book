import ipaddress
import subprocess
from pathlib import Path

import pytest

from metrics_book.agent_evals import docker as runtime
from metrics_book.output.refusal import RefusalError


def test_default_network_uses_docker_allocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []
    monkeypatch.delenv("MB_EVAL_SUBNET_POOL", raising=False)
    monkeypatch.setattr(
        runtime,
        "run_command",
        lambda argv, *a, **kw: (
            calls.append(argv) or subprocess.CompletedProcess(argv, 0, "", "")
        ),
    )
    runtime.create_network("example", tmp_path, [], ["--internal"])
    assert calls == [["docker", "network", "create", "--internal", "example"]]


@pytest.mark.parametrize(
    "pool", ["invalid", "8.8.8.0/24", "127.0.0.0/8", "::1/128", "10.0.0.0/29"]
)
def test_invalid_subnet_pool_refuses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, pool: str
) -> None:
    monkeypatch.setenv("MB_EVAL_SUBNET_POOL", pool)
    monkeypatch.setattr(
        runtime,
        "run_command",
        lambda *a, **kw: pytest.fail("invalid pool reached Docker"),
    )
    with pytest.raises(RefusalError) as error:
        runtime.create_network("unused", tmp_path, [], [])
    refusal = error.value.refusals[0]
    assert refusal.field == "MB_EVAL_SUBNET_POOL" and refusal.value == pool
    assert refusal.rule and refusal.suggestion


def test_explicit_pool_allocates_small_subnet(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []
    monkeypatch.setenv("MB_EVAL_SUBNET_POOL", "172.25.0.0/16")
    monkeypatch.setattr(
        runtime,
        "run_command",
        lambda argv, *a, **kw: (
            calls.append(argv) or subprocess.CompletedProcess(argv, 0, "", "")
        ),
    )
    runtime.create_network("unused", tmp_path, [], [])
    subnet = ipaddress.ip_network(
        next(arg.split("=", 1)[1] for arg in calls[0] if arg.startswith("--subnet="))
    )
    assert subnet.prefixlen == 28 and subnet.subnet_of(
        ipaddress.ip_network("172.25.0.0/16")
    )


def test_summary_keeps_known_usage_and_exclusions() -> None:
    from metrics_book.agent_evals.harness import summarize

    rows = [
        dict(
            skills="off",
            passed=passed,
            tokens=cost,
            cost_micro_usd=cost,
            turns=cost,
            duration_ms=1,
        )
        for passed, cost in [(True, 7), (None, None)]
    ]
    summary = summarize(rows, "off", 2)
    assert summary["pass_rate"] == 1 and summary["excluded_runs"] == 1
    assert summary["cost_micro_usd"] == 7 and summary["tokens"] == 7
    assert summary["unmeasured_runs"] == 1


@pytest.mark.parametrize(
    "failure", ["inspect", "network_timeout", "setup_timeout", "output_limit"]
)
def test_setup_failures_are_infrastructure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    from metrics_book.agent_evals.process import OutputLimitError

    def fail(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if (failure == "network_timeout" and argv[1:3] == ["network", "create"]) or (
            failure == "setup_timeout" and argv[1] == "create"
        ):
            raise subprocess.TimeoutExpired(argv, 1)
        if failure == "output_limit" and argv[1] == "exec":
            raise OutputLimitError("probe output limit")
        inspected = argv[1:3] == ["network", "inspect"]
        return subprocess.CompletedProcess(
            argv,
            int(inspected and failure == "inspect"),
            "10.1.0.0/28" if inspected else "",
            "inspect denied" if inspected else "",
        )

    monkeypatch.setattr(runtime, "run_command", fail)
    with (
        pytest.raises(runtime.EvalInfrastructureError),
        runtime.containers("unused", tmp_path, "claude", [], {"KEY": "synthetic"}),
    ):
        pytest.fail("failed setup yielded containers")


def test_cleanup_keeps_original_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []

    def fail(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        if argv[1:3] == ["network", "create"]:
            return subprocess.CompletedProcess(
                argv, int(argv[-1].endswith("-egress")), "", "original network error"
            )
        return subprocess.CompletedProcess(argv, 1, "", "cleanup error")

    monkeypatch.setattr(runtime, "run_command", fail)
    with (
        pytest.raises(
            runtime.EvalNetworkError, match="original network error"
        ) as error,
        runtime.containers("unused", tmp_path, "claude", [], {"KEY": "synthetic"}),
    ):
        pytest.fail("failed setup yielded containers")
    assert any("cleanup error" in note for note in error.value.__notes__)
    assert not any(argv[1] == "rm" for argv in calls)


@pytest.mark.parametrize(
    ("url", "safe"),
    [
        ("https://user:pa/ss@host/path", "https://host/path"),
        ("https://user:pa@ss@host/path?token=private", "https://host/path"),
        ("https://host/path?token=private", "https://host/path"),
        ("https://user:pa?ss@host/path", "https://host/path"),
        ("https://host/path#access_token=private", "https://host/path"),
    ],
)
def test_docker_errors_redact_malformed_userinfo_and_queries(
    url: str, safe: str
) -> None:
    assert str(runtime.EvalInfrastructureError("Docker: " + url)) == "Docker: " + safe


def test_agent_cleanup_preserves_pending_error() -> None:
    with pytest.raises(ValueError, match="original") as error:
        try:
            raise ValueError("original")
        finally:
            with runtime.agent_cleanup():
                raise OSError("agent-chosen-name")
    assert error.value.__notes__ == ["agent cleanup failed"]


@pytest.mark.parametrize(
    "document", ['{"type":"item.completed","item":1}', '{"type":"result","usage":1}']
)
def test_non_object_agent_events_are_value_errors(
    tmp_path: Path, document: str
) -> None:
    import sys

    from metrics_book.agent_evals.process import run_command, usage

    with pytest.raises(ValueError):
        result = run_command(
            [sys.executable, "-c", "print(" + repr(document) + ")"],
            tmp_path,
            events=True,
        )
        usage("claude", result.stdout)


@pytest.mark.parametrize(
    "status,message",
    [
        (125, "start failed"),
        (1, "Cannot connect to the Docker daemon"),
        (137, ""),
        (1, "agent failed"),
        (125, "agent failed"),
        (137, "Cannot connect to the Docker daemon but still running"),
    ],
)
def test_docker_execution_classifies_failures(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, status: int, message: str
) -> None:
    def execute(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if argv[1] == "inspect" and (
            status == 137 or message == "agent failed" or "still running" in message
        ):
            return subprocess.CompletedProcess(argv, 0, "exited", "")
        return subprocess.CompletedProcess(argv, status, "", message)

    monkeypatch.setattr(runtime, "run_command", execute)
    if (status == 125 and message != "agent failed") or (
        "daemon" in message and "still running" not in message
    ):
        with pytest.raises(runtime.EvalInfrastructureError, match=message):
            runtime.execution_command(
                ["docker", "start", "example"], tmp_path, name="example"
            )
    else:
        assert (
            runtime.execution_command(
                ["docker", "start", "example"], tmp_path, name="example"
            ).returncode
            == status
        )


def test_missing_host_directory_is_infrastructure(tmp_path: Path) -> None:
    with pytest.raises(runtime.EvalInfrastructureError, match="FileNotFoundError"):
        runtime.execution_command(
            ["docker", "version"], tmp_path / "missing", name="missing"
        )


@pytest.mark.parametrize("state", ["running", "created", "unavailable"])
def test_eval_attach_timeout_checks_docker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, state: str
) -> None:
    def execute(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if argv[1] == "inspect":
            return subprocess.CompletedProcess(
                argv, int(state == "unavailable"), state, "daemon unavailable"
            )
        raise subprocess.TimeoutExpired(argv, 1)

    monkeypatch.setattr(runtime, "run_command", execute)
    error = (
        subprocess.TimeoutExpired
        if state == "running"
        else runtime.EvalInfrastructureError
    )
    with pytest.raises(error):
        runtime.execution_command(
            ["docker", "start", "--attach", "example"], tmp_path, name="example"
        )


@pytest.mark.parametrize("operation", ["setup", "info"])
def test_docker_calls_allow_busy_daemon(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    def delayed(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        assert kwargs["timeout"] == 600
        return subprocess.CompletedProcess(argv, 1, "", "daemon unavailable")

    monkeypatch.setattr(runtime, "run_command", delayed)
    with pytest.raises((runtime.EvalInfrastructureError, RefusalError)):
        if operation == "setup":
            runtime.setup_command(["docker", "create", "example"], tmp_path)
        else:
            runtime.build_image(tmp_path)


@pytest.mark.parametrize(
    "message",
    [
        "No such container: example",
        "removal of container example is already in progress",
    ],
)
def test_cleanup_waits_for_container_removal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, message: str
) -> None:
    remaining = iter(["example", ""])
    calls = []

    def execute(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        calls.append(argv[1])
        return subprocess.CompletedProcess(
            argv,
            int(argv[1] == "rm"),
            next(remaining) if argv[1] == "ps" else "",
            message if argv[1] == "rm" else "",
        )

    monkeypatch.setattr(runtime, "run_command", execute)
    runtime.cleanup_commands([["docker", "rm", "-f", "example"]], tmp_path)
    assert calls == ["rm", "ps", "ps"]
