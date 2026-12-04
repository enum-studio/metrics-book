import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

TESTKIT_SOURCE = Path(__file__).resolve().parents[1] / "src"

SUITE = {
    "test_green.py": "def test_one():\n    pass\n\ndef test_two():\n    pass\n",
    "test_mixed.py": (
        "import pytest\n\n"
        "@pytest.fixture\n"
        "def broken_teardown():\n"
        "    yield\n"
        "    raise RuntimeError('teardown')\n\n"
        "def test_passes():\n    pass\n\n"
        "def test_fails():\n    assert False\n\n"
        "def test_errors_in_teardown(broken_teardown):\n    pass\n\n"
        "@pytest.mark.skip(reason='not here')\n"
        "def test_skipped():\n    pass\n\n"
        "@pytest.mark.xfail(reason='known')\n"
        "def test_expected_failure():\n    assert False\n"
    ),
    "test_skipped_file.py": (
        "import pytest\n\npytestmark = pytest.mark.skip(reason='whole file')\n\n"
        "def test_a():\n    pass\n"
    ),
}


def run_suite(folder: Path, *options: str) -> str:
    for name, text in SUITE.items():
        (folder / name).write_text(text)
    (folder / "pytest.ini").write_text("[pytest]\n")
    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "-p",
            "testkit.summary",
            "-p",
            "no:cacheprovider",
            "--rootdir",
            str(folder),
            *options,
            str(folder),
        ],
        cwd=folder,
        env={**os.environ, "PYTHONPATH": str(TESTKIT_SOURCE)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    return completed.stdout


@pytest.mark.parametrize("options", [(), ("-n", "2")], ids=["serial", "xdist"])
def test_a_run_ends_with_its_files_and_tests_counted_once_each(
    tmp_path: Path, options: tuple[str, ...]
) -> None:
    output = run_suite(tmp_path, *options)

    assert " Test Files  1 failed | 1 passed | 1 skipped (3)\n" in output
    assert (
        "      Tests  1 failed | 1 error | 3 passed | 1 xfailed | 2 skipped (8)\n"
        in output
    )
    assert re.search(r"   Start at  \d\d:\d\d:\d\d\n   Duration  \d+\.\d\ds\n", output)
    # pytest's own count stays the run's last line.
    assert output.rstrip().splitlines()[-1].startswith("====")
    assert "\x1b[" not in output and "\r" not in output


def test_a_quieter_run_prints_no_summary(tmp_path: Path) -> None:
    assert "Test Files" not in run_suite(tmp_path, "-qq")
