"""Heavy proof selection uses real repository changes and suite inputs."""

import ast
import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks import e2e_proofs, registry
from metrics_book.checks.changes import all_files
from metrics_book.checks.e2e_proofs import PROOFS, proof_decisions, proof_invocation
from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import run_checks, subprocess_runner
from metrics_book.checks.shards import base_name
from metrics_book.cli import app

END_TO_END_CHECK = Invocation(
    "e2e no_stack", "stack", ("uv", "run", "--frozen", "pytest", "-q", "stack/e2e")
)

ROOT = Path(__file__).resolve().parents[4]


def test_unchanged_diff_excludes_upgrades() -> None:
    decisions = proof_decisions([])
    invocation = proof_invocation(END_TO_END_CHECK, decisions)
    assert all(not entry["ran"] for entry in decisions.values())
    assert sum(arg.startswith("--ignore=") for arg in invocation.argv) == 3
    assert "MB_WARNING_SWEEP" not in invocation.environment


@pytest.mark.parametrize(
    ("path", "pin"),
    [
        ("stack/compose.yml", True),
        ("apps/cli/src/metrics_book/assets/compose.yml", True),
        ("examples/ecommerce/compose.yml", True),
        ("apps/api/src/services/query.ts", False),
        ("templates/ecommerce/semantic/datasets/ecommerce_sales.dataset.aml", False),
    ],
)
def test_changed_inputs_select_only_pin_comparisons(path: str, pin: bool) -> None:
    decisions = proof_decisions([Path(path)])
    assert "warning_sweep" not in decisions
    invocation = proof_invocation(END_TO_END_CHECK, decisions)
    assert "MB_WARNING_SWEEP" not in invocation.environment
    assert all(
        entry["ran"] is pin
        for name, entry in decisions.items()
        if name.startswith("test_anfra")
    )
    assert invocation.environment["MB_E2E_UPGRADES"] == ("full" if pin else "")


def test_trigger_lists_cover_suite_imports_and_literal_inputs() -> None:
    # Literal repository reads and local helper imports are executable inputs.
    # A new input must be declared before its suite can silently stop running.
    for proof, patterns in PROOFS.items():
        if proof.startswith("test_anfra"):
            assert patterns == e2e_proofs.ANFRA_INPUTS
            continue
        pending = [ROOT / "stack/e2e" / proof, ROOT / "stack/e2e/e2e_support.py"]
        seen: set[Path] = set()
        while pending:
            path = pending.pop()
            if path in seen:
                continue
            seen.add(path)
            assert any(
                path.relative_to(ROOT).full_match(pattern) for pattern in patterns
            ), path
            tree = ast.parse(path.read_text())
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.module:
                    helper = path.with_name(node.module + ".py")
                    if helper.is_file():
                        pending.append(helper)
                    if node.module.startswith("metrics_book"):
                        imported = ROOT / "apps/cli/src" / node.module.replace(".", "/")
                        source = (
                            imported.with_suffix(".py")
                            if imported.with_suffix(".py").is_file()
                            else imported / "__init__.py"
                        )
                        assert any(
                            source.relative_to(ROOT).full_match(pattern)
                            for pattern in patterns
                        ), source
                if isinstance(node, ast.Constant) and isinstance(node.value, str):
                    value = node.value
                    if (
                        value.startswith(("apps/", "stack/", "templates/", "docs/"))
                        and (ROOT / value).exists()
                    ):
                        inputs = (
                            [p for p in (ROOT / value).rglob("*") if p.is_file()]
                            if (ROOT / value).is_dir()
                            else [ROOT / value]
                        )
                        for source in inputs:
                            assert any(
                                source.relative_to(ROOT).full_match(pattern)
                                for pattern in patterns
                            ), source


def test_decisions_follow_merge_base_changes(tmp_path: Path) -> None:
    def git(*args: str) -> None:
        subprocess.run(
            ["git", "-C", str(tmp_path), *args], check=True, capture_output=True
        )

    git("init", "-b", "main")
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Start",
    )
    git("checkout", "-b", "task")
    path = tmp_path / "stack/compose.yml"
    path.parent.mkdir()
    path.write_text("changed\n")
    git("add", ".")
    from metrics_book.checks.changes import changed_files

    assert (
        proof_decisions(changed_files(tmp_path))["test_anfra_upgrade_contract.py"][
            "ran"
        ]
        is True
    )


def test_concurrent_proofs_receive_only_their_own_environment(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    import json
    import sys

    from typer import Exit

    from metrics_book.checks.registry import Invocation
    from metrics_book.checks.report import report
    from metrics_book.checks.runner import run_checks, subprocess_runner

    program = "import os; print(os.environ.get('MB_E2E_PROOF_TEST', 'absent'))"
    planned = [
        Invocation(
            str(i),
            "test",
            (sys.executable, "-c", program),
            environment={"MB_E2E_PROOF_TEST": str(i)},
        )
        for i in range(2)
    ]
    results = list(run_checks(planned, subprocess_runner, tmp_path, jobs=2))
    assert [entry.output_tail for entry in results] == ["0", "1"]
    clean = list(
        run_checks(
            [Invocation("clean", "test", (sys.executable, "-c", program))],
            subprocess_runner,
            tmp_path,
        )
    )
    assert clean[0].output_tail == "absent"
    decisions = proof_decisions([])
    with pytest.raises(Exit):
        report(
            "check",
            results,
            json_output=True,
            results_key="checks",
            code="check.run",
            nothing_to_do="",
            details={"triggered": decisions},
        )
    assert json.loads(capsys.readouterr().out)["triggered"] == decisions


def test_release_scripts_always_invoke_the_heavy_proofs() -> None:
    for script, entry in (
        ("release.py", "verify"),
        ("release_dry_run.py", "dry_run"),
    ):
        tree = ast.parse((ROOT / "apps/cli/scripts" / script).read_text())
        function = next(
            node
            for node in tree.body
            if isinstance(node, ast.FunctionDef) and node.name == entry
        )
        assert any(
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "verify_heavy_proofs"
            for node in ast.walk(function)
        )


@pytest.mark.parametrize("release", [False, True])
def test_release_rotation_reaches_every_suite_child(
    release: bool, repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(ROOT)
    monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
    if release:
        monkeypatch.setenv(
            "MB_TEST_ROTATION",
            e2e_proofs.release_proof_environment()["MB_TEST_ROTATION"],
        )
    paths = all_files(ROOT)
    planned = [
        i
        for c in registry.checks_for(paths, all=True)
        for i in registry.invocations(c, paths)
    ]
    planned = [i for i in planned if "pytest" in i.argv or "vitest" in i.argv]
    planned.append(
        proof_invocation(END_TO_END_CHECK, proof_decisions([], release=release))
    )
    _, planned = registry.test_image_stage(ROOT, planned)
    expected_suites = set(registry.SUITE_NAMES) | {"stack_tests", "vitest apps/web"}
    if not release:
        expected_suites.remove("pytest_agent_evals")
    # A sharded suite is planned as its shards.
    assert ("pytest_agent_evals" in {base_name(i.name) for i in planned}) is release
    assert expected_suites <= {base_name(i.name) for i in planned}
    # Probe the scheduler's real child environment without running nested suites.
    program = (
        "import os, sys; print(os.environ.get('MB_TEST_ROTATION', 'absent')); "
        "print('launcher diagnostic', file=sys.stderr)"
    )
    script = (
        "console.log(process.env.MB_TEST_ROTATION ?? 'absent'); "
        "console.error('launcher diagnostic')"
    )
    probes = [
        replace(
            i,
            argv=(*i.argv[: i.argv.index("vitest")], "node", "-e", script)
            if "vitest" in i.argv
            else (*i.argv[: i.argv.index("pytest")], "python", "-c", program),
            postprocess=None,
            after=frozenset(),
        )
        for i in planned
    ]
    results = list(run_checks(probes, subprocess_runner, ROOT, jobs=4))
    expected = "all" if release else "absent"
    # Launchers may report lock contention on stderr before the probe starts.
    assert all(
        r.passed and r.output_tail.splitlines().count(expected) == 1 for r in results
    )

    monkeypatch.chdir(repository.root)
    monkeypatch.setattr(registry, "_checks", [])
    registry.register(
        registry.Check("probe", "test", (sys.executable, "-c", program), lambda _: True)
    )
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    document = json.loads(result.stdout)
    assert result.exit_code == 0
    assert document["full_test_rotation"] is release
    assert document["checks"][0]["output_tail"].splitlines().count(expected) == 1


def test_release_still_selects_full_warning_sweep() -> None:
    settings = e2e_proofs.release_proof_environment()
    assert settings["MB_WARNING_SWEEP"] == "full"
    assert settings["MB_TEST_ROTATION"] == "all"
    decisions = proof_decisions([], release=True)
    assert all(entry["ran"] for entry in decisions.values())
    assert (
        proof_invocation(END_TO_END_CHECK, decisions).environment["MB_E2E_UPGRADES"]
        == "full"
    )


def test_anfra_comparison_requires_a_pin_change() -> None:
    for path in (
        "templates/ecommerce/semantic/metrics.aml",
        "stack/e2e/test_anfra_upgrade.py",
    ):
        decisions = proof_decisions([Path(path)])
        assert not decisions["test_anfra_upgrade_contract.py"]["ran"]
    assert "test_anfra_upgrade.py" not in PROOFS
    decisions = proof_decisions([Path("apps/cli/src/metrics_book/commands/upgrade.py")])
    assert decisions["test_upgrade_from_wheel.py"]["ran"]
    assert (
        proof_invocation(END_TO_END_CHECK, decisions).environment["MB_E2E_UPGRADES"]
        == ""
    )


def test_each_e2e_group_learns_every_group_of_the_final_plan() -> None:
    # A full warning sweep refuses a run without every part (recheck L3), so
    # each group hears which groups the run holds, after --only.
    groups = [
        Invocation(
            "e2e a", "stack", ("pytest",), environment={"MB_E2E_CHECK_GROUP": "a"}
        ),
        Invocation(
            "e2e c", "stack", ("pytest",), environment={"MB_E2E_CHECK_GROUP": "c"}
        ),
        Invocation("ruff", "lint", ("ruff",)),
    ]
    told = e2e_proofs.with_run_groups(groups)
    assert [dict(each.environment) for each in told] == [
        {"MB_E2E_CHECK_GROUP": "a", "MB_E2E_RUN_GROUPS": "a,c"},
        {"MB_E2E_CHECK_GROUP": "c", "MB_E2E_RUN_GROUPS": "a,c"},
        {},
    ]
