import json
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
import yaml
from cli_support import Shipped, installed_wheel

from metrics_book.init import init_project, managed_files, write_file
from metrics_book.perf.format import format_rules

ROOT = Path(__file__).resolve().parents[4]
RUNTIME = {
    "scrape.yml",
    "alerts.yml",
    "alertmanager.yml",
    "gatus.yml",
    "alertmanager-entrypoint.sh",
    "host_metrics.py",
    "host_metrics.service",
    "host_metrics.timer",
    "filesystem/.gitkeep",
    "textfiles/.gitkeep",
}
HOST_PROOFS = {"prove_host_unit.py", "prove_host_usage.py"}


def test_disabled_previews_have_no_gatus_heartbeat(tmp_path: Path) -> None:
    from metrics_book.monitoring_config import monitoring_content

    project = init_project(tmp_path / "project", "monitoring_fixture")
    stack = project.root / "stack.yml"
    stack.write_text(stack.read_text() + "\nreports:\n  previews: false\n")
    content = monitoring_content(project.root, {}, verify_rules=False)
    gatus = yaml.safe_load(content["gatus.yml"])
    assert "report_previews" not in {
        endpoint["name"] for endpoint in gatus["external-endpoints"]
    }


def run(
    *argv: str, cwd: Path, environment: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        argv, cwd=cwd, env=environment, capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr
    return result


def test_installed_wheel_contains_each_runtime_monitor_bind(
    tmp_path: Path, shipped: Shipped
) -> None:
    wheel = shipped.path
    with zipfile.ZipFile(wheel) as archive:
        for prefix, expected in (
            (
                "metrics_book/assets/stack/monitoring/",
                RUNTIME | HOST_PROOFS | {"prepare_store.py"},
            ),
            ("metrics_book/dev/shipped/monitoring/", RUNTIME | HOST_PROOFS),
        ):
            assert {
                name.removeprefix(prefix)
                for name in archive.namelist()
                if name.startswith(prefix)
            } == expected
    environment = installed_wheel(wheel, tmp_path / "wheel")
    project = tmp_path / "project"
    probe = run(
        sys.executable,
        "-c",
        """
import json, sys
from pathlib import Path
from metrics_book.init import init_project
from metrics_book.dev.workspace import locate
root = Path(sys.argv[1])
init_project(root, 'monitoring_fixture')
print(json.dumps({'shipped': str(locate(root).stack_files)}))
""",
        str(project),
        cwd=tmp_path,
        environment=environment,
    )
    packaged = Path(json.loads(probe.stdout)["shipped"]) / "monitoring"
    for directory in (packaged, project / ".metrics_book/stack/monitoring"):
        paths = {
            p.relative_to(directory).as_posix()
            for p in directory.rglob("*")
            if p.is_file()
        }
        expected = RUNTIME | HOST_PROOFS
        if directory != packaged:
            expected |= {"prepare_store.py"}
        assert (
            paths - {p for p in paths if p.startswith("runtime/")} - {"rules.yml"}
            == expected
        )
        assert (
            directory / "alertmanager-entrypoint.sh"
        ).stat().st_mode & 0o111 == 0o111
    compose = yaml.safe_load((project / "compose.yml").read_text())
    monitors = {
        name: service
        for name, service in compose["services"].items()
        if service.get("profiles") == ["restarts_only"]
    }
    assert set(monitors) == {
        "victoriametrics",
        "vmalert",
        "alertmanager",
        "node_exporter",
        "postgres_exporter",
        "gatus",
    }
    for service in monitors.values():
        assert "@sha256:" in service["image"] and "build" not in service
        for mount in service.get("volumes", []):
            if mount["type"] == "bind":
                source = mount["source"].replace(
                    "${MB_TEXTFILES_PATH:-./.metrics_book/stack/monitoring/textfiles}",
                    "./.metrics_book/stack/monitoring/textfiles",
                )
                assert (project / source).exists(), mount["source"]
    assert (
        project / ".metrics_book/stack/monitoring/runtime/alertmanager-entrypoint.sh"
    ).stat().st_mode & 0o111 == 0o111


def test_asset_refresh_preserves_project_budget_801(tmp_path: Path) -> None:
    project = init_project(tmp_path / "project", "monitoring_fixture")
    budgets = project.root / "perf/budgets.yml"
    budgets.write_text(budgets.read_text().replace("maximum: 800", "maximum: 801"))
    for relative, text in managed_files(project.stack.name).items():
        write_file(project.root / relative, text)
    format_rules(project.root, write=True)
    from metrics_book.monitoring_config import render_monitoring

    destination = project.root / ".metrics_book/stack/monitoring/runtime"
    render_monitoring(project.root, destination, {})
    document = yaml.safe_load((destination / "rules.yml").read_text())
    limits = {
        rule["annotations"]["maximum"]
        for group in document["groups"]
        for rule in group["rules"]
        if rule["labels"]["name"] == "ecommerce_sales_query_p95"
    }
    assert limits == {"801"}
    assert "maximum: 801" in budgets.read_text()


def test_sync_check_detects_executable_drift(tmp_path: Path) -> None:
    import runpy

    sync = runpy.run_path(str(ROOT / "apps/cli/scripts/sync_assets.py"))
    script = tmp_path / "entrypoint.sh"
    script.write_text("#!/bin/sh\nexit 0\n")
    script.chmod(0o644)
    assert sync["differences"]({script: script.read_text()}, ()) == [script]
    sync["write"]({script: script.read_text()}, ())
    assert script.stat().st_mode & 0o111 == 0o111


def test_empty_budgets_keep_the_runtime_rules_bind(tmp_path: Path) -> None:
    from metrics_book.monitoring_config import render_monitoring

    project = init_project(tmp_path / "project", "monitoring_fixture")
    (project.root / "perf/budgets.yml").write_text("format: 1\nbudgets: []\n")
    format_rules(project.root, write=True)
    destination = project.root / ".metrics_book/stack/monitoring/runtime"
    render_monitoring(project.root, destination, {})
    assert (destination / "rules.yml").is_file()
    document = yaml.safe_load((destination / "rules.yml").read_text())
    assert all(group["rules"] == [] for group in document["groups"])


def test_sync_leaves_rendered_project_runtime_to_its_renderer(tmp_path: Path) -> None:
    import runpy

    sync = runpy.run_path(str(ROOT / "apps/cli/scripts/sync_assets.py"))
    runtime = tmp_path / "runtime"
    runtime.mkdir()
    rendered = runtime / "rules.yml"
    rendered.write_text("project thresholds\n")
    assert sync["differences"]({}, (tmp_path,), ignored=(runtime,)) == []
    sync["write"]({}, (tmp_path,), ignored=(runtime,))
    assert rendered.read_text() == "project thresholds\n"
    assert sync["differences"]({}, (tmp_path,)) == [rendered]


def test_check_refuses_rendered_drift_and_reports_working_suggestion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.checks.registry import checks_for, invocations
    from metrics_book.checks.runner import subprocess_runner
    from metrics_book.monitoring_config import main

    project = init_project(tmp_path / "project", "monitoring_fixture")
    monkeypatch.chdir(project.root)
    assert main([]) == 0
    rendered = project.root / ".metrics_book/stack/monitoring/runtime/scrape.yml"
    rendered.write_text("stale\n")
    paths = [rendered]
    [check] = [c for c in checks_for(paths, all=False) if c.name == "monitoring_config"]
    [invocation] = invocations(check, paths)
    assert subprocess_runner(invocation.argv, project.root).exit_code == 1
    arguments = ["--destination", str(rendered.parent), "--check", "--json"]
    assert main(arguments) == 1
    document = json.loads(capsys.readouterr().out)
    [refusal] = document["refusals"]
    assert refusal["code"] == "monitoring_config_stale"
    import shlex

    run(*shlex.split(refusal["suggestion"]), cwd=project.root)
    assert main(arguments) == 0


def test_a_project_job_cannot_share_the_unknown_endpoint(tmp_path: Path) -> None:
    from metrics_book.monitoring_config import monitoring_content
    from metrics_book.project import ProjectError

    project = init_project(tmp_path / "project", "monitoring_fixture")
    jobs = project.root / "jobs"
    jobs.mkdir(exist_ok=True)
    (jobs / "unknown.py").write_text("def run() -> None:\n    pass\n")
    with pytest.raises(ProjectError) as raised:
        monitoring_content(project.root, {}, verify_rules=False)
    assert raised.value.field == "jobs/unknown.py"
    assert raised.value.suggestion
