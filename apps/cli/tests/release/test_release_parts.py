"""release_parts.py splits a release's test files into server runs."""

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
SCRIPT = ROOT / "apps/cli/scripts/release_parts.py"
SPEC = importlib.util.spec_from_file_location("release_parts", SCRIPT)
assert SPEC and SPEC.loader
parts = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(parts)

SLOW, QUICK = "stack/runner/tests/test_slow.py", "stack/runner/tests/test_quick.py"
STACK_A, STACK_B = "stack/e2e/test_a.py", "stack/e2e/test_b.py"


def results(folder: Path, *lines: str) -> Path:
    folder.mkdir()
    (folder / "log.txt").write_text("\n".join(lines) + "\n")
    return folder


def test_a_files_time_is_its_tests_and_what_must_run_in_turn(tmp_path):
    first = results(
        tmp_path / "one",
        f"[gw0] [ 10%] PASSED {SLOW}::test_one[a b] ",
        f"[gw1] [ 20%] PASSED {QUICK}::test_quick ",
        "\x1b[33m120.00s setup    " + f"{SLOW}::test_one[a b]\x1b[0m",
        f"60.00s call     {SLOW}::test_one[a b]",
        f"60.00s call     {SLOW}::test_two@shared",
        f"180.00s call     {SLOW}::test_three@shared",
    )
    # A later run of the same step does not add to it; the slower one counts.
    again = results(tmp_path / "two", f"90.00s call     {SLOW}::test_one[a b]")
    known = parts.timings([first, again])
    assert known[SLOW].total == pytest.approx(7.5, abs=0.1)
    # The two tests of one group run one after another: 4 minutes, not 3.
    assert known[SLOW].longest == pytest.approx(4, abs=0.1)
    assert known[QUICK].total < 0.1


def test_every_file_is_in_one_part_and_a_part_has_one_root():
    files = [f"stack/runner/tests/test_{n}.py" for n in range(40)]
    files += [f"apps/cli/tests/test_{n}.py" for n in range(40)] + [STACK_A, STACK_B]
    known = {path: parts.Timing(5 + n % 7, 3) for n, path in enumerate(files[:-5])}
    split = parts.split(files, known, [], workers=4, minutes=30)
    assert sorted(path for part in split for path in part.files) == sorted(files)
    for part in split:
        assert {"/".join(path.split("/")[:2]) for path in part.files} == {part.root}
        assert part.minutes(4) <= 30
    # The longest first, so that no server waits for it at the end.
    lengths = [part.minutes(4) for part in split]
    assert lengths == sorted(lengths, reverse=True)


def test_files_that_share_a_stack_stay_together_and_count_in_turn():
    known = {STACK_A: parts.Timing(20, 5), STACK_B: parts.Timing(15, 5)}
    (only,) = parts.split(
        [STACK_A, STACK_B], known, [{STACK_A, STACK_B}], workers=4, minutes=30
    )
    assert only.files == [STACK_A, STACK_B]
    # Longer than asked for, but split it would start the stack twice.
    assert only.minutes(4) == 37
    (alone,) = parts.split(
        [STACK_B], known, [{STACK_A, STACK_B}], workers=4, minutes=30
    )
    assert alone.files == [STACK_B]


def test_a_file_longer_than_a_part_gets_one_of_its_own():
    known = {SLOW: parts.Timing(50, 45), QUICK: parts.Timing(1, 1)}
    split = parts.split([QUICK, SLOW], known, [], workers=4, minutes=30)
    assert [part.files for part in split] == [[SLOW], [QUICK]]


def test_the_report_names_each_command_and_the_files_with_no_time():
    known = {STACK_A: parts.Timing(20, 12)}
    split = parts.split([STACK_A, QUICK], known, [], workers=4, minutes=30)
    said = parts.report(split, known, sha="a" * 40, workers=4)
    assert (said["files"], said["without_a_time"]) == (2, [QUICK])
    stack, quick = sorted(
        (part["command"] for part in said["parts"]), key=lambda c: "e2e" not in c
    )
    # Two started stacks at once, however many workers the rest get.
    assert stack.endswith(f"--tests {'a' * 40} --workers 2 {STACK_A}")
    assert quick.endswith(f"--tests {'a' * 40} --workers 4 {QUICK}")


def test_every_python_file_pytest_would_run_is_planned():
    planned = parts.python_files(ROOT, "0.0.1", every=True)
    listed = subprocess.run(
        ["git", "ls-files", "*_test.py", "*/test_*.py"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.splitlines()
    left_out = [
        path
        for path in listed
        if path not in planned and "\ndef test_" in (ROOT / path).read_text()
    ]
    # The site's tests read the built site, which no proof builds.
    assert all(path.startswith("apps/site/") for path in left_out), left_out


def test_the_command_prints_the_parts(tmp_path, capsys, monkeypatch):
    folder = results(tmp_path / "one", f"[gw0] [ 10%] PASSED {QUICK}::test_quick ")
    monkeypatch.setattr(parts, "python_files", lambda *_: [QUICK])
    assert parts.main(["1.2.3", "--timings", str(folder)]) == 0
    said = json.loads(capsys.readouterr().out)
    assert (said["ok"], len(said["parts"]), said["without_a_time"]) == (True, 1, [])
