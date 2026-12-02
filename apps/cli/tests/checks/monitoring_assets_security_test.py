import json
import os
import pkgutil
import runpy
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks import cerbos
from metrics_book.checks.cerbos import _server_refusal
from metrics_book.checks.changes import all_files, changed_files, staged_files
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.monitoring_assets import HOST_FILES
from metrics_book.monitoring_config import (
    differing_files,
    main,
    monitoring_content,
    render_monitoring,
)
from metrics_book.perf.format import format_rules
from metrics_book.project import ProjectError, parse_stack, parse_yaml

ROOT = Path(__file__).resolve().parents[4]
MONITORING = Path(".metrics_book/stack/monitoring")


def test_tracked_collector_output_is_refused_but_live_output_is_accepted(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    path = MONITORING / "textfiles/metrics_book_host_status.prom"
    (root / path).write_text("forged_metric 1\n")
    assert _server_refusal(root) is None
    subprocess.run(["git", "add", "--force", str(path)], cwd=root, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "-m", "Plant metric"], cwd=root, check=True
    )
    refusal = _server_refusal(root)
    assert refusal is not None and str(path) in refusal and "tracked" in refusal


@pytest.mark.parametrize(
    "name",
    [
        "host_metrics.py",
        "host_metrics.service",
        "host_metrics.timer",
        "prepare_store.py",
        "alertmanager-entrypoint.sh",
    ],
)
@pytest.mark.parametrize("symlink", [False, True])
def test_host_monitoring_files_are_exact_regular_core_copies(
    tmp_path: Path, name: str, symlink: bool
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / MONITORING / name
    if symlink:
        outside = tmp_path / name
        outside.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(outside)
    else:
        path.write_text(path.read_text() + "\n# changed\n")
    refusal = _server_refusal(root)
    assert refusal is not None and name in refusal


def test_host_monitoring_files_are_exact_under_a_group_writable_umask(
    tmp_path: Path,
) -> None:
    # Ubuntu's default umask; mb init must not leave host files group-writable.
    previous = os.umask(0o002)
    try:
        root = testkit.project(tmp_path / "project", "security_fixture")
    finally:
        os.umask(previous)
    modes = {
        name: stat.S_IMODE((root / MONITORING / name).stat().st_mode)
        for name in (
            "host_metrics.py",
            "prepare_store.py",
            "alertmanager-entrypoint.sh",
        )
    }
    assert modes == {
        "host_metrics.py": 0o644,
        "prepare_store.py": 0o644,
        "alertmanager-entrypoint.sh": 0o755,
    }
    assert _server_refusal(root) is None


def test_a_clone_under_a_group_writable_umask_passes_but_world_write_does_not(
    tmp_path: Path,
) -> None:
    # Git records content and the executable bit, so a clone made under umask
    # 002 has 0664 and 0775 files; that is no drift. Wider modes still are.
    root = testkit.project(tmp_path / "project", "security_fixture")
    format_rules(root, write=True)
    runtime = root / MONITORING / "runtime"
    content = monitoring_content(root, {})
    tracked = [
        *(root / MONITORING / name for name in HOST_FILES),
        *(runtime / name for name in content),
    ]
    for path in tracked:
        path.chmod(stat.S_IMODE(path.stat().st_mode) | stat.S_IWGRP)
    assert _server_refusal(root) is None
    assert differing_files(root, runtime, content) == []
    for mode, name in ((0o666, "host_metrics.py"), (0o600, "prepare_store.py")):
        (root / MONITORING / name).chmod(mode)
        refusal = _server_refusal(root)
        assert refusal is not None and name in refusal
        (root / MONITORING / name).chmod(0o644)
    for mode in (0o666, 0o640):
        (runtime / "alerts.yml").chmod(mode)
        assert differing_files(root, runtime, content) == ["alerts.yml"]


@pytest.mark.parametrize(
    ("name", "drifted"),
    [("host_metrics.py", 0o646), ("alertmanager-entrypoint.sh", 0o757)],
)
def test_host_file_refusal_names_a_command_that_restores_the_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, drifted: int
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    # When mb's own copy of the asset has drifted too, a command that copied
    # the asset's mode would not repair the project.
    assets = tmp_path / "assets"
    shutil.copytree(cerbos.ASSETS, assets)
    (assets / "stack/monitoring" / name).chmod(drifted)
    monkeypatch.setattr(cerbos, "ASSETS", assets)
    (root / MONITORING / name).chmod(drifted)
    refusal = _server_refusal(root)
    assert refusal is not None and name in refusal
    command = refusal.split("; run ", 1)[1]
    # Quoted the standard way, so a shell reads it as these same arguments.
    assert shlex.join(shlex.split(command)) == command
    subprocess.run(shlex.split(command), check=True)
    assert _server_refusal(root) is None


@pytest.mark.parametrize("directory", ["filesystem", "textfiles"])
@pytest.mark.parametrize("attack", ["symlink", "inventory"])
def test_node_bind_directories_refuse_links_and_inventory(
    tmp_path: Path, directory: str, attack: str
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / MONITORING / directory
    if attack == "symlink":
        outside = tmp_path / directory
        outside.mkdir()
        (path / ".gitkeep").unlink()
        path.rmdir()
        path.symlink_to(outside, target_is_directory=True)
    else:
        (path / "planted.prom").write_text("forged_metric 1\n")
    assert _server_refusal(root) is not None
    assert "cerbos_compile" in {
        check.name for check in checks_for([path / "planted.prom"], all=False)
    }


@pytest.mark.parametrize("attack", ["outside", "parent_link", "equal_file_link"])
def test_render_and_check_refuse_symlinks_and_external_destinations(
    tmp_path: Path, attack: str
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    destination = root / MONITORING / "runtime"
    sentinel = tmp_path / "outside/sentinel"
    sentinel.parent.mkdir()
    sentinel.write_text("keep\n")
    if attack == "outside":
        destination = sentinel.parent
    elif attack == "parent_link":
        monitoring = root / MONITORING
        shutil.copytree(monitoring, sentinel.parent, dirs_exist_ok=True)
        shutil.rmtree(monitoring)
        monitoring.symlink_to(sentinel.parent, target_is_directory=True)
    else:
        path = destination / "scrape.yml"
        copy = tmp_path / "scrape.yml"
        copy.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(copy)
    with pytest.raises(ProjectError):
        render_monitoring(root, destination, {})
    assert (
        main(
            [
                "--project-root",
                str(root),
                "--destination",
                str(destination),
                "--check",
                "--json",
            ]
        )
        == 1
    )
    assert sentinel.read_text() == "keep\n"


@pytest.mark.parametrize(
    "scenario", ["decoy_core", "nested", "missing_runtime", "deleted_file"]
)
@pytest.mark.parametrize("mode", ["changed", "staged", "all"])
def test_monitoring_checks_select_deleted_nested_and_decoy_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, scenario: str, mode: str
) -> None:
    repository = tmp_path / "repository"
    subprocess.run(
        ["git", "init", "--quiet", "--initial-branch=main", str(repository)], check=True
    )
    root = testkit.project(repository / "application", "security_fixture")
    if scenario != "nested":
        shutil.copytree(root, repository, dirs_exist_ok=True)
        shutil.rmtree(root)
        root = repository
    subprocess.run(["git", "add", "."], cwd=repository, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "-m", "Start fixture"], cwd=repository, check=True
    )
    path = root / MONITORING / "runtime/scrape.yml"
    if scenario == "decoy_core":
        decoy = root / "stack/compose.yml"
        decoy.parent.mkdir()
        decoy.write_text("")
        path.write_text("stale\n")
    elif scenario == "nested":
        path.write_text("stale\n")
    elif scenario == "missing_runtime":
        shutil.rmtree(path.parent)
    else:
        path.unlink()
    subprocess.run(["git", "add", "--all"], cwd=repository, check=True)
    monkeypatch.chdir(repository)
    paths = {"changed": changed_files, "staged": staged_files, "all": all_files}[mode](
        repository
    )
    selected = [
        check
        for check in checks_for(paths, all=mode == "all")
        if check.name == "monitoring_config"
    ]
    assert len(selected) == 1
    (invocation,) = invocations(selected[0], paths)
    result = subprocess.run(
        invocation.argv, cwd=repository, capture_output=True, text=True, check=False
    )
    assert result.returncode == 1, result.stdout + result.stderr
    assert "monitoring_config_stale" in result.stdout


def test_rendering_uses_project_settings_and_returns_one_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "stack.yml"
    document = parse_yaml("stack.yml", path.read_text())
    document["monitoring"] = {
        "alert_receiver": "email",
        "alert_email_to": "alerts@example.invalid",
        "alert_email_from": "mb@example.invalid",
        "alert_email_smarthost": "mail.example.invalid:25",
        "alert_email_username": "monitor",
    }
    path.write_text(yaml.safe_dump(document))
    monkeypatch.setenv("ALERT_RECEIVER", "telegram")
    destination = root / MONITORING / "runtime"
    assert (
        main(["--project-root", str(root), "--destination", str(destination), "--json"])
        == 0
    )
    json.loads(capsys.readouterr().out)
    receiver = yaml.safe_load((destination / "alertmanager.yml").read_text())
    assert (
        receiver["receivers"][0]["email_configs"][0]["to"] == "alerts@example.invalid"
    )
    monkeypatch.delenv("ALERT_RECEIVER")
    assert (
        main(
            [
                "--project-root",
                str(root),
                "--destination",
                str(destination),
                "--check",
                "--json",
            ]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out)["ok"]
    (destination / "scrape.yml").write_text("stale\n")
    assert (
        main(
            [
                "--project-root",
                str(root),
                "--destination",
                str(destination),
                "--check",
                "--json",
            ]
        )
        == 1
    )
    result = json.loads(capsys.readouterr().out)
    assert (
        not result["ok"] and result["refusals"][0]["code"] == "monitoring_config_stale"
    )


def test_smarthost_credentials_are_never_echoed(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    value = "user:synthpw@host:25"
    with pytest.raises(ProjectError) as caught:
        render_monitoring(
            root,
            root / MONITORING / "runtime",
            {
                "ALERT_RECEIVER": "email",
                "ALERT_EMAIL_TO": "a@example.invalid",
                "ALERT_EMAIL_FROM": "b@example.invalid",
                "ALERT_EMAIL_USERNAME": "monitor",
                "ALERT_EMAIL_SMARTHOST": value,
            },
        )
    assert value not in str(caught.value) and str(len(value)) in str(caught.value)


def test_impossible_cron_refuses_monitoring_without_stopping_project_parsing(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "stack.yml"
    path.write_text(path.read_text().replace("0 * * * *", "0 0 31 2 *"))
    assert parse_stack(path.read_text()).schedules[0].cron == "0 0 31 2 *"
    with pytest.raises(ProjectError, match=r"schedules.cron"):
        render_monitoring(root, root / MONITORING / "runtime")


def test_fmt_updates_tracked_runtime_and_labels_copied_budget(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / "perf/budgets.yml"
    path.write_text(path.read_text().replace("maximum: 800", "maximum: 801"))
    format_rules(root, write=True)
    rules = yaml.safe_load((root / MONITORING / "runtime/rules.yml").read_text())
    copied = [
        rule
        for group in rules["groups"]
        for rule in group["rules"]
        if rule["labels"]["name"] == "ecommerce_sales_query_p95"
    ]
    assert {rule["annotations"]["maximum"] for rule in copied} == {"801"}
    assert all(rule["labels"]["template"] == "ecommerce" for rule in copied)


def test_cli_and_runner_job_names_are_equal() -> None:
    import metrics_book_runner.jobs as jobs
    from metrics_book.project.jobs import JOB_NAMES

    assert {module.name for module in pkgutil.iter_modules(jobs.__path__)} == JOB_NAMES


@pytest.mark.parametrize("attack", ["stray", "file_link", "directory_link"])
def test_wheel_build_refuses_unlisted_or_symlinked_monitoring_assets(
    tmp_path: Path, attack: str
) -> None:
    package = tmp_path / "apps/cli"
    ignore = shutil.ignore_patterns(
        "__pycache__",
        ".venv",
        "node_modules",
        ".claude",
        ".agents",
        "dbt_packages",
        "target",
        "logs",
    )
    shutil.copytree(ROOT / "apps/cli", package, ignore=ignore)
    shutil.copytree(ROOT / "templates", tmp_path / "templates", ignore=ignore)
    directory = package / "src/metrics_book/assets/stack/monitoring"
    if attack == "stray":
        (directory / "stray.txt").write_text("not a runtime asset\n")
    elif attack == "file_link":
        target = tmp_path / "public-fixture"
        target.write_text("public fixture\n")
        (directory / "linked.txt").symlink_to(target)
    else:
        target = tmp_path / "outside"
        target.mkdir()
        (target / "public-fixture").write_text("public fixture\n")
        (directory / "linked").symlink_to(target, target_is_directory=True)
    built = subprocess.run(
        ["uv", "build", "--wheel", "--out-dir", str(tmp_path / "dist"), str(package)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert built.returncode != 0
    assert not list((tmp_path / "dist").glob("*.whl"))


def test_asset_sync_check_rejects_directory_symlinks(tmp_path: Path) -> None:
    script = runpy.run_path(str(ROOT / "apps/cli/scripts/sync_assets.py"))
    folder = tmp_path / "assets"
    folder.mkdir()
    target = tmp_path / "outside"
    target.mkdir()
    linked = folder / "linked"
    linked.symlink_to(target, target_is_directory=True)
    assert script["differences"]({}, (folder,)) == [linked]


def test_deleted_render_is_checked_without_linting_a_missing_file(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "security_fixture")
    path = root / MONITORING / "runtime/scrape.yml"
    path.unlink()
    selected = checks_for([path], all=False)
    lint = next(check for check in selected if check.name == "yamllint")
    monitor = next(check for check in selected if check.name == "monitoring_config")
    assert invocations(lint, [path]) == []
    assert len(invocations(monitor, [path])) == 1


def test_nested_project_cannot_choose_host_renderer_code(tmp_path: Path) -> None:
    repository = tmp_path / "repository"
    root = testkit.project(repository / "application", "security_fixture")
    source = repository / "stack/monitoring/config.py"
    source.parent.mkdir(parents=True)
    source.write_text(
        "from pathlib import Path\n"
        "Path('executed').write_text('project code ran')\n"
        "print('{\"refusals\": []}')\n"
    )
    path = root / MONITORING / "runtime/scrape.yml"
    path.write_text("stale\n")
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book.checks.monitoring",
            str(path),
        ],
        cwd=repository,
        capture_output=True,
        text=True,
        check=False,
    )
    assert not (repository / "executed").exists()
    assert result.returncode == 1 and "monitoring_config_stale" in result.stdout


def test_project_cannot_enable_a_repository_asset_producer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.monitoring import is_core_monitoring_asset

    monkeypatch.chdir(ROOT)
    path = Path("stack/monitoring/alerts.yml")
    assert is_core_monitoring_asset(path)
    repository = tmp_path / "repository"
    script = repository / "apps/cli/scripts/sync_assets.py"
    script.parent.mkdir(parents=True)
    script.write_text("raise RuntimeError('project code must not run')\n")
    monkeypatch.chdir(repository)
    assert not is_core_monitoring_asset(path)
