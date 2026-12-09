from pathlib import Path

import pytest
import testkit
import yaml
from upgrade_support import CORE, commit, snapshot

from metrics_book import project as project_format
from metrics_book.output.dry_run import preview
from metrics_book.output.refusal import RefusalError
from metrics_book.upgrade import apply_upgrade, plan_upgrade
from metrics_book.upgrade.changelog import entries_between
from metrics_book.upgrade.migrations import Migration

# A release above the running core, so planning to it is always an upgrade.
NEXT = f"{int(CORE.split('.')[0]) + 1}.0.0"


def test_failed_migration_leaves_real_project_untouched(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")

    def fail(copy: Path) -> None:
        (copy / "AGENTS.md").write_text("partial migration")
        raise ValueError("cannot migrate")

    migrations = (Migration(2, fail),)
    plan = plan_upgrade(
        root,
        NEXT,
        installed=NEXT,
        current_format=3,
        migrations=migrations,
        changelog_text=f"## {NEXT} (2026-11-03)\nNew\n",
    )
    before = snapshot(root)
    with pytest.raises(RefusalError) as caught:
        preview(root, lambda copy: apply_upgrade(copy, plan, migrations=migrations))
    assert caught.value.refusals[0].code == "upgrade.migration_failed"
    assert caught.value.refusals[0].value == 2
    assert caught.value.refusals[0].rule == "cannot migrate"
    assert snapshot(root) == before


def test_migrations_run_in_order_without_git_in_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    order = []
    migrations = tuple(
        Migration(number, lambda copy, n=number: order.append(n)) for number in (2, 3)
    )
    plan = plan_upgrade(
        root,
        NEXT,
        installed=NEXT,
        current_format=4,
        migrations=migrations,
        changelog_text=f"## {NEXT} (2026-11-03)\nNew\n",
    )
    monkeypatch.setattr("metrics_book.project.FORMAT", 4)
    monkeypatch.setitem(
        project_format._validator("stack").schema["properties"]["format"], "const", 4
    )
    preview(root, lambda copy: apply_upgrade(copy, plan, migrations=migrations))
    assert order == [2, 3]
    apply_upgrade(root, plan, migrations=migrations)
    assert yaml.safe_load((root / "stack.yml").read_text())["format"] == 4


@pytest.mark.parametrize(
    ("target", "installed", "core", "format_number", "code", "value"),
    [
        ("bad", "0.1.0", "0.1.0", 1, "version_invalid", "bad"),
        ("0.2.0", "0.1.0", "0.1.0", 1, "mb_version_mismatch", "0.1.0"),
        ("0.1.0", "0.1.0", "0.2.0", 1, "downgrade", "0.1.0"),
        ("0.1.0", "0.2.0", "0.2.0", 1, "downgrade", "0.1.0"),
        ("0.2.0", "0.2.0", "0.1.0", 3, "format_ahead", 3),
        ("0.2.0", "0.2.0", "0.1.0", 1, "changelog_missing", "0.2.0"),
    ],
)
def test_plan_refusals(
    tmp_path: Path,
    target: str,
    installed: str,
    core: str,
    format_number: int,
    code: str,
    value: object,
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    path = root / "stack.yml"
    path.write_text(
        path.read_text()
        .replace(f"core: {CORE}", f"core: {core}")
        .replace("format: 2", f"format: {format_number}")
    )
    commit(root)
    with pytest.raises(RefusalError) as caught:
        plan_upgrade(root, target, installed=installed, changelog_text="")
    refusal = caught.value.refusals[0]
    assert (refusal.code, refusal.value) == (f"upgrade.{code}", value)
    assert refusal.field and refusal.rule and refusal.suggestion


def test_gap_names_missing_format(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    migrations = (Migration(2, lambda _: None), Migration(4, lambda _: None))
    with pytest.raises(RefusalError) as caught:
        plan_upgrade(
            root, NEXT, installed=NEXT, current_format=5, migrations=migrations
        )
    assert caught.value.refusals[0].code == "upgrade.no_migration"
    assert caught.value.refusals[0].value == 3
    assert "3" in caught.value.refusals[0].suggestion


def test_dirty_tree_precedes_version_mismatch(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / "AGENTS.md").write_text("changed")
    with pytest.raises(RefusalError) as caught:
        plan_upgrade(root, "0.2.0")
    assert caught.value.refusals[0].code == "upgrade.dirty_tree"


def test_changelog_uses_numeric_versions_and_heading_boundaries() -> None:
    text = (
        "## 0.10.0 (2026-11-03)\nTen\n## Unreleased\nFuture\n"
        "## 0.2.0 (2026-10-01)\nTwo\n## 0.1.0 (2026-09-01)\nOne\n"
    )
    entries = entries_between(text, "0.1.0", "0.10.0")
    assert [entry.version for entry in entries] == ["0.10.0", "0.2.0"]
    assert entries[0].text == "## 0.10.0 (2026-11-03)\nTen\n"
