import errno
import json
import os
import shlex
import shutil
import signal
import stat
import subprocess
import sys
from dataclasses import replace
from functools import partial
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from click.testing import Result as CliResult
from typer.main import get_group
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book import project as project_module
from metrics_book import upgrade
from metrics_book.cli import app
from metrics_book.commands import upgrade as command
from metrics_book.init.agents import BEGIN, END, all_guidance, managed_block
from metrics_book.init.managed_lock import LOCK_PATH
from metrics_book.output.dry_run import files_under
from metrics_book.output.refusal import RefusalError
from metrics_book.perf.format import format_rules
from metrics_book.project import ProjectError, parse_stack
from metrics_book.upgrade import apply_upgrade, plan_upgrade
from metrics_book.upgrade.migrations import Migration

REAL_CHECK = command.real_check


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = testkit.project(tmp_path / "project", "upgrade_test")
    monkeypatch.chdir(path)
    monkeypatch.setattr(command, "real_check", lambda _: (0, "{}"))
    return path


def invoke(*options: str) -> CliResult:
    return CliRunner().invoke(app, ["upgrade", CORE, "--json", *options])


def refusal(result: CliResult, code: str) -> dict[str, Any]:
    document = json.loads(result.stdout)
    assert result.exit_code in (1, 2), result.output
    assert document["refusals"][0]["code"] == code
    for key in ("field", "value", "rule", "suggestion"):
        assert document["refusals"][0][key] is not None
    assert "Traceback" not in result.output
    return document


@pytest.mark.parametrize("dry_run", [False, True])
def test_readonly_folder_refuses_without_partial_writes(
    root: Path, dry_run: bool
) -> None:
    for name in (
        "compose.yml",
        ".metrics_book/standards/naming.md",
        ".metrics_book/stack/monitoring/rules.yml",
    ):
        (root / name).write_text("stale\n")
    commit(root)
    folder = root / ".metrics_book/standards"
    folder.chmod(0o555)
    before = snapshot(root)
    try:
        document = refusal(
            invoke(*(["--dry-run"] if dry_run else [])), "filesystem.error"
        )
        assert document["changed"] == []
        assert snapshot(root) == before
        assert ".metrics_book/standards/" in document["refusals"][0]["field"]
        assert "/project/" not in document["refusals"][0]["field"]
    finally:
        folder.chmod(0o755)


def test_install_failure_rolls_back_files_and_deletions(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "compose.yml").write_text("old compose\n")
    (root / ".metrics_book/standards/obsolete.md").write_text("old standard\n")
    (root / LOCK_PATH).unlink()
    (root / ".github/CODEOWNERS").unlink()
    (root / ".github").rmdir()
    commit(root)
    before = snapshot(root)
    original = os.replace
    failed = False

    def fail(source: str | Path, target: str | Path, **options: Any) -> None:
        nonlocal failed
        if target == "compose.yml" and not failed:
            failed = True
            raise OSError(errno.ENOSPC, "disk full", target)
        return original(source, target, **options)

    monkeypatch.setattr(os, "replace", fail)
    document = refusal(invoke(), "filesystem.error")
    assert document["changed"] == []
    assert "free disk space" in document["refusals"][0]["suggestion"]
    assert snapshot(root) == before
    assert not list(root.rglob(".mb-upgrade-*"))


@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM])
def test_interruption_after_install_reports_changes(root: Path, signum: int) -> None:
    (root / "compose.yml").write_text("old compose\n")
    (root / ".metrics_book/standards/naming.md").write_text("old standard\n")
    commit(root)
    script = """
import os, signal
from metrics_book.cli import app
from metrics_book.commands import upgrade
upgrade.real_check = lambda _: (0, '{}')
original = os.replace
interrupted = False
def replace(source, target, **options):
    global interrupted
    original(source, target, **options)
    if target == 'compose.yml' and not interrupted:
        interrupted = True
        # Signal this thread, which blocks it while installing. A signal to the
        # process can land on one of the native threads imports start, which run
        # its handler whenever the scheduler wakes them, after the install.
        signal.raise_signal(SIGNAL)
os.replace = replace
app(args=['upgrade', CORE_VERSION, '--json'])
""".replace("SIGNAL", str(signum)).replace("CORE_VERSION", repr(CORE))
    result = subprocess.run(
        [sys.executable, "-c", script],
        check=False,
        cwd=root,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
    )
    assert result.returncode == 1, (result.stdout, result.stderr)
    document = json.loads(result.stdout)
    assert "compose.yml" in document["changed"]
    assert document["refusals"][0]["code"] == "upgrade.check_failed"
    assert (root / "compose.yml").read_text() != "old compose\n"
    assert not list(root.rglob(".mb-upgrade-*"))


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_managed_block_rewritten_with_org_bytes_preserved(
    root: Path, newline: str
) -> None:
    prefix = b"# Organisation\rNotes\r\n"
    suffix = b"\rOwned\r\nfinal line"
    agents = root / "AGENTS.md"
    agents.write_bytes(
        prefix
        + (BEGIN + newline + "outdated" + newline + END + newline).encode()
        + suffix
    )
    commit(root)
    assert invoke().exit_code == 0
    rewritten = agents.read_bytes()
    expected = managed_block().replace("\n", newline).encode()
    assert rewritten == prefix + expected + suffix


def test_a_project_with_the_old_long_block_gets_the_short_block_and_topic_files(
    root: Path,
) -> None:
    own = "\n## This project\n\nOrders from the test shop are excluded.\n"
    old_block = "".join(f"old rule {number}\n" for number in range(2200))
    agents = root / "AGENTS.md"
    agents.write_text("# acme\n\n" + BEGIN + "\n" + old_block + END + "\n" + own)
    shutil.rmtree(root / ".metrics_book/agents", ignore_errors=True)
    commit(root)

    assert invoke().exit_code == 0

    text = agents.read_text()
    assert text == "# acme\n\n" + managed_block() + own
    assert "old rule 7" not in text
    topics = sorted((root / ".metrics_book/agents").glob("*.md"))
    assert topics and all(topic.read_text() for topic in topics)


@pytest.mark.parametrize(
    "text",
    [
        "no block",
        BEGIN + "\nunterminated",
        END + "\n" + BEGIN,
        BEGIN + " quoted in a note\n" + BEGIN + "\nold\n" + END + "\n",
        "\xff",
    ],
)
def test_bad_agents_refuses_as_json(root: Path, text: str) -> None:
    (root / "AGENTS.md").write_bytes(text.encode("latin1"))
    commit(root)
    before = snapshot(root)
    document = refusal(invoke(), "project.unusable")
    assert document["refusals"][0]["field"] == "AGENTS.md"
    assert snapshot(root) == before


@pytest.mark.parametrize(
    "text",
    [
        "",
        "scalar",
        f"core: {CORE}\n",
        f"core: {CORE}\nfiles: null\n",
        f"core: {CORE}\nfiles: []\n",
    ],
)
def test_bad_lock_refuses_as_json(root: Path, text: str) -> None:
    (root / LOCK_PATH).write_text(text)
    commit(root)
    document = refusal(invoke(), "project.unusable")
    assert document["refusals"][0]["field"] == LOCK_PATH


def test_missing_name_refuses_as_json(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("name: upgrade_test\n", ""))
    commit(root)
    refusal(invoke(), "project.unusable")


def test_refresh_requires_migration_chain(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 5", "format: 0"))
    commit(root)
    refusal(invoke(), "upgrade.no_migration")
    seen: list[int] = []
    migrations = tuple(
        Migration(n, lambda _, n=n: seen.append(n)) for n in (0, 1, 2, 3)
    )
    plan = plan_upgrade(root, CORE, migrations=migrations)
    apply_upgrade(root, plan, migrations=migrations)
    assert seen == [0, 1, 2, 3]
    assert parse_stack(stack.read_text()).format == 5


def test_no_project_refusal_is_actionable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    refusal(invoke(), "project.unusable")


def test_ignored_child_of_repository_is_not_a_project_repository(root: Path) -> None:
    child = root / "ignored"
    child.mkdir()
    (child / "stack.yml").write_bytes((root / "stack.yml").read_bytes())
    (root / ".gitignore").write_text("ignored/\n")
    commit(root)
    with pytest.raises(RefusalError) as caught:
        plan_upgrade(child, CORE)
    assert caught.value.refusals[0].code == "project.unusable"
    assert caught.value.refusals[0].suggestion


def test_no_git_refuses_as_json(root: Path) -> None:
    shutil.rmtree(root / ".git")
    refusal(invoke(), "project.unusable")


def test_quoted_core_key_is_updated(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", '"core": 0.0.1 # pin'))
    commit(root)
    monkeypatch.setattr(
        command,
        "plan_upgrade",
        partial(plan_upgrade, changelog_text=f"## {CORE} (2026-11-03)\nNew\n"),
    )
    assert invoke().exit_code == 0
    assert parse_stack(stack.read_text()).core == CORE
    assert "# pin" in stack.read_text()


def test_migration_link_refuses_without_deleting_real_file(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = root / "owned.txt"
    path.write_text("original")
    commit(root)

    def link(copy: Path) -> None:
        (copy / "owned.txt").unlink()
        (copy / "owned.txt").symlink_to("compose.yml")

    plan = replace(plan_upgrade(root, CORE), migrations=(0,))
    monkeypatch.setattr(command, "plan_upgrade", lambda *_: plan)
    monkeypatch.setattr(
        command,
        "apply_upgrade",
        lambda copy, plan: upgrade.apply_upgrade(
            copy, plan, migrations=(Migration(0, link),)
        ),
    )
    document = refusal(invoke(), "brand.symlink")
    assert document["refusals"][0]["field"] == "owned.txt"
    assert path.read_text() == "original" and not path.is_symlink()


def test_existing_mode_and_new_shell_executable_are_preserved(root: Path) -> None:
    compose = root / "compose.yml"
    compose.write_text("stale\n")
    compose.chmod(0o600)
    script = next((root / ".metrics_book/stack").rglob("*.sh"))
    script.unlink()
    commit(root)
    assert invoke().exit_code == 0
    assert stat.S_IMODE(compose.stat().st_mode) == 0o600
    assert stat.S_IMODE(script.stat().st_mode) == 0o755


def test_codeowners_and_derived_rules(root: Path) -> None:
    owners = root / ".github/CODEOWNERS"
    owners.write_text("* @organisation\n")
    (root / ".metrics_book/stack/monitoring/rules.yml").write_text("stale\n")
    commit(root)
    assert invoke().exit_code == 0
    assert owners.read_text() == "* @organisation\n"
    assert not format_rules(root, write=False)[1]


@pytest.mark.parametrize("stdout", ["not json", "[]", "null"])
def test_bad_check_output_reports_changes_as_json(
    root: Path, monkeypatch: pytest.MonkeyPatch, stdout: str
) -> None:
    (root / "compose.yml").write_text("old\n")
    commit(root)
    monkeypatch.setattr(command, "real_check", lambda _: (1, stdout))
    document = refusal(invoke(), "upgrade.check_failed")
    assert "compose.yml" in document["changed"]
    assert document["refusals"][0]["field"] == "check.stdout"


def test_documented_undo_removes_new_files(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / LOCK_PATH).unlink()
    (root / ".github/CODEOWNERS").unlink()
    (root / "compose.yml").write_text("old\n")
    commit(root)
    before = snapshot(root)
    monkeypatch.setattr(command, "real_check", lambda _: (1, "{}"))
    document = refusal(invoke(), "upgrade.check_failed")
    for argv in document["undo"]:
        subprocess.run(shlex.split(argv), cwd=root, check=True, capture_output=True)
    assert snapshot(root) == before
    assert invoke("--dry-run").exit_code == 0


def test_real_check_argv_and_lock_cleanup_allow_repeat(
    root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    subprocess.run(
        ["git", "rm", "transform/package-lock.yml"],
        cwd=root,
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["git", "commit", "-m", "Exercise legacy missing lock"],
        cwd=root,
        check=True,
        capture_output=True,
    )
    package = tmp_path / "check_cli" / "metrics_book"
    package.mkdir(parents=True)
    (package / "__init__.py").touch()
    (package / "__main__.py").write_text("""
import json, sys
from pathlib import Path
assert sys.argv[1:] == ['check', '--all', '--json'], sys.argv
Path('transform/package-lock.yml').write_text('generated by check')
print(json.dumps({'ok': True}))
""")
    monkeypatch.setenv("PYTHONPATH", str(package.parent))
    for _ in range(2):
        result = command.run_upgrade(root, CORE, dry_run=False, check_runner=REAL_CHECK)
        assert result.ok and result.changed == ()
        assert not (root / "transform/package-lock.yml").exists()


@pytest.mark.parametrize(
    ("found", "advice"), [(0, f"run mb upgrade {CORE}"), (6, "install the mb release")]
)
def test_parse_stack_format_direction(root: Path, found: int, advice: str) -> None:
    text = (root / "stack.yml").read_text().replace("format: 5", f"format: {found}")
    with pytest.raises(ProjectError, match=advice):
        parse_stack(text)


def test_project_root_has_public_interface(root: Path) -> None:
    assert project_module.find_root(root / "access") == root


def test_backup_files_are_excluded_from_preview(root: Path) -> None:
    (root / "backups/archive").write_text("large backup")
    assert "backups/archive" not in files_under(root)


@pytest.mark.parametrize("link", [True, False])
def test_preview_error_field_names_project_file(root: Path, link: bool) -> None:
    path = root / "AGENTS.md"
    outside = root.parent / "outside.md"
    outside.write_bytes(path.read_bytes())
    if link:
        path.unlink()
        path.symlink_to(outside)
    else:
        path.chmod(0o444)
    commit(root)
    try:
        document = refusal(invoke(), "brand.symlink" if link else "filesystem.error")
        assert document["refusals"][0]["field"] == "AGENTS.md"
    finally:
        if not link:
            path.chmod(0o644)


def test_all_files_staged_before_first_install(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "compose.yml").write_text("old compose\n")
    (root / ".metrics_book/standards/naming.md").write_text("old naming\n")
    commit(root)
    before = snapshot(root)
    syncs = 0
    installs = []
    original = os.replace
    real_folders = {
        folder.stat().st_ino for folder in (root, root / ".metrics_book/standards")
    }

    def fail(descriptor: int) -> None:
        nonlocal syncs
        syncs += 1
        if syncs == 2:
            raise OSError(errno.ENOSPC, "disk full")

    def install(source: str | Path, target: str | Path, **options: Any) -> None:
        descriptor = options.get("dst_dir_fd")
        if descriptor is not None and os.fstat(descriptor).st_ino in real_folders:
            installs.append(target)
        original(source, target, **options)

    monkeypatch.setattr(os, "fsync", fail)
    monkeypatch.setattr(os, "replace", install)
    refusal(invoke(), "filesystem.error")
    assert not installs
    assert snapshot(root) == before
    assert not list(root.rglob(".mb-upgrade-*"))


def test_failed_check_runner_reports_applied_changes(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "compose.yml").write_text("old\n")
    commit(root)

    def fail(path: Path) -> tuple[int, str]:
        raise OSError(errno.EIO, "check failed")

    monkeypatch.setattr(command, "real_check", fail)
    document = refusal(invoke(), "upgrade.check_failed")
    assert "compose.yml" in document["changed"]


def test_unrewritable_core_key_refuses(root: Path) -> None:
    stack = root / "stack.yml"
    document = yaml.safe_load(stack.read_text())
    stack.write_text(yaml.safe_dump(document, default_flow_style=True))
    commit(root)
    refusal(invoke(), "project.unusable")


def test_upgrade_help_states_kill_limit_and_top_level_keys() -> None:
    help_text = get_group(app).commands["upgrade"].help
    assert help_text is not None
    assert "SIGKILL" in help_text and "Git shows what changed" in help_text
    assert "top-level undo" in help_text
    assert "`kept` is a top-level JSON key" in all_guidance()


def test_pipeline_named_backups_is_still_in_preview(root: Path) -> None:
    source = root / "pipelines/backups/__init__.py"
    source.parent.mkdir()
    source.write_text("pipeline source")
    assert "pipelines/backups/__init__.py" in files_under(root)


def test_tagged_core_refuses_without_corrupting_yaml(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", f"core: !!str {CORE}"))
    commit(root)
    before = snapshot(root)
    document = refusal(invoke(), "project.unusable")
    assert document["refusals"][0]["field"] == "stack.yml.core"
    assert snapshot(root) == before


def test_tracked_nested_project_has_actionable_repository_advice(root: Path) -> None:
    child = testkit.project(root / "nested", "upgrade_test")
    commit(root)
    with pytest.raises(RefusalError) as caught:
        plan_upgrade(child, CORE)
    advice = caught.value.refusals[0].suggestion
    assert advice and "outside" in advice and "enclosing repository" in advice


def test_symlink_check_cleanup_reports_installed_changes(
    root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    transform = root / "transform"
    outside = tmp_path / "external_transform"
    transform.rename(outside)
    (outside / "package-lock.yml").unlink()
    transform.symlink_to(outside, target_is_directory=True)
    (root / "compose.yml").write_text("stale\n")
    commit(root)
    package = tmp_path / "check_cli" / "metrics_book"
    package.mkdir(parents=True)
    (package / "__init__.py").touch()
    (package / "__main__.py").write_text(
        "from pathlib import Path\n"
        "Path('transform/package-lock.yml').write_text('generated')\n"
        "print('{}')\n"
    )
    monkeypatch.setenv("PYTHONPATH", str(package.parent))
    monkeypatch.setattr(command, "real_check", REAL_CHECK)
    document = refusal(invoke(), "brand.symlink")
    assert "compose.yml" in document["changed"]
    assert document["refusals"][0]["field"].endswith("/transform/package-lock.yml")
    assert (outside / "package-lock.yml").read_text() == "generated"


def test_real_check_keeps_existing_package_lock(
    root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock = root / "transform/package-lock.yml"
    lock.write_text("organisation lock\n")
    package = tmp_path / "check_cli" / "metrics_book"
    package.mkdir(parents=True)
    (package / "__init__.py").touch()
    (package / "__main__.py").write_text("print('{}')\n")
    monkeypatch.setenv("PYTHONPATH", str(package.parent))
    assert REAL_CHECK(root) == (0, "{}\n")
    assert lock.read_text() == "organisation lock\n"


def test_undo_removes_added_ignored_files(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = root / ".metrics_book/stack/postgres/init/new.sh"
    (root / ".gitignore").write_text((root / ".gitignore").read_text() + "new.sh\n")
    commit(root)
    before = snapshot(root)
    original = command.apply_upgrade

    def add(copy: Path, plan: Any) -> Any:
        outcome = original(copy, plan)
        (copy / script.relative_to(root)).write_text("#!/bin/sh\n")
        return outcome

    monkeypatch.setattr(command, "apply_upgrade", add)
    monkeypatch.setattr(command, "real_check", lambda _: (1, "{}"))
    document = refusal(invoke(), "upgrade.check_failed")
    assert script.exists()
    for argv in document["undo"]:
        subprocess.run(shlex.split(argv), cwd=root, check=True, capture_output=True)
    assert snapshot(root) == before


def test_bare_check_preserves_reviewed_package_lock_and_allows_upgrade(
    root: Path,
) -> None:
    subprocess.run(
        ["git", "branch", "-M", "main"], cwd=root, check=True, capture_output=True
    )
    before = (root / "transform/package-lock.yml").read_bytes()
    packages = root / "transform/packages.yml"
    packages.write_text(packages.read_text() + "\n# Check these packages.\n")
    # A changed packages.yml selects every check that loads dbt: sqlfluff_lint,
    # dbt_rules, staging_contracts and domains. They share dbt_packages, so they
    # run one after another, each starting dbt: about 50 s on a loaded Mac and
    # past 120 s on a busy test VM. mb check stops each check at its own
    # deadline; this timeout only catches a hang, so it allows the same work
    # ten times slower.
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book", "check", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        timeout=600,
    )
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert (root / "transform/package-lock.yml").exists()
    subprocess.run(["git", "restore", "transform/packages.yml"], cwd=root, check=True)
    status = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
    assert status.stdout == ""
    assert (root / "transform/package-lock.yml").read_bytes() == before
    assert invoke("--dry-run").exit_code == 0
    assert invoke("--dry-run").exit_code == 0


@pytest.mark.parametrize("tracked", [False, True])
def test_upgrade_distinguishes_untracked_and_modified_locks(
    root: Path, tracked: bool
) -> None:
    lock = root / "transform/package-lock.yml"
    lock.write_text("packages: []\n")
    if tracked:
        commit(root)
        lock.write_text("packages: []\n# Modified tracked lock.\n")
        refusal(invoke("--dry-run"), "upgrade.dirty_tree")
    else:
        subprocess.run(
            ["git", "rm", "--cached", "transform/package-lock.yml"],
            cwd=root,
            check=True,
            capture_output=True,
        )
        subprocess.run(
            ["git", "commit", "-m", "Exercise an untracked lock"],
            cwd=root,
            check=True,
            capture_output=True,
        )
        assert invoke("--dry-run").exit_code == 0
