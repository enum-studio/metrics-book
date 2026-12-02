import json
import sys
from dataclasses import asdict
from pathlib import Path

import pytest
from dev_support import FakeExecutor
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev import CHAIN_RUNNING, DevError
from metrics_book.dev.process import ComposeCommand, SubprocessExecutor
from metrics_book.ops import CHAIN_PENDING
from metrics_book.output.refusal import RefusalError


def test_run_reports_a_pending_chain_as_a_dev_refusal(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.run_refusal = "chain"
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])
    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.chain_running"
    assert refusal["field"] == "pipeline" and refusal["value"] == "chain"
    assert refusal["rule"] and refusal["suggestion"]


@pytest.mark.parametrize("altered", [False, True])
def test_run_preserves_only_the_fixed_chain_refusal_from_a_child(
    tmp_path: Path, altered: bool
) -> None:
    refusal = asdict(CHAIN_RUNNING)
    if altered:
        refusal["rule"] = "synthetic_child_diagnostic"
    document = {"refusals": [refusal], "error": "synthetic_child_diagnostic"}
    script = (
        "import sys; print(sys.argv[1]); "
        "print('synthetic_child_diagnostic', file=sys.stderr); sys.exit(1)"
    )
    command = ComposeCommand(
        (
            sys.executable,
            "-c",
            script,
            json.dumps(document),
        ),
        (),
        (),
    )
    with pytest.raises(DevError if altered else RefusalError) as caught:
        SubprocessExecutor().capture(command, tmp_path, refusals=(CHAIN_RUNNING,))
    assert "synthetic_child_diagnostic" not in str(caught.value)
    if isinstance(caught.value, RefusalError):
        assert caught.value.refusals == [CHAIN_RUNNING]


@pytest.mark.parametrize(("accepted", "exit_code"), [(False, 1), (True, 2)])
def test_run_hides_unaccepted_or_wrong_exit_chain_refusals(
    tmp_path: Path, accepted: bool, exit_code: int
) -> None:
    command = ComposeCommand(
        (
            sys.executable,
            "-c",
            "import sys; print(sys.argv[1]); "
            "print('synthetic_child_diagnostic', file=sys.stderr); "
            "sys.exit(int(sys.argv[2]))",
            json.dumps({"refusals": [asdict(CHAIN_PENDING)]}),
            str(exit_code),
        ),
        (),
        (),
    )
    with pytest.raises(DevError) as caught:
        SubprocessExecutor().capture(
            command, tmp_path, refusals=(CHAIN_PENDING,) if accepted else ()
        )
    assert str(caught.value) == f"The local command exited with {exit_code}"
    assert "synthetic_child_diagnostic" not in str(caught.value)


@pytest.mark.parametrize(
    ("variable", "value", "endpoint", "scheme"),
    [
        ("DOCKER_HOST", "ssh://synthetic_remote", "unix:///local.sock", "ssh"),
        ("DOCKER_HOST", "tcp://127.0.0.1:2375", "unix:///local.sock", "tcp"),
        ("DOCKER_HOST", "synthetic_remote:2375", "unix:///local.sock", "unresolved"),
        ("DOCKER_HOST", "synthetic-remote:2375", "unix:///local.sock", "unresolved"),
        ("DOCKER_HOST", "synthetic://remote", "unix:///local.sock", "unresolved"),
        ("DOCKER_HOST", "npipe://synthetic_remote", "unix:///local.sock", "npipe"),
        ("DOCKER_HOST", "fd://42", "unix:///local.sock", "fd"),
        ("DOCKER_HOST", "unix://synthetic_remote", "unix:///local.sock", "unix"),
        ("DOCKER_CONTEXT", "synthetic_context", "ssh://synthetic_remote", "ssh"),
        (None, None, "tcp://synthetic_remote:2376", "tcp"),
        (None, None, "", "unresolved"),
    ],
)
def test_run_refuses_remote_engines_without_echoing_environment_values(
    in_acme: Path,
    executor: FakeExecutor,
    monkeypatch: pytest.MonkeyPatch,
    variable: str | None,
    value: str | None,
    endpoint: str,
    scheme: str,
) -> None:
    if variable is not None and value is not None:
        monkeypatch.setenv(variable, value)
    executor.docker_endpoint = endpoint

    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])

    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.remote_target"
    assert refusal["field"] == (variable or "DOCKER_CONTEXT")
    assert refusal["value"] == scheme
    assert refusal["rule"] and refusal["suggestion"]
    if endpoint:
        assert endpoint not in result.stdout + result.stderr
    if value:
        assert value not in result.stdout + result.stderr
    assert not any("compose" in call.argv for call in executor.calls)


def test_run_local_context_and_host_queue_through_mbr_request(
    in_acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DOCKER_HOST", "unix:///synthetic_local.sock")
    monkeypatch.setenv("DOCKER_CONTEXT", "synthetic_local_context")

    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])

    assert result.exit_code == 0, result.exception
    document = json.loads(result.stdout)
    assert document["outcome"] == "queued"
    assert document["request_id"] == "12345678-1234-4234-8234-123456789abc"
    assert sum("request" in call.argv for call in executor.calls) == 1
    assert not any("psql" in call.argv for call in executor.calls)
    assert not any("node" in call.argv for call in executor.calls)
    for call in executor.calls:
        if "compose" in call.argv:
            assert call.env["DOCKER_HOST"] == executor.docker_endpoint
            assert call.env["DOCKER_CONTEXT"] == ""


def test_run_refuses_unverified_context_without_echoing_capture_errors(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.context_failure = True
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])
    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.remote_target"
    assert refusal["value"] == "unresolved"
    assert "synthetic_environment_value" not in result.stdout + result.stderr
    assert not any("compose" in call.argv for call in executor.calls)


@pytest.mark.parametrize(
    "request_id", ["", "synthetic_invalid_value", "not-a-uuid -c extra=value"]
)
def test_run_refuses_invalid_request_ids_before_polling(
    in_acme: Path, executor: FakeExecutor, request_id: str
) -> None:
    executor.request_output = request_id
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--wait", "--json"])
    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.request_id_invalid"
    assert refusal["field"] == "request_id"
    assert refusal["value"] == "invalid"
    assert refusal["suggestion"]
    if request_id:
        assert request_id not in result.stdout + result.stderr
    assert not any("psql" in call.argv for call in executor.calls)
    assert not any("node" in call.argv for call in executor.calls)


def test_run_hides_compose_capture_errors(
    in_acme: Path, executor: FakeExecutor
) -> None:
    executor.compose_failure = True
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])
    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.refused"
    assert "synthetic_environment_value" not in result.stdout + result.stderr
    assert refusal["suggestion"]


def test_remote_host_refuses_even_with_a_local_context(
    in_acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DOCKER_HOST", "ssh://synthetic_remote")
    monkeypatch.setenv("DOCKER_CONTEXT", "synthetic_local_context")
    result = CliRunner().invoke(app, ["dev", "run", "chain", "--json"])
    assert result.exit_code == 1, result.exception
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "dev.remote_target"
    assert refusal["field"] == "DOCKER_HOST"
    assert not any("compose" in call.argv for call in executor.calls)
