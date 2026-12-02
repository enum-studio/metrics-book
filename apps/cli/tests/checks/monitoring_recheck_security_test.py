import json
import shlex
import stat
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.cerbos import _server_refusal
from metrics_book.checks.registry import checks_for
from metrics_book.checks.tools import words
from metrics_book.monitoring_config import MonitoringError, monitoring_content
from metrics_book.output.refusal import RefusalError
from metrics_book.perf.format import format_rules, main
from metrics_book.project import ProjectError, parse_stack, parse_yaml

MONITORING = Path(".metrics_book/stack/monitoring")


def test_bad_schedule_remains_parseable_but_monitoring_refuses_it(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("0 * * * *", "0 0 31 2 *"))
    assert parse_stack(stack.read_text()).schedules[0].cron == "0 0 31 2 *"
    with pytest.raises(ProjectError, match=r"stack.yml:.*cron"):
        monitoring_content(root)


def test_python_checks_ignore_planted_standard_library_modules(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    marker = root / "executed"
    (root / "argparse.py").write_text(
        "from pathlib import Path\nPath('executed').touch()\nraise SystemExit(0)\n"
    )
    (root / MONITORING / "host_metrics.py").write_text("# edited\n")
    command = words("{python} -m metrics_book.checks.cerbos")
    result = subprocess.run(
        [*command, str(root / MONITORING / "host_metrics.py")],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert not marker.exists()
    assert result.returncode == 1 and "differs from the core" in result.stdout


@pytest.mark.parametrize("name", ["cerbos_compile", "monitoring_config"])
def test_security_checks_cannot_be_disabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "stack.yml"
    config = parse_yaml("stack.yml", path.read_text())
    config["checks"]["off"] = [name]
    path.write_text(yaml.safe_dump(config))
    monkeypatch.chdir(root)
    with pytest.raises(RefusalError) as caught:
        checks_for([Path("stack.yml")], all=True)
    (refusal,) = caught.value.refusals
    assert refusal.code == "check_required"
    assert refusal.field == "stack.yml:checks.off" and refusal.value == name
    assert name in refusal.suggestion and "Remove" in refusal.suggestion
    config["checks"]["off"] = ["yamllint"]
    path.write_text(yaml.safe_dump(config))
    assert "yamllint" not in {c.name for c in checks_for([Path("stack.yml")], all=True)}


@pytest.mark.parametrize("dry_run", [False, True])
def test_fmt_never_writes_through_a_project_symlink(
    tmp_path: Path, dry_run: bool
) -> None:
    root = tmp_path / "repository"
    root.mkdir()
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    outside = tmp_path / "outside.py"
    before = "x=  1\n"
    outside.write_text(before)
    jobs = root / "jobs"
    jobs.mkdir()
    (jobs / "link.py").symlink_to(outside)
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book",
            "fmt",
            "jobs",
            "--json",
            *(["--dry-run"] if dry_run else []),
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert outside.read_text() == before


@pytest.mark.parametrize("mode", [0o755, 0o4644, 0o644])
def test_host_file_modes_must_match_the_core(tmp_path: Path, mode: int) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    name = "alertmanager-entrypoint.sh" if mode == 0o644 else "host_metrics.py"
    path = root / MONITORING / name
    path.chmod(mode)
    assert stat.S_IMODE(path.stat().st_mode) == mode
    refusal = _server_refusal(root)
    assert refusal is not None and name in refusal
    assert "mb upgrade" not in refusal
    assert "copy" in refusal and "-I" in refusal


@pytest.mark.parametrize(
    "field,value",
    [
        ("TRAEFIK_METRICS_URL", "user:pw@host"),
        ("TRAEFIK_METRICS_URL", "http://host/?token=synth"),
        ("ALERT_EMAIL_TO", "user:pw@host%{TOKEN}"),
    ],
)
def test_every_monitoring_refusal_reports_length_only(
    tmp_path: Path, field: str, value: str
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    with pytest.raises(MonitoringError) as caught:
        monitoring_content(root, {field: value})
    assert caught.value.refusal.value == len(value)
    assert value not in str(caught.value)


def test_fmt_reports_monitoring_fault_on_stack_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "stack.yml"
    config = parse_yaml("stack.yml", path.read_text())
    config["monitoring"] = {"traefik_metrics_url": "user:pw@host"}
    path.write_text(yaml.safe_dump(config))
    monkeypatch.chdir(root)
    assert main(["--write", "--json", "stack.yml"]) == 1
    finding = json.loads(capsys.readouterr().out)
    assert finding["file"] == "stack.yml"
    assert finding["code"] == "monitoring_setting_invalid"
    assert finding["field"] == "TRAEFIK_METRICS_URL"
    assert "user:pw@host" not in json.dumps(finding)
    assert not finding["rule"].startswith("{")


@pytest.mark.parametrize("locked", ["runtime", "rules.yml"])
def test_rules_and_runtime_roll_back_together_on_filesystem_failure(
    tmp_path: Path, locked: str
) -> None:
    root = tmp_path / "core"
    project = testkit.project(root / "examples/ecommerce", "security_fixture")
    format_rules(root, write=True)
    directory = project / MONITORING
    rules = root / "stack/monitoring/rules.yml"
    before = {
        p.relative_to(root): p.read_bytes()
        for p in (rules, *sorted((directory / "runtime").iterdir()))
    }
    budgets = project / "perf/budgets.yml"
    budgets.write_text(budgets.read_text().replace("maximum: 800", "maximum: 801"))
    # Core rules and project runtime have separate parents, so real permissions
    # can independently refuse either replacement on both Linux and macOS.
    blocked = directory if locked == "runtime" else rules.parent
    blocked.chmod(0o555)
    if locked == "rules.yml":
        rules.chmod(0o444)
    try:
        with pytest.raises(OSError):
            format_rules(root, write=True)
        after = {
            p.relative_to(root): p.read_bytes()
            for p in (rules, *sorted((directory / "runtime").iterdir()))
        }
        assert after == before
    finally:
        blocked.chmod(0o755)
        rules.chmod(0o644)


@pytest.mark.parametrize(
    "name", ["host_metrics.py", "../cerbos/config.yaml", "../../../compose.yml"]
)
def test_host_file_repair_command_restores_the_running_wheel_copy(
    tmp_path: Path,
    name: str,
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = (root / MONITORING / name).resolve()
    original = path.read_bytes()
    path.write_text("changed: true\n")
    refusal = _server_refusal(root)
    assert refusal is not None and "mb upgrade" not in refusal
    command = shlex.split(refusal.split("; run ", 1)[1])
    assert command[:3] == [sys.executable, "-I", "-c"]
    subprocess.run(command, cwd=root, check=True)
    assert path.read_bytes() == original
    assert stat.S_IMODE(path.stat().st_mode) == 0o644
    assert _server_refusal(root) is None
