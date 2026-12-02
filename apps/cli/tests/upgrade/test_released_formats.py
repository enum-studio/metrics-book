import shutil
from pathlib import Path

import pytest
import yaml

from metrics_book import __version__, project, upgrade
from metrics_book.upgrade.migrations import MIGRATIONS


def released_format_loads(root: Path) -> None:
    found = yaml.safe_load((root / "stack.yml").read_text())["format"]
    if found < project.FORMAT:
        chain = {migration.from_format: migration for migration in MIGRATIONS}
        for number in range(found, project.FORMAT):
            assert number in chain, f"No migration from released format {number}"
        plan = upgrade.UpgradePlan(
            __version__,
            __version__,
            found,
            project.FORMAT,
            tuple(range(found, project.FORMAT)),
            (),
            (),
        )
        upgrade.apply_upgrade(root, plan)
    project.load_project(root)


def test_released_formats_still_load(tmp_path: Path) -> None:
    for fixture in (Path(__file__).parent / "fixtures").iterdir():
        root = tmp_path / fixture.name
        shutil.copytree(fixture, root)
        released_format_loads(root)


def test_released_fixture_detects_missing_migration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "project"
    shutil.copytree(Path(__file__).parent / "fixtures/format_1", root)
    monkeypatch.setattr(project, "FORMAT", 2)
    with pytest.raises(AssertionError, match="No migration from released format 1"):
        released_format_loads(root)
