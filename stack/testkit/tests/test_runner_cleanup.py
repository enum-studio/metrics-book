import subprocess
from pathlib import Path
from unittest.mock import Mock, call

import pytest
from testkit import runner


@pytest.mark.parametrize("failure", ("start", "container"))
def test_partial_runner_start_removes_only_owned_resources(
    failure: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    containers = {"foreign-container-id": "foreign"}
    named_volumes = {"smoke_build", "smoke_marts"}
    volumes = named_volumes.copy()

    def docker(*arguments: str) -> str:
        match arguments:
            case ("image", "inspect", *_):
                return '["entrypoint"]'
            case ("run", "--detach", "--name=smoke", label, *options):
                mounts = [option for option in options if option.startswith("--mount=")]
                assert mounts == [
                    "--mount=type=volume,target=/data/marts",
                    "--mount=type=volume,target=/data/build",
                ]
                if failure == "start":
                    containers["stopped-fixture-id"] = label.removeprefix("--label=")
                    volumes.update(("anonymous-marts", "anonymous-build"))
                raise RuntimeError("container start failed")
            case ("container", "ls", "--all", "--quiet", "--no-trunc", label):
                return "\n".join(
                    name
                    for name, value in containers.items()
                    if value == label.removeprefix("--filter=label=")
                )
            case ("rm", "--force", "--volumes", "stopped-fixture-id"):
                del containers["stopped-fixture-id"]
                volumes.difference_update(("anonymous-marts", "anonymous-build"))
            case _:
                pytest.fail(f"unexpected Docker command {arguments!r}")
        return ""

    monkeypatch.setattr(runner, "docker", docker)
    with (
        pytest.raises(RuntimeError, match="container start failed"),
        runner.runner("jobs", tmp_path, name="smoke", network="test", environment={}),
    ):
        pytest.fail("the fixture should not yield after failed startup")
    assert containers == {"foreign-container-id": "foreign"}
    assert volumes == named_volumes


def test_console_timeout_removes_the_container_before_reaping_the_client(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    fixture = runner.Runner("smoke", tmp_path, tmp_path, (), {}, "fixture=owned")
    client = Mock(spec=subprocess.Popen)
    client.poll.return_value = None
    client.stdout = Mock()
    client.communicate.side_effect = subprocess.TimeoutExpired("docker exec", 60)
    console = runner.Console(fixture, client, tmp_path / "console")
    terminate = Mock()
    monkeypatch.setattr(console, "terminate", terminate)
    commands = Mock()
    commands.attach_mock(client, "client")
    commands.attach_mock(Mock(), "remove")
    monkeypatch.setattr(runner, "remove_containers", commands.remove)

    console.stop(timeout=60)

    terminate.assert_called_once_with()
    assert commands.mock_calls == [
        call.client.poll(),
        call.client.communicate(timeout=60),
        call.remove("fixture=owned"),
        call.client.poll(),
        call.client.kill(),
        call.client.wait(timeout=5),
        call.client.stdout.close(),
    ]
