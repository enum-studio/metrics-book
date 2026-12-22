"""mb sizing check against real containers: small ones started with the sized
limits under a compose project of their own, read through docker inspect."""

import json
from collections.abc import Callable, Iterator
from pathlib import Path
from uuid import uuid4

import pytest
from typer.testing import CliRunner

from metrics_book import sizing
from metrics_book.cli import app
from metrics_book.output import codes

HOST = ("--host-memory", "8g", "--host-cpus", "2")
PINS = Path(__file__).parents[4] / "stack/monitoring/pins.json"


@pytest.fixture
def project(docker: Callable[..., str]) -> Iterator[str]:
    name = f"mbsizingcheck{uuid4().hex[:10]}"
    yield name
    leftover = docker(
        "ps", "-aq", "--filter", f"label=com.docker.compose.project={name}"
    ).split()
    if leftover:
        docker("rm", "-f", *leftover)


def recreate(docker: Callable[..., str], project: str, sized: Path) -> None:
    """Start the project's sized services again with the sized file's limits,
    as compose would: each a sleeping container with only its limits set."""
    leftover = docker(
        "ps", "-aq", "--filter", f"label=com.docker.compose.project={project}"
    ).split()
    if leftover:
        docker("rm", "-f", *leftover)
    image = json.loads(PINS.read_text())["images"]["node_exporter"]
    values = sizing.sized_values(sized.read_text())
    services: dict[str, dict[str, str]] = {}
    arguments: dict[str, list[str]] = {}
    replicas: dict[str, int] = {}
    for name, feeds in sizing.shipped_limits().items():
        for limit in feeds:
            value = values.get(name, limit.floor)
            if limit.kind == "replicas":
                replicas[limit.service] = int(value)
            elif limit.kind == "argument":
                arguments.setdefault(limit.service, []).extend(
                    ["-c", f"{limit.argument}={value}"]
                )
            else:
                services.setdefault(limit.service, {})[limit.kind] = value
    for service, limits in services.items():
        for index in range(replicas.get(service, 1)):
            docker(
                "run",
                "--detach",
                "--name",
                f"{project}-{service}-{index}",
                "--label",
                f"com.docker.compose.project={project}",
                "--label",
                f"com.docker.compose.service={service}",
                "--network",
                "none",
                "--read-only",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "--init",
                "--pids-limit",
                "16",
                *(["--memory", limits["memory"]] if "memory" in limits else []),
                *(["--cpus", limits["cpus"]] if "cpus" in limits else []),
                *(["--shm-size", limits["shm_size"]] if "shm_size" in limits else []),
                "--entrypoint",
                "/bin/sh",
                f"{image['candidate']}@{image['index']}",
                "-c",
                "sleep 600",
                # Never run: the settings stand where docker inspect shows them.
                *(["sh", *arguments[service]] if service in arguments else []),
            )


def check(project: str, *arguments: str) -> tuple[int, dict]:
    result = CliRunner().invoke(
        app,
        ["sizing", "check", *arguments, *HOST, "--project-name", project, "--json"],
    )
    return result.exit_code, json.loads(result.stdout)


def test_check_follows_apply_and_recreate(
    docker: Callable[..., str],
    project: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The check suggests a change only in a project's checkout.
    example = Path(__file__).parents[4] / "examples/ecommerce/stack.yml"
    (tmp_path / "stack.yml").write_text(example.read_text())
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.chdir(tmp_path)
    sized, stack = tmp_path / "acme.sizing.env", tmp_path / "acme.env"
    stack.write_text("MB_STACK_CPU_MODE=share\n")
    flags = ("--to", str(sized), "--env-file", str(stack))
    runner = CliRunner()
    applied = runner.invoke(app, ["sizing", "apply", *flags, *HOST, "--json"])
    assert applied.exit_code == 0, applied.stdout
    recreate(docker, project, sized)

    code, document = check(project, *flags)
    assert code == 0, document["refusals"]
    assert all(each["running"] for each in document["values"] if each["wanted"])

    # A setting changed without apply: the file is behind.
    stack.write_text("MB_STACK_CPU_MODE=share\nMB_CERBOS_CPUS=1\n")
    code, document = check(project, *flags)
    assert code == 1
    refusals = {each["field"]: each for each in document["refusals"]}
    assert "MB_HOST_CERBOS_CPUS" in refusals
    assert {each["code"] for each in refusals.values()} == {codes.SIZING_DRIFT}
    assert all(
        each["suggestion"].startswith("mb sizing apply") for each in refusals.values()
    )

    # Applied, but the containers still run with the old limits.
    applied = runner.invoke(app, ["sizing", "apply", *flags, *HOST, "--json"])
    assert applied.exit_code == 0, applied.stdout
    code, document = check(project, *flags)
    assert code == 1
    refusals = {each["field"]: each for each in document["refusals"]}
    assert refusals["MB_HOST_CERBOS_CPUS"]["value"] == "0.5"
    assert "--force-recreate" in refusals["MB_HOST_CERBOS_CPUS"]["suggestion"]
    assert " cerbos" in refusals["MB_HOST_CERBOS_CPUS"]["suggestion"]
    assert not any(e["file_behind"] for e in document["values"])

    recreate(docker, project, sized)
    code, document = check(project, *flags)
    assert code == 0, document["refusals"]
    settings = {e["name"]: e for e in document["values"] if "POSTGRES_" in e["name"]}
    assert settings["MB_HOST_POSTGRES_SHM_SIZE"]["running"] == ["256m"]
    assert settings["MB_HOST_POSTGRES_WORK_MEM"]["running"] == ["4MB"]
