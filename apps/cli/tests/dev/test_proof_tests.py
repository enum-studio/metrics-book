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


def test_a_failing_group_fails_the_proof_and_the_others_still_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    calls: list[list[str]] = []

    def fake(
        command: list[str],
        say: Callable[[str], None],
        quiet: float = 0,
        tick: float = 0,
    ) -> int:
        calls.append(command)
        return 1 if "stack/e2e/test_demo.py" in command else 0

    monkeypatch.setattr(proof_tests, "run_group", fake)
    monkeypatch.chdir(tmp_path)

    status = proof_tests.main(["stack/e2e/test_demo.py", "apps/cli/tests/a.py"])

    assert status == 1
    assert len(calls) == 2
    assert "stack/e2e: exit 1" in capsys.readouterr().out


def test_nothing_named_and_no_area_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.chdir(tmp_path)

    assert proof_tests.main([]) == 2
    assert "no test file named" in capsys.readouterr().err
