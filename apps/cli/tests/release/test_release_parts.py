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


CALL = "====== test session starts ======"
ALL_TIMED = "====== slowest durations ======"


def results(folder: Path, *lines: str) -> Path:
    folder.mkdir()
    (folder / "log.txt").write_text("\n".join([CALL, *lines]) + "\n")
    return folder


def test_a_files_time_is_its_tests_and_what_must_run_in_turn(tmp_path):
    first = results(
        tmp_path / "one",
        f"[gw0] [ 10%] PASSED {SLOW}::test_one[a b] ",
        f"[gw1] [ 20%] PASSED {QUICK}::test_quick ",
        ALL_TIMED,
        "\x1b[33m120.00s setup    " + f"{SLOW}::test_one[a b]\x1b[0m",
        f"60.00s call     {SLOW}::test_one[a b]",
        f"60.00s call     {SLOW}::test_two@shared",
        f"180.00s call     {SLOW}::test_three@shared",
    )
    # A later run of the same step does not add to it; the slower one counts.
    again = results(
        tmp_path / "two", ALL_TIMED, f"90.00s call     {SLOW}::test_one[a b]"
    )
    known, unread = parts.timings([first, again])
    assert unread == []
    assert known[SLOW].total == pytest.approx(7.5, abs=0.1)
    # The two tests of one group run one after another: 4 minutes, not 3.
    assert known[SLOW].longest == pytest.approx(4, abs=0.1)
    assert known[QUICK].total < 0.1


@pytest.mark.parametrize("ending", ["", "====== slowest 5 durations ======"])
def test_a_log_without_every_tests_time_makes_no_file_look_quick(tmp_path, ending):
    # A proof stopped at its limit has the names of what passed, and no times.
    stopped = results(
        tmp_path / "stopped", f"[gw0] [ 10%] PASSED {SLOW}::test_one ", ending
    )
    assert parts.timings([stopped]) == ({}, [str(stopped)])


def test_a_log_with_a_call_that_was_cut_off_is_not_read(tmp_path):
    # Calls run side by side mix their lines: nothing says which one a line is from.
    folder = results(
        tmp_path / "cut",
        CALL,
        f"[gw0] [ 10%] PASSED {STACK_A}::test_slow ",
        f"[gw0] [ 10%] PASSED {QUICK}::test_quick ",
        ALL_TIMED,
    )
    assert parts.timings([folder]) == ({}, [str(folder)])
    both = folder / "log.txt"
    both.write_text(
        both.read_text() + f"{ALL_TIMED}\n600.00s call     {STACK_A}::test_slow\n"
    )
    known, unread = parts.timings([folder])
    assert (known[STACK_A].total >= 10, set(known), unread) == (
        True,
        {STACK_A, QUICK},
        [],
    )


def test_a_required_security_file_is_planned_however_it_names_its_tests(
    tmp_path, monkeypatch
):
    named = "apps/cli/tests/generated_security_test.py"
    helper = "apps/cli/tests/test_helper.py"
    for path in (named, helper):
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text("globals()['test_made'] = lambda: None\n")
    real = parts.load

    def load(name):
        module = real(name)
        if name == "release":
            module.execute = lambda *_: f"{named}\n{helper}\n"
        return module

    monkeypatch.setattr(parts, "load", load)
    planned, left_out = parts.python_files(tmp_path, "0.0.1", every=True)
    assert (planned, left_out) == ([named], {helper: "it defines no test"})


def test_a_file_without_a_time_is_guessed_from_its_own_test_root():
    known = {
        STACK_A: parts.Timing(12, 12),
        QUICK: parts.Timing(0.2, 0.2),
        SLOW: parts.Timing(0.4, 0.4),
    }
    new, elsewhere = STACK_B, "apps/cli/tests/test_new.py"
    split = parts.split([new, elsewhere], known, [], workers=4, minutes=30)
    assert {part.root: part.total for part in split} == {
        "stack/e2e": 12,
        "apps/cli": 0.4,
    }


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
    said = parts.report(
        split,
        known,
        sha="a" * 40,
        workers=4,
        left_out={SLOW: "why"},
        unread=["stopped"],
    )
    assert (said["files"], said["without_a_time"]) == (2, [QUICK])
    assert (said["left_out"], said["results_without_times"]) == (
        {SLOW: "why"},
        ["stopped"],
    )
    assert said["may_not_fit"] == []
    stack, quick = sorted(
        (part["command"] for part in said["parts"]), key=lambda c: "e2e" not in c
    )
    # Two started stacks at once, however many workers the rest get.
    assert stack.endswith(f"--tests {'a' * 40} --workers 2 {STACK_A}")
    assert quick.endswith(f"--tests {'a' * 40} --workers 4 {QUICK}")


def test_a_part_that_may_be_stopped_is_named():
    known = {SLOW: parts.Timing(70, 70), QUICK: parts.Timing(1, 1)}
    split = parts.split([QUICK, SLOW], known, [], workers=4, minutes=30)
    said = parts.report(split, known, sha="a" * 40, workers=4, left_out={}, unread=[])
    assert said["may_not_fit"] == [[SLOW]]


def test_the_tests_that_spend_money_are_never_planned():
    planned, left_out = parts.python_files(ROOT, "0.0.1", every=True)
    free = {"stack/e2e_real/test_preflight.py", "stack/e2e_real/test_stand_in.py"}
    # A new test beside the paid ones fails here until somebody says which it is.
    beside = {
        path.relative_to(ROOT).as_posix()
        for pattern in ("test_*.py", "*_test.py")
        for path in (ROOT / "stack/e2e_real").rglob(pattern)
    }
    assert beside == parts.PAID | free
    assert not parts.PAID & set(planned)
    assert free <= set(planned)
    assert all("money" in left_out[path] for path in parts.PAID)


def test_every_python_file_pytest_would_run_is_planned():
    planned, said = parts.python_files(ROOT, "0.0.1", every=True)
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
    others = {path for path in left_out if not path.startswith("apps/site/")}
    assert others == parts.PAID
    assert set(left_out) <= set(said)
    assert not set(planned) & set(said)


def test_the_command_prints_the_parts(tmp_path, capsys, monkeypatch):
    folder = results(
        tmp_path / "one", f"[gw0] [ 10%] PASSED {QUICK}::test_quick ", ALL_TIMED
    )
    monkeypatch.setattr(parts, "python_files", lambda *_: ([QUICK], {}))
    assert parts.main(["1.2.3", "--timings", str(folder)]) == 0
    said = json.loads(capsys.readouterr().out)
    assert (said["ok"], len(said["parts"]), said["without_a_time"]) == (True, 1, [])
