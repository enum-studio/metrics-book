import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

from metrics_book import __version__, project, upgrade
from metrics_book.upgrade.migrations import MIGRATIONS


def released_format_loads(root: Path) -> None:
    """Upgrades the released project at root through every migration to the
    current format, as mb upgrade does, then loads it."""
    found = yaml.safe_load((root / "stack.yml").read_text())["format"]
    if found < project.FORMAT:
        chain = {migration.from_format: migration for migration in MIGRATIONS}
        for number in range(found, project.FORMAT):
            assert number in chain, f"No migration from released format {number}"
        # mb upgrade runs in the project's own repository.
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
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
    newest = project.FORMAT
    monkeypatch.setattr(project, "FORMAT", newest + 1)
    with pytest.raises(
        AssertionError, match=f"No migration from released format {newest}"
    ):
        released_format_loads(root)
