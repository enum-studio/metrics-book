from pathlib import Path

import pytest
import testkit
from upgrade_support import commit, snapshot

from metrics_book.output.dry_run import preview
from metrics_book.output.refusal import RefusalError
from metrics_book.upgrade import apply_upgrade, plan_upgrade


@pytest.mark.parametrize("existing", [False, True])
def test_upgrade_regenerates_conventions_and_keeps_codeowners(
    tmp_path: Path, existing: bool
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / "conventions.yml").write_text(
        "format: 1\nmetrics:\n  count_prefix: antal_\n"
    )
    generated = root / ".metrics_book/conventions.md"
    if existing:
        generated.write_text("stale\n")
    owners = root / ".github/CODEOWNERS"
    owners.write_bytes(b"# Owned by the project\n* @house-owner\n")
    commit(root)
    plan = plan_upgrade(root, "0.1.0")
    before = snapshot(root)
    _, changed, _ = preview(root, lambda copy: apply_upgrade(copy, plan))
    assert ".metrics_book/conventions.md" in changed
    assert snapshot(root) == before
    apply_upgrade(root, plan)
    assert "antal_" in generated.read_text()
    assert owners.read_bytes() == b"# Owned by the project\n* @house-owner\n"


def test_upgrade_without_conventions_keeps_generated_file_untouched(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    generated = root / ".metrics_book/conventions.md"
    before = snapshot(root)
    apply_upgrade(root, plan_upgrade(root, "0.1.0"))
    assert snapshot(root) == before
    assert not generated.exists()
    generated.write_bytes(b"project-owned\n")
    commit(root)
    apply_upgrade(root, plan_upgrade(root, "0.1.0"))
    assert generated.read_bytes() == b"project-owned\n"


def test_invalid_conventions_refuse_upgrade_before_any_write(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "upgrade_test")
    (root / "conventions.yml").write_text("format: 1\nmetrics:\n  count_prefix: 42\n")
    commit(root)
    plan = plan_upgrade(root, "0.1.0")
    before = snapshot(root)
    with pytest.raises(RefusalError) as caught:
        apply_upgrade(root, plan)
    assert caught.value.refusals[0].code == "conventions.invalid"
    assert snapshot(root) == before
