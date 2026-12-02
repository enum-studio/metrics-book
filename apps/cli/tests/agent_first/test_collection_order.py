import subprocess
import sys
from pathlib import Path


def test_a_folder_conftest_reaches_its_files_after_a_file_beside_the_folder(
    repo_root: Path,
) -> None:
    # A file given directly in tests/ between two dev files once left the second
    # dev file without dev/conftest.py's fixtures.
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "--setup-plan",
            "-p",
            "no:cacheprovider",
            "apps/cli/tests/dev/test_shipped_files.py",
            "apps/cli/tests/test_help.py",
            "apps/cli/tests/dev/test_railway_build.py",
        ],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert "not found" not in result.stdout, result.stdout[-2000:]
    assert result.returncode == 0, result.stdout[-2000:]
