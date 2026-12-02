import subprocess
from pathlib import Path


def test_tracked_files_use_fixture_resource_names() -> None:
    repository = Path(__file__).resolve().parents[4]
    result = subprocess.run(
        [
            "git",
            "grep",
            "-nI",
            "-i",
            "-E",
            r"mb[_-]k[0-9]_|mb[_-]codex[_-]|codex[_-]i[_-][0-9a-z]{4}|mb[_-]i[_-][0-9a-z]{4}_",
            "--",
            ".",
            ":(exclude)docs/build/**",
        ],
        cwd=repository,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1, result.stdout + result.stderr
