from pathlib import Path

import pytest
from cli_support import Repository, rotation_cases


def test_rotation_coverage_order_and_seed(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION_SEED", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION_BASE", raising=False)
    with pytest.raises(ValueError, match="unique case names"):
        rotation_cases(["a", "a"], 1, ["input"], root=repository.root)
    cases = ["e", "c", "a", "d", "b"]
    rows = rotation_cases(cases, 2, ["input"], root=repository.root)
    assert [row.values[0] for row in rows] == ["c", "d"]
    seen: set[object] = set()
    for seed in range(7, 10):
        monkeypatch.setenv("MB_TEST_ROTATION_SEED", str(seed))
        rows = rotation_cases(cases, 2, ["input"], root=repository.root)
        assert rows == rotation_cases(
            list(reversed(cases)), 2, ["input"], root=repository.root
        )
        assert all(f"MB_TEST_ROTATION_SEED={seed}" in str(row.id) for row in rows)
        seen.update(row.values[0] for row in rows)
    assert seen == set(cases)
    assert "MB_TEST_ROTATION_SEED=9" in capsys.readouterr().out
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    rows = rotation_cases(cases, 2, ["input"], root=repository.root)
    assert [row.values[0] for row in rows] == sorted(cases)


@pytest.mark.parametrize("name", ["input/file", "input/new"])
def test_rotation_inputs_force_full(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    repository.write("input/file")
    repository.commit()
    repository.git("switch", "--quiet", "-c", "task")
    repository.write("input/file", "branch")
    repository.commit()
    monkeypatch.setenv("MB_TEST_ROTATION_SEED", "0")
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION_BASE", raising=False)
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 2
    base = repository.git("rev-parse", "HEAD").strip()
    monkeypatch.setenv("MB_TEST_ROTATION_BASE", base)
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 1
    repository.write(name, "changed")
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 2
    repository.commit()
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 2


def test_a_detached_run_at_a_main_merge_rotates_unless_it_landed_inputs(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    repository.write("input/file")
    repository.commit()
    monkeypatch.setenv("MB_TEST_ROTATION_SEED", "0")
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    monkeypatch.delenv("MB_TEST_ROTATION_BASE", raising=False)
    for name, full in (("other", False), ("input/file", True)):
        repository.git("switch", "--quiet", "--create", f"task-{full}")
        repository.write(name, f"task {full}")
        repository.commit()
        repository.git("switch", "--quiet", "main")
        repository.git("merge", "--quiet", "--no-ff", "--no-edit", f"task-{full}")
        rows = rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)
        assert len(rows) == 1
        repository.git("switch", "--quiet", "--detach")
        rows = rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)
        assert len(rows) == (2 if full else 1)
        repository.git("switch", "--quiet", "main")
    # One push lands the input merge and a later one; the gate names the SHA
    # its previous run tested, so the earlier landing still counts.
    tested = repository.git("rev-parse", "HEAD~1").strip()
    repository.git("switch", "--quiet", "--create", "late")
    repository.write("other", "late")
    repository.commit()
    repository.git("switch", "--quiet", "main")
    repository.git("merge", "--quiet", "--no-ff", "--no-edit", "late")
    repository.git("switch", "--quiet", "--detach")
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 1
    repository.git("update-ref", "refs/worktree/changes-base", tested)
    assert len(rotation_cases(["b", "a"], 1, ["input/**"], root=repository.root)) == 2


def test_release_family_inventory(repo_root: Path) -> None:
    import re
    import subprocess

    paths = subprocess.check_output(
        ["git", "ls-files", "*.py", "*.ts", "*.tsx"], cwd=repo_root, text=True
    ).splitlines()
    excluded = {
        "test_rotation_support.py",
        "test_rotation.py",
        "test-rotation.ts",
        "test-rotation.test.ts",
    }
    pattern = r"\b(?:rotation_cases|rotationCases|full_test|warning_sweep_mode)\s*\("
    assert {
        path: len(re.findall(pattern, (repo_root / path).read_text()))
        for path in paths
        if (repo_root / path).name not in excluded
        and re.search(pattern, (repo_root / path).read_text())
    } == {
        "apps/cli/tests/agent_first/test_git_environment.py": 2,
        "apps/api/src/services/connection-recovery.test.ts": 1,
        "apps/api/src/services/metric-values.test.ts": 1,
        "apps/api/src/services/query.test.ts": 2,
        "apps/cli/tests/agent_evals/captured_sql_security_test.py": 2,
        "apps/cli/tests/agent_evals/test_wholesale_task.py": 1,
        "stack/runner/tests/warehouses/anfra_serving_security_test.py": 1,
        "stack/e2e/test_semantic_filters.py": 1,
        "stack/e2e/conftest.py": 1,
        "stack/e2e/test_anfra_upgrade.py": 1,
        "stack/e2e/test_warning_sweep_mode.py": 3,
        "stack/e2e/warning_sweep.py": 1,
    }
