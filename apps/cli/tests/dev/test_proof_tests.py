"""proof_tests.py: the calls a proof makes, the floor it adds and what it says."""

import importlib.util
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/proof_tests.py"
SPEC = importlib.util.spec_from_file_location("proof_tests", SCRIPT)
assert SPEC and SPEC.loader
proof_tests = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(proof_tests)


def git(root: Path, *arguments: str) -> None:
    subprocess.run(["git", *arguments], cwd=root, check=True, capture_output=True)


def test_stack_tests_and_stack_e2e_never_share_a_pytest_call() -> None:
    files = [
        "stack/e2e/test_demo.py",
        "stack/tests/test_images.py",
        "apps/cli/tests/dev/test_one.py",
        "apps/cli/tests/dev/test_two.py",
        "apps/api/src/a/foo.test.ts",
        "apps/api/src/b/bar_security_test.ts",
    ]

    calls = proof_tests.groups(files)

    assert calls == {
        ("vitest", "apps/api"): ["src/a/foo.test.ts", "src/b/bar_security_test.ts"],
        ("pytest", "apps/cli"): [
            "apps/cli/tests/dev/test_one.py",
            "apps/cli/tests/dev/test_two.py",
        ],
        ("pytest", "stack/e2e"): ["stack/e2e/test_demo.py"],
        ("pytest", "stack/tests"): ["stack/tests/test_images.py"],
    }


def test_each_call_streams_test_names_and_vitest_runs_in_its_app() -> None:
    run = proof_tests.command_of("pytest", "apps/cli", ["apps/cli/tests/a.py"])
    assert run[:4] == ["uv", "run", "--frozen", "pytest"]
    assert "-v" in run
    assert run[run.index("-n") + 1] == "2"
    # Without it, cases that share a stack run apart and fail for want of each other.
    assert run[run.index("--dist") + 1] == "loadgroup"
    # release_parts.py reads each test's time from the log.
    assert "--durations=0" in run
    assert proof_tests.command_of("vitest", "apps/api", ["src/x.test.ts"]) == [
        "pnpm",
        "--dir",
        "apps/api",
        "exec",
        "vitest",
        "run",
        "src/x.test.ts",
    ]


def test_the_floor_is_the_release_rules_security_files_of_the_areas(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-q")
    for name in (
        "apps/cli/tests/a_security_test.py",
        "apps/cli/tests/test_plain.py",
        "apps/api/src/b_security_test.ts",
        "apps/web/src/c_security_test.tsx",
        "stack/e2e/d_security_test.py",
    ):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x\n")
    git(tmp_path, "add", "-A")

    assert proof_tests.floor_files(tmp_path, "apps/cli,apps/web") == [
        "apps/cli/tests/a_security_test.py",
        "apps/web/src/c_security_test.tsx",
    ]
    assert proof_tests.floor_files(tmp_path, "all") == [
        "apps/api/src/b_security_test.ts",
        "apps/cli/tests/a_security_test.py",
        "apps/web/src/c_security_test.tsx",
        "stack/e2e/d_security_test.py",
    ]


def test_a_cli_test_folder_is_an_area_that_brings_its_own_files_only(
    tmp_path: Path,
) -> None:
    tracked_repo(
        tmp_path,
        {
            "apps/cli/tests/root_security_test.py": "x\n",
            "apps/cli/tests/check/a_security_test.py": "x\n",
            "apps/cli/tests/check/deep/b_security_test.py": "x\n",
            "apps/cli/tests/checks/c_security_test.py": "x\n",
            "apps/api/src/d_security_test.ts": "x\n",
        },
    )

    assert proof_tests.floor_files(tmp_path, "apps/api,apps/cli/tests/check") == [
        "apps/api/src/d_security_test.ts",
        "apps/cli/tests/check/a_security_test.py",
        "apps/cli/tests/check/deep/b_security_test.py",
        "apps/cli/tests/root_security_test.py",
    ]
    proof_tests.check_areas(tmp_path, "apps/api,apps/cli/tests/check")
    for area in ("apps/cli/tests/chekc", "apps/cli/tests/check/deep", "apps/api/src"):
        with pytest.raises(proof_tests.RefusedError, match="unknown area"):
            proof_tests.check_areas(tmp_path, area)


def test_a_quiet_call_speaks_up_with_its_last_line_before_it_ends() -> None:
    said: list[str] = []
    code = "import time; print('starting test_slow', flush=True); time.sleep(3)"

    status = proof_tests.run_group(
        [sys.executable, "-c", code], said.append, quiet=1, tick=0.2
    )

    assert status == 0
    assert said
    assert "quiet for" in said[0]
    assert "starting test_slow" in said[0]


def tracked_repo(root: Path, files: dict[str, str]) -> None:
    git(root, "init", "-q")
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    git(root, "add", "-A")
    (root / "apps/cli").mkdir(parents=True, exist_ok=True)


def test_a_failing_group_fails_the_proof_and_the_others_still_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tracked_repo(
        tmp_path,
        {"stack/e2e/test_demo.py": "x\n", "apps/cli/tests/a_test.py": "x\n"},
    )
    calls: list[list[str]] = []

    def fake(
        command: list[str],
        say: Callable[[str], None],
        quiet: float = 0,
        tick: float = 0,
        skipped: list[str] | None = None,
    ) -> int:
        calls.append(command)
        return 1 if "stack/e2e/test_demo.py" in command else 0

    monkeypatch.setattr(proof_tests, "run_group", fake)
    monkeypatch.chdir(tmp_path)

    files = ["stack/e2e/test_demo.py", "apps/cli/tests/a_test.py"]
    status = proof_tests.main(["--workers", "6", *files])

    assert status == 1
    assert [run[run.index("-n") + 1] for run in calls] == ["6", "6"]
    assert "stack/e2e: exit 1" in capsys.readouterr().out


def test_nothing_named_and_no_area_is_refused_before_anything_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tracked_repo(tmp_path, {"README.md": "x\n"})
    monkeypatch.chdir(tmp_path)

    assert proof_tests.main([]) == 2
    assert "no test file named" in capsys.readouterr().err


def test_an_area_with_no_security_test_and_no_file_is_an_empty_run_and_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tracked_repo(tmp_path, {"README.md": "x\n"})
    monkeypatch.chdir(tmp_path)

    assert proof_tests.main(["--areas", "apps/cli"]) == 2
    assert "no test file named" in capsys.readouterr().err


@pytest.mark.parametrize(
    "named",
    [
        "docs/agents/checking.md",
        "apps/cli/tests/missing_test.py",
        "apps/cli/tests/notes.txt",
        "apps/api/src/plain.ts",
        "apps/site/src/pages/test_page.py",
    ],
)
def test_a_name_a_proof_cannot_run_is_refused_not_dropped(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    named: str,
) -> None:
    tracked_repo(
        tmp_path,
        {
            "docs/agents/checking.md": "x\n",
            "apps/cli/tests/notes.txt": "x\n",
            "apps/api/src/plain.ts": "x\n",
            "apps/site/src/pages/test_page.py": "x\n",
            "apps/cli/tests/ok_test.py": "x\n",
        },
    )
    ran: list[list[str]] = []
    monkeypatch.setattr(
        proof_tests, "run_group", lambda command, *_, **__: ran.append(command) or 0
    )
    monkeypatch.chdir(tmp_path)

    assert proof_tests.main(["apps/cli/tests/ok_test.py", named]) == 2
    assert named in capsys.readouterr().err
    assert ran == []


def test_an_unknown_area_is_refused_and_not_matched_to_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tracked_repo(tmp_path, {"apps/cli/tests/ok_test.py": "x\n"})
    monkeypatch.chdir(tmp_path)

    assert (
        proof_tests.main(["--areas", "apps/cli,apps/clu", "apps/cli/tests/ok_test.py"])
        == 2
    )
    error = capsys.readouterr().err
    assert "unknown area apps/clu" in error
    assert "apps/cli" in error


def test_a_skipped_test_is_reported_and_fails_the_proof(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    tracked_repo(tmp_path, {"apps/cli/tests/ok_test.py": "x\n"})
    monkeypatch.chdir(tmp_path)
    code = (
        "print('apps/cli/tests/ok_test.py::test_a PASSED [ 50%]');"
        "print('apps/cli/tests/ok_test.py::test_b SKIPPED (needs docker) [100%]')"
    )
    monkeypatch.setattr(
        proof_tests, "command_of", lambda *_: [sys.executable, "-c", code]
    )

    status = proof_tests.main(["apps/cli/tests/ok_test.py"])

    output = capsys.readouterr().out
    assert status == 1
    assert "1 skipped; a skipped test is a failed test" in output
    assert "test_b SKIPPED" in output


def test_run_group_collects_skipped_lines_and_a_vitest_summary() -> None:
    skipped: list[str] = []
    code = (
        "print('a/b.py::t PASSED');print('x::t SKIPPED [1%]');"
        "print(' Tests  2 skipped | 3 passed (5)')"
    )

    status = proof_tests.run_group(
        [sys.executable, "-c", code], lambda _: None, skipped=skipped
    )

    assert status == 0
    assert len(skipped) == 2


def test_a_test_id_that_contains_the_word_skipped_is_not_a_skip() -> None:
    skipped: list[str] = []
    code = (
        "print('a/b.py::t[x::y SKIPPED (no docker) [ 60%]] PASSED [ 91%]');"
        "print('a/b.py::t2 SKIPPED [ 92%]');"
        "print('a/b.py::t3 SKIPPED (why not) [ 93%]')"
    )

    proof_tests.run_group([sys.executable, "-c", code], lambda _: None, skipped=skipped)

    assert [line.split()[0] for line in skipped] == ["a/b.py::t2", "a/b.py::t3"]


def test_a_skip_under_xdist_is_found() -> None:
    skipped: list[str] = []
    code = (
        "print('[gw0] [ 50%] PASSED a/b.py::t1');"
        "print('[gw1] [ 60%] SKIPPED a/b.py::t2');"
        "print('[gw1] SKIPPED a/b.py::t3[PASSED x]')"
    )

    proof_tests.run_group([sys.executable, "-c", code], lambda _: None, skipped=skipped)

    assert [line.split("::")[0].split()[-1] for line in skipped] == ["a/b.py", "a/b.py"]


@pytest.mark.parametrize("named_status", [0, 1])
def test_the_named_files_run_first_and_a_failure_there_stops_the_proof(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    named_status: int,
) -> None:
    named = "apps/cli/tests/z_test.py"
    security = "apps/cli/tests/a_security_test.py"
    tracked_repo(tmp_path, {named: "x\n", security: "x\n"})
    calls: list[list[str]] = []

    def fake(command: list[str], *_: object, **__: object) -> int:
        calls.append(command)
        return named_status if named in command else 0

    monkeypatch.setattr(proof_tests, "run_group", fake)
    monkeypatch.chdir(tmp_path)

    status = proof_tests.main(["--areas", "apps/cli", named])

    ran = [[part for part in call if part.endswith("_test.py")] for call in calls]
    assert status == named_status
    assert ran == ([[named]] if named_status else [[named], [security]])
    stopped = "stopped before the 1 security test files" in capsys.readouterr().out
    assert stopped == bool(named_status)
