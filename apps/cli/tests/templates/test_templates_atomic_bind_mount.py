import json
import os
import subprocess
from pathlib import Path

import pytest
from test_templates_remove_signals import make_signal_project

from metrics_book.project.warehouse_drops import load_drops
from metrics_book.templates.fills import FILLS, read_fills
from metrics_book.templates.lock import read_lock


@pytest.mark.parametrize("uid", [0, 1000])
def test_sample_removal_and_install_land_inside_a_real_bind_mount(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    repo_root: Path,
    uid: int,
    native_restore_image: str,
) -> None:
    root = make_signal_project(tmp_path, monkeypatch)
    for folder, _directories, files in os.walk(root):
        Path(folder).chmod(0o777)
        for name in files:
            (Path(folder) / name).chmod(0o666)
    script = """
import sys
sys.path.insert(0, "/core/apps/cli/src")
from pathlib import Path
from metrics_book.templates import library
library.PACKAGED = Path("/library")
from metrics_book.cli import app
app(
    ["templates", *sys.argv[1:], "--project", "/workspaces/p", "--json"], prog_name="mb"
)
"""
    for command in (("remove", "ecommerce", "--sample-only"), ("install", "ecommerce")):
        result = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--memory",
                "512m",
                "--user",
                str(uid),
                "--name",
                f"{native_restore_image.replace(':', '-')}-bind-{uid}",
                "-v",
                f"{root}:/workspaces/p",
                "-v",
                f"{repo_root / 'apps/cli/src'}:/core/apps/cli/src:ro",
                "-v",
                f"{tmp_path / 'library'}:/library:ro",
                "--workdir",
                "/workspaces/p",
                "--entrypoint",
                "python",
                native_restore_image,
                "-c",
                script,
                *command,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
        assert json.loads(result.stdout)["ok"]
    assert read_lock(root)["ecommerce"].sample_removed
    assert len(load_drops(root)) == 1
    assert not (root / "pipelines/pkg").exists()
    assert not read_fills((root / FILLS).read_text())
    assert not tuple((root / ".metrics_book/state").glob("atomic-*"))
