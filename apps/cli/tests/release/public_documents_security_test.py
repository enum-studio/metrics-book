"""Building from the sdist accepts two regular public documents."""

import subprocess
import tarfile
from pathlib import Path

import pytest
from cli_support import Shipped


@pytest.mark.parametrize("invalid", ["directory", "symlinked_parent", "symlinked_src"])
def test_wheel_refuses_a_nonregular_public_document(
    tmp_path: Path, shipped: Shipped, invalid: str
) -> None:
    (source_archive,) = shipped.path.parent.glob("*.tar.gz")
    with tarfile.open(source_archive) as source:
        source.extractall(tmp_path, filter="data")
    (root,) = tmp_path.iterdir()
    package = root / "src/metrics_book"
    if invalid == "directory":
        changelog = package / "assets/changelog.md"
        changelog.unlink()
        changelog.mkdir()
    else:
        parent = root / "src" if invalid == "symlinked_src" else package / "remote"
        moved = tmp_path / "relocated"
        parent.rename(moved)
        parent.symlink_to(moved, target_is_directory=True)
    output = tmp_path / "dist"
    build = subprocess.run(
        ["uv", "build", "--wheel", "--out-dir", str(output), str(root)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert build.returncode != 0
    assert "_read_regular_document" in build.stderr
    assert not list(output.glob("*.whl"))
