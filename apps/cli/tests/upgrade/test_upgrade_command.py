import json
import subprocess
from functools import partial
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.init import managed_files
from metrics_book.init.agent_configs import agent_config_files
from metrics_book.init.managed_lock import (
    LOCK_PATH,
    ManagedLock,
    locked_targets,
    read_lock,
    write_lock,
)
from metrics_book.templates.lock import sha256
from metrics_book.upgrade import anchor_dbt_ignores, apply_upgrade, plan_upgrade


def locked(root: Path) -> ManagedLock:
    lock = read_lock(root)
    assert lock is not None
    return lock


@pytest.mark.parametrize("managed", [False, True])
@pytest.mark.parametrize(
    "pattern",
    [
        "",
        ".metrics_book/",
        "**/textfiles/",
        ".metrics_book/stack/monitoring/textfiles/",
    ],
)
def test_upgrade_ignores_monitoring_textfiles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, managed: bool, pattern: str
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    ignore = ".metrics_book/stack/monitoring/textfiles/\n"
    path = root / ".gitignore"
    template = path.read_text()
    before = template.replace(ignore, "") + (pattern + "\n" if pattern else "")
    if not managed:
        before += "# Project ignore edits\n"
    path.write_text(before)
    if managed:
        write_lock(root, CORE)
    commit(root)
    monkeypatch.chdir(root)
    saved = snapshot(root)
    result = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    expected = template if managed else before if pattern else before + ignore
    additions = [
        line for line in document["diff"].splitlines() if line.startswith("+.")
    ]
    assert additions == ([] if pattern and not managed else ["+" + ignore.rstrip()])
    assert document["kept"] == ([] if managed else [".gitignore"])
    assert snapshot(root) == saved
    apply_upgrade(root, plan_upgrade(root, CORE))
    assert path.read_text() == expected
    assert locked(root).files[".gitignore"] == f"sha256:{sha256(template.encode())}"
    (root / ignore.rstrip() / "host.prom").write_text("sample_metric 1\n")
    subprocess.run(
        ["git", "check-ignore", "--quiet", "--", ignore.rstrip() + "/host.prom"],
        cwd=root,
        check=True,
    )
    commit(root)
    result = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["changed"] == []
    assert json.loads(result.stdout)["kept"] == ([] if managed else [".gitignore"])


@pytest.mark.parametrize("dry_run", [True, False])
def test_refresh_preserves_owned_files_and_prunes_only_tracked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stale = root / ".metrics_book/standards/retired.md"
    stale.write_text("old standard")
    retired_topic = root / ".metrics_book/agents/retired.md"
    retired_topic.write_text("old topic")
    edited_topic = root / ".metrics_book/agents/workflow.md"
    edited_topic.write_text("edited by hand")
    untracked = root / ".metrics_book/stack/monitoring/textfiles/local.prom"
    untracked.write_text("local measurement")
    owned = "# owned\nlocal.prom\nruntime/\n"
    (root / ".gitignore").write_text(owned)
    (root / ".mcp.json").unlink()
    (root / "compose.yml").write_text("old compose")
    agents = root / "AGENTS.md"
    agents.write_text(agents.read_text() + "\nOrganisation notes\n")
    commit(root)
    # An ignored runtime file never enters the tracked managed set.
    runtime = root / ".metrics_book/stack/runtime/state"
    runtime.parent.mkdir(parents=True)
    runtime.write_text("live")
    calls: list[Path] = []

    def real_check(path: Path) -> tuple[int, str]:
        calls.append(path)
        return 0, "{}"

    monkeypatch.setattr(upgrade, "real_check", real_check)
    monkeypatch.chdir(root / "access")
    before = snapshot(root)
    result = CliRunner().invoke(
        app, ["upgrade", CORE, "--json", *(["--dry-run"] if dry_run else [])]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert document["kept"] == [".gitignore"]
    assert document["migrations"] == document["changelog"] == []
    assert "compose.yml" in document["changed"] and "retired.md" in document["diff"]
    assert ".metrics_book/agents/workflow.md" in document["changed"]
    if dry_run:
        assert snapshot(root) == before and not calls
    else:
        assert calls == [root]
        assert not stale.exists() and not retired_topic.exists()
        assert (
            edited_topic.read_text()
            == managed_files("upgrade_test")[".metrics_book/agents/workflow.md"]
        )
        assert untracked.read_text() == "local measurement"
        assert runtime.read_text() == "live"
        assert (root / "compose.yml").read_text() == managed_files("upgrade_test")[
            "compose.yml"
        ]
        assert agents.read_text().endswith("Organisation notes\n")
        assert (root / ".mcp.json").exists()
        assert (
            root / ".gitignore"
        ).read_text() == owned + ".metrics_book/stack/monitoring/textfiles/\n"
        lock = locked(root)
        assert lock.files[".gitignore"] != f"sha256:{sha256(owned.encode())}"


def test_missing_lock_keeps_all_configs_and_adds_codeowners(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / LOCK_PATH).unlink()
    (root / ".github/CODEOWNERS").unlink()
    commit(root)
    plan = plan_upgrade(root, CORE)
    outcome = apply_upgrade(root, plan)
    assert outcome.kept == locked_targets()
    assert "@your-github-handle" in (root / ".github/CODEOWNERS").read_text()
    expected = agent_config_files("upgrade_test", CORE)[".mcp.json"].encode()
    assert locked(root).files[".mcp.json"] == f"sha256:{sha256(expected)}"


def test_failed_check_leaves_changes_and_reports_findings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace(f"core: {CORE}", "core: 0.0.1 # pinned"))
    commit(root)
    monkeypatch.chdir(root)
    monkeypatch.setattr(
        upgrade, "real_check", lambda _: (1, '{"refusals":[{"code":"test.failure"}]}')
    )
    monkeypatch.setattr(
        upgrade,
        "plan_upgrade",
        partial(plan_upgrade, changelog_text=f"## {CORE} (2026-11-03)\nChanges\n"),
    )
    result = CliRunner().invoke(app, ["upgrade", CORE, "--json"])
    document = json.loads(result.stdout)
    assert result.exit_code == 1
    assert document["refusals"][0]["code"] == "upgrade.check_failed"
    assert document["check"]["refusals"] == [{"code": "test.failure"}]
    assert "stack.yml" in document["changed"]
    assert document["changelog"][0]["version"] == CORE
    assert f"core: {CORE} # pinned" in (root / "stack.yml").read_text()


@pytest.mark.parametrize("target", ["AGENTS.md", ".metrics_book/standards/naming.md"])
def test_preview_refuses_links_without_writing_outside(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    path = root / target
    outside = tmp_path / "outside.md"
    original = path.read_bytes() + b"\nOwned outside the project\n"
    outside.write_bytes(original)
    path.unlink()
    path.symlink_to(outside)
    commit(root)
    monkeypatch.chdir(root)
    result = CliRunner().invoke(app, ["upgrade", CORE, "--dry-run", "--json"])
    assert result.exit_code == 1
    assert outside.read_bytes() == original


ANCHORED = "/transform/target/\n/transform/dbt_packages/\n/transform/logs/\n"
UNANCHORED = "target/\ndbt_packages/\nlogs/\n"


@pytest.mark.parametrize("edited", [False, True])
def test_upgrade_anchors_the_dbt_ignores_of_an_older_project(
    tmp_path: Path, edited: bool
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    path = root / ".gitignore"
    template = path.read_text()
    assert ANCHORED in template
    legacy = template.replace(ANCHORED, UNANCHORED)
    path.write_text(legacy)
    if edited:
        path.write_text(legacy + "# Project edit\nlocal.prom\n")
    else:
        # The lock holds the older file's digest, so the file is still mb's own.
        write_lock(root, CORE)
    commit(root)
    apply_upgrade(root, plan_upgrade(root, CORE))
    expected = template + ("# Project edit\nlocal.prom\n" if edited else "")
    assert path.read_text() == expected


def test_upgrade_anchors_the_dbt_ignores_of_a_file_that_is_not_utf8(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    path = root / ".gitignore"
    template = path.read_text()
    edit = b"# caf\xe9\r\nlocal.prom\r\n"
    path.write_bytes(template.replace(ANCHORED, UNANCHORED).encode() + edit)
    commit(root)
    apply_upgrade(root, plan_upgrade(root, CORE))
    assert path.read_bytes() == template.encode() + edit


@pytest.mark.parametrize(
    "line", [b"x\x0ctarget/", b"x\x85logs/", b"x\xe2\x80\xa8logs/"]
)
def test_anchoring_splits_lines_on_newlines_only(tmp_path: Path, line: bytes) -> None:
    path = tmp_path / ".gitignore"
    data = b"# keep\r\n" + line + b"\r\ntarget/\r\n!logs/\r\n"
    path.write_bytes(data)
    anchor_dbt_ignores(path)
    assert path.read_bytes() == data.replace(b"\r\ntarget/", b"\r\n/transform/target/")
    anchor_dbt_ignores(path)
    assert path.read_bytes() == data.replace(b"\r\ntarget/", b"\r\n/transform/target/")


@pytest.mark.parametrize(
    ("written", "added"),
    [
        (
            "/access/ @house @second\n/.github/ @house",
            [
                "/apps/ @house @second",
                "/handlers/ @house @second",
                "/actions/ @house @second",
                "/connections/ @house @second",
                "/layouts/ @house @second",
            ],
        ),
        # A line of the project's own stays the one that decides.
        (
            "/apps/purchasing.yml @buyers\n/handlers/ @house\n"
            "/actions/ @house\n/connections/ @house\n/layouts/ @house\n",
            [],
        ),
        ("/apps/ @house\n/handlers/ @house\n", ["/actions/ @your-github-handle"]),
        ("* @organisation\n", []),
    ],
)
def test_upgrade_appends_the_owners_an_existing_file_lacks(
    tmp_path: Path, written: str, added: list[str]
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / "layouts").mkdir(exist_ok=True)
    (root / "layouts/wide.yml").write_text("# held\n")
    owners = root / ".github/CODEOWNERS"
    owners.write_text(written)
    commit(root)
    apply_upgrade(root, plan_upgrade(root, CORE))
    after = owners.read_text()
    assert after.startswith(written)
    appended = after[len(written) :].split("\n")
    if added:
        assert set(added) <= set(appended)
    else:
        assert after == written
    commit(root)
    apply_upgrade(root, plan_upgrade(root, CORE))
    assert owners.read_text() == after
