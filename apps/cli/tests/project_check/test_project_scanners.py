"""`mb check --all` in a project made by mb init, which has neither the core's
lockfiles nor its .semgrep/ folder."""

import subprocess
from pathlib import Path

import pytest
import testkit
import yaml
from cli_support import FakeRunner
from project_check_support import choose_review_owner, commands_run

from metrics_book.checks.builtin import CORE_SEMGREP_RULES
from metrics_book.checks.semgrep_rules import PIN
from metrics_book.checks.tools import CONFIG, resolve
from metrics_book.commands import check as check_command


@pytest.fixture
def project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_runner: FakeRunner
) -> Path:
    testkit.project(tmp_path / "acme", "acme")
    choose_review_owner(tmp_path / "acme")
    monkeypatch.chdir(tmp_path / "acme")
    monkeypatch.setattr(check_command, "runner", fake_runner)
    return tmp_path / "acme"


@pytest.mark.usefixtures("project")
def test_a_project_without_lockfiles_is_not_given_to_osv_scanner(
    fake_runner: FakeRunner,
) -> None:
    assert "osv_scanner" not in commands_run(fake_runner)


def test_osv_scanner_reads_only_the_lockfiles_a_project_has(
    project: Path, fake_runner: FakeRunner
) -> None:
    (project / "uv.lock").write_text("version = 1\n")

    assert commands_run(fake_runner)["osv_scanner"] == [
        "osv-scanner",
        "scan",
        "source",
        "--config",
        str(CONFIG / "osv_scanner.toml"),
        "--",
        "uv.lock",
    ]


@pytest.mark.usefixtures("project")
def test_a_project_is_scanned_with_the_core_semgrep_rules_mb_ships(
    fake_runner: FakeRunner,
) -> None:
    checks = commands_run(fake_runner)

    assert "semgrep" not in checks
    command = checks["semgrep_core_rules"]
    assert command[command.index("--config") + 1] == str(PIN)
    assert sorted(path.name for path in CORE_SEMGREP_RULES.glob("*.yml")) == [
        "monitoring_factories_startup.yml",
        "no_anfra_client_outside_engine.yml",
        "no_fetch_outside_guarded_fetcher.yml",
        "no_guarded_fetch_seams_outside_tests.yml",
        "no_sql_built_by_string_formatting.yml",
        "no_unscanned_enum.yml",
        "sync_sender_confined.yml",
    ]


def test_a_project_with_rules_of_its_own_still_reads_mbs_rules(
    project: Path, fake_runner: FakeRunner
) -> None:
    (project / ".semgrep").mkdir()
    (project / ".semgrep" / "rules.yml").write_text("rules: []\n")

    checks = commands_run(fake_runner)

    assert "semgrep_core_rules" not in checks
    command = checks["semgrep"]
    assert command[command.index("--config") + 1] == str(PIN)


def in_docker(command: list[str], root: Path) -> list[str]:
    """The command as it runs in its pinned image."""
    return resolve(
        command,
        root,
        which=lambda name: "/usr/bin/docker" if name == "docker" else None,
        common_dir=lambda root: root / ".git",
    )


def assert_shipped_rules_are_read_only(command: list[str]) -> None:
    assert command[command.index("--config") + 1] == "/mb/semgrep.yml"
    mount = next(arg for arg in command if arg.endswith(":/mb/semgrep.yml:ro"))
    assert command[command.index(mount) - 1] == "--volume"
    rules = yaml.safe_load(Path(mount.split(":", 1)[0]).read_text())["rules"]
    for source in CORE_SEMGREP_RULES.glob("*.yml"):
        for rule in yaml.safe_load(source.read_text())["rules"]:
            assert {**rule, "id": "mb.semgrep." + rule["id"]} in rules


def test_in_docker_a_project_reads_the_core_rules_from_a_read_only_mount(
    project: Path, fake_runner: FakeRunner, local_semgrep_cache: None
) -> None:
    command = in_docker(commands_run(fake_runner)["semgrep_core_rules"], project)

    assert_shipped_rules_are_read_only(command)
    assert str(CORE_SEMGREP_RULES) not in command


def test_in_docker_the_core_reads_the_shipped_rules_read_only(
    repo_root: Path,
    fake_runner: FakeRunner,
    monkeypatch: pytest.MonkeyPatch,
    local_semgrep_cache: None,
) -> None:
    monkeypatch.chdir(repo_root)
    monkeypatch.setattr(check_command, "runner", fake_runner)

    command = in_docker(commands_run(fake_runner)["semgrep"], repo_root)

    assert command.count("--volume") == 2
    assert_shipped_rules_are_read_only(command)
    assert command[command.index("--volume") + 1] == f"{repo_root}:/src:ro"


def test_a_project_is_committed_whatever_this_machines_git_config_says(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / ".gitconfig").write_text(
        "[user]\n\tname = Someone\n\temail = someone@example.com\n"
        "[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n"
    )
    monkeypatch.setenv("HOME", str(home))

    testkit.project(tmp_path / "acme", "acme")

    log = subprocess.run(
        ["git", "log", "--format=%an"],
        cwd=tmp_path / "acme",
        capture_output=True,
        text=True,
        check=True,
    )
    assert log.stdout.strip() == "Test"
