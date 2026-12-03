"""The CPU limits mb check counts are the ones the containers are started with."""

from pathlib import Path

import pytest
from testkit import anfra, runner


class StopError(Exception):
    pass


def test_the_anfra_tool_container_runs_at_the_counted_cpus(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    commands: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        commands.append(arguments)
        raise StopError

    monkeypatch.setattr(anfra, "docker", docker)
    with pytest.raises(StopError), anfra.tool("image", [tmp_path], "probe"):
        pass
    assert commands[0][0] == "create"
    assert f"--cpus={anfra.TOOL_CPUS}" in commands[0]


def test_the_runner_container_runs_at_the_counted_cpus(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    started: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        if arguments[0] == "image":
            return '["entrypoint"]'
        if arguments[0] == "run":
            started.append(arguments)
            raise StopError
        return ""

    monkeypatch.setattr(runner, "docker", docker)
    with (
        pytest.raises(StopError),
        runner.runner("jobs", tmp_path, name="probe", network="test", environment={}),
    ):
        pass
    assert f"--cpus={runner.CPUS}" in started[0]
