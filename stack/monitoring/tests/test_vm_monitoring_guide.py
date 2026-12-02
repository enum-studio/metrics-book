import re
import shlex
import subprocess
from pathlib import Path

import pytest
import yaml
from typer.core import TyperGroup
from typer.main import get_command
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.secrets.provision import host_name

ROOT = Path(__file__).resolve().parents[3]
GUIDE = ROOT / "apps/docs/src/content/docs/deploy/vm.md"


def test_vm_guide_renders_before_preparing_monitor_stores() -> None:
    commands = "\n".join(re.findall(r"```bash\n(.*?)```", GUIDE.read_text(), re.S))
    assert commands.index("/opt/metrics-book/bin/mb fmt\n") < commands.index(
        "prep --profile restarts_only create"
    )
    assert "uv tool install --python 3.13 " in commands
    result = subprocess.run(
        ["bash", "-n"], input=commands, text=True, capture_output=True, check=False
    )
    assert result.returncode == 0, result.stderr


def test_vm_guide_supplies_interpolation_before_first_compose_command() -> None:
    guide = GUIDE.read_text()
    sequence = [
        "dc() {",
        "prep() {",
        "prep config --quiet",
        "prep up -d postgres cerbos",
        "prep ps --all",
        "prep create api",
        "prep up -d --wait --wait-timeout 180 api jobs anfra restore restore_sandbox",
        "prep --profile restarts_only up -d --no-deps node_exporter",
    ]
    positions = [guide.index(command) for command in sequence]
    assert positions == sorted(positions)
    assert "dc config --quiet" not in guide
    assert "prep up -d --no-deps --wait --wait-timeout 180 api jobs" in guide


@pytest.mark.parametrize("provider", ["env_sops", "infisical"])
def test_vm_guide_starts_every_non_profile_service(provider: str) -> None:
    services = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]
    started: set[str] = set()
    guide = GUIDE.read_text()
    setup = guide.split("## 3.", 1)[1].split("## 4.", 1)[0]
    database = guide.split("## 5.", 1)[1].split("## 6.", 1)[0]
    startup = guide.split("## 6.", 1)[1].split("## 7.", 1)[0]
    snippets = re.findall(r"```bash\n(.*?)```", database, re.S)
    if provider == "infisical":
        assert (
            "Start each internal service with `mb secrets start --container "
            "serve_init --json` and then `mb secrets start --container anfra "
            "--json`, after Postgres is healthy in step 5."
        ) in setup
        assert (
            "For Infisical, after the two reviewed internal starts, use `prep "
            "up -d --no-deps --wait --wait-timeout 180 api jobs restore_sandbox` "
            "in place of the first command below, then run `mb secrets start "
            "--container restore --json` with restore's own host identity."
        ) in startup
        # Step 3 defers its internal starts until step 5 has a healthy database.
        sequence = [
            "prep up -d postgres cerbos",
            "Expect Postgres and Cerbos to become healthy.",
            "mb secrets start --container serve_init --json",
            "mb secrets start --container anfra --json",
            "prep up -d --no-deps --wait --wait-timeout 180 api jobs restore_sandbox",
            "mb secrets start --container restore --json",
        ]
        positions = [(database + setup + startup).index(step) for step in sequence]
        assert positions == sorted(positions)
        snippets += re.findall(r"(?<!`)`([^`\n]+)`(?!`)", setup + startup)
    else:
        snippets += re.findall(r"```bash\n(.*?)```", startup, re.S)
    for line in "\n".join(snippets).splitlines():
        tokens = shlex.split(line)
        if tokens[:3] == ["mb", "secrets", "start"] and "--container" in tokens:
            service = tokens[tokens.index("--container") + 1]
            assert service in services, service
            started.add(service)
            continue
        if not tokens or tokens[0] not in {"prep", "dc"} or "up" not in tokens:
            continue
        arguments = iter(tokens[tokens.index("up") + 1 :])
        selected = set()
        for argument in arguments:
            if argument == "--wait-timeout":
                next(arguments)
            elif not argument.startswith("-"):
                assert argument in services, argument
                selected.add(argument)
        if not selected:
            selected = {
                name for name, spec in services.items() if not spec.get("profiles")
            }
        pending = list(selected)
        while pending:
            service = pending.pop()
            started.add(service)
            if "--no-deps" not in tokens:
                for dependency in services[service].get("depends_on", {}):
                    if dependency not in selected:
                        selected.add(dependency)
                        pending.append(dependency)
    required = {name for name, spec in services.items() if not spec.get("profiles")}
    assert required <= started, f"Services never started: {sorted(required - started)}"


def test_monitoring_setup_placeholder_matches_startup_guard() -> None:
    script = (ROOT / "stack/secrets/with_secrets.sh").read_text()
    constant = re.search(
        r"^readonly MONITORING_CONFIGURATION_PLACEHOLDER=([^\n]+)$", script, re.M
    )
    assert constant is not None
    guide = GUIDE.read_text()
    prep = re.search(r"prep\(\) { (.*?); }", guide)
    assert prep is not None
    assignments = dict(token.split("=", 1) for token in shlex.split(prep[1])[:2])
    assert set(assignments.values()) == {constant[1]}
    services = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]
    for service in ("api", "jobs"):
        assert "VICTORIAMETRICS_PASSWORD" in services[service]["environment"]


def test_vm_guide_does_not_inherit_interpolation_credentials() -> None:
    guide = GUIDE.read_text()
    models = [
        yaml.safe_load(block) for block in re.findall(r"```yaml\n(.*?)```", guide, re.S)
    ]
    assert len(models) == 1
    for service in ("api", "jobs"):
        mapping = models[0]["services"][service]["environment"][
            "VICTORIAMETRICS_PASSWORD"
        ]
        assert mapping == "${" + host_name(service, "VICTORIAMETRICS_PASSWORD") + ":-}"
    dc = re.search(r"dc\(\) { (.*?); }", guide)
    assert dc is not None
    assert shlex.split(dc[1])[-2:] == [
        "/etc/metrics-book/acme.local.override.yml",
        "$@",
    ]


def guide_mb_commands() -> list[list[str]]:
    guide = GUIDE.read_text()
    snippets = re.findall(r"```bash\n(.*?)```", guide, re.S)
    snippets += re.findall(r"(?<!`)`([^`\n]+)`(?!`)", guide)
    commands = set()
    for snippet in snippets:
        for line in snippet.splitlines():
            tokens = shlex.split(line)
            for index, token in enumerate(tokens):
                if Path(token).name == "mb":
                    commands.add(tuple(tokens[index + 1 :]))
    assert commands
    return [list(command) for command in sorted(commands)]


@pytest.mark.parametrize("arguments", guide_mb_commands())
def test_vm_guide_uses_supported_mb_commands_and_flags(arguments: list[str]) -> None:
    command = get_command(app)
    path: list[str] = []
    for argument in arguments:
        if argument.startswith("-") or not isinstance(command, TyperGroup):
            break
        child = command.commands.get(argument)
        assert child is not None, f"Unknown subcommand: {[*path, argument]}"
        command = child
        path.append(argument)
    result = CliRunner().invoke(app, [*path, "--help"], terminal_width=160, color=False)
    assert result.exit_code == 0, result.output
    documented = {
        token.split("=", 1)[0] for token in arguments if token.startswith("--")
    }
    supported = set(re.findall(r"--[a-z][a-z0-9-]*", result.output))
    assert documented <= supported, (
        f"Unsupported flags for {path}: {documented - supported}"
    )
