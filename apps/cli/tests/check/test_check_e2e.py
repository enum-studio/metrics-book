"""mb check --e2e adds the end-to-end test, in the core's checkout only."""

import json
import math
import runpy
from pathlib import Path

import pytest
from cli_support import FakeRunner, Repository
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import check as check_command


@pytest.fixture(autouse=True)
def fake_in_place(fake_runner: FakeRunner, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(check_command, "runner", fake_runner)
    # A release run sets MB_E2E_UPGRADES=full for every suite it starts, which
    # turns on every proof; a test that wants that sets it itself.
    monkeypatch.delenv("MB_E2E_UPGRADES", raising=False)


@pytest.fixture
def core(repository: Repository) -> Repository:
    """A repository with the core's end-to-end folder."""
    repository.write("stack/e2e/test_end_to_end.py", "x = 1\n")
    core = Path(__file__).resolve().parents[4]
    # The selection and the compose files its groups name for their stacks.
    for path in (
        "stack/e2e/e2e_selection.py",
        "examples/ecommerce/compose.yml",
        "stack/compose.yml",
        "apps/api/test/compose.yml",
    ):
        repository.write(path, (core / path).read_text())
    repository.commit("the end-to-end test")
    return repository


def test_e2e_runs_the_end_to_end_test_from_the_repository_root(
    core: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--e2e", "--json"])

    by_name = {entry["name"]: entry for entry in json.loads(result.stdout)["checks"]}
    assert (result.exit_code, by_name["e2e main_duckdb"]["area"]) == (0, "stack")
    assert by_name["e2e anfra_upgrade_duckdb"]["area"] == "stack"
    calls = [call for call in fake_runner.calls if "stack/e2e" in call]
    # One call a group of the selection, less the groups whose proof is not due.
    selection = runpy.run_path(str(core.root / "stack/e2e/e2e_selection.py"))
    not_due = {
        name.removesuffix(".py")
        for name, entry in json.loads(result.stdout)["triggered"].items()
        if not entry["ran"]
    }
    assert sorted(call[call.index("--e2e-group") + 1] for call in calls) == sorted(
        selection["GROUP_SECONDS"].keys() - not_due
    )
    assert "test_upgrade_from_wheel" in not_due
    assert {arg for arg in calls[0] if arg.startswith("--ignore=")} == {
        "--ignore=stack/e2e/test_anfra_upgrade_contract.py",
        "--ignore=stack/e2e/test_anfra_grouped_upgrade_contract.py",
        "--ignore=stack/e2e/test_upgrade_from_wheel.py",
    }
    assert all(
        not entry["ran"] for entry in json.loads(result.stdout)["triggered"].values()
    )
    assert fake_runner.directories[fake_runner.calls.index(calls[0])] == core.root


def test_all_without_e2e_leaves_the_end_to_end_test_out(
    core: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--all", "--json"])

    names = {entry["name"] for entry in json.loads(result.stdout)["checks"]}
    assert fake_runner.calls
    assert (
        any(name.startswith("e2e ") for name in names),
        any(call[-1] == "stack/e2e" for call in fake_runner.calls),
    ) == (False, False)


def test_e2e_outside_the_core_says_so_and_runs_nothing(
    repository: Repository, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--e2e", "--json"])

    refusal = json.loads(result.stdout)["refusals"][0]
    assert (result.exit_code, refusal["code"], fake_runner.calls) == (
        2,
        "check.e2e_unavailable",
        [],
    )
    assert "only the Metrics Book core's checkout has" in refusal["rule"]


def test_each_e2e_bucket_has_its_own_deadline_and_workers(
    repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import runpy

    from metrics_book.checks.e2e_proofs import e2e_checks, proof_decisions

    monkeypatch.chdir(repo_root)
    monkeypatch.setenv("MB_TEST_WORKERS_E2E", "3")
    monkeypatch.setenv("MB_E2E_UPGRADES", "full")
    # A release plans every group; a full run keeps FULL_RUN_GROUPS.
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    result = CliRunner().invoke(app, ["check", "--all", "--e2e", "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    selection = runpy.run_path(str(repo_root / "stack/e2e/e2e_selection.py"))
    groups = selection["GROUP_SECONDS"]
    cases = selection["OWN_CASE_COUNTS"]["test_own_source"]
    planned = {
        entry["name"].removeprefix("e2e "): entry
        for entry in json.loads(result.stdout)["planned"]
        if entry["name"].startswith("e2e ")
    }
    assert planned.keys() == groups.keys()
    for group, entry in planned.items():
        workers = 3 if group in {"test_own_source", "no_stack"} else 1
        assert entry["weight"] == workers
        assert entry["deadline_seconds"] == 1800
        assert entry["expected_seconds"] == (
            math.ceil(cases / workers) * groups[group]
            if group == "test_own_source"
            else groups[group]
        )
        assert entry["argv"][entry["argv"].index("-n") + 1] == str(workers)
        assert entry["argv"][entry["argv"].index("--e2e-group") + 1] == group
    checks, _ = e2e_checks(repo_root, proof_decisions([], release=True), 8)
    assert len({check.environment["MB_E2E_RUN_ID"] for check in checks}) == 1
    assert {
        check.environment["MB_E2E_CHECK_GROUP"] for check in checks
    } == groups.keys()
    monkeypatch.setenv("MB_E2E_UPGRADES", "")
    for group in ("main_duckdb", "anfra_upgrade_duckdb", "test_upgrade_from_wheel"):
        only = CliRunner().invoke(
            app, ["check", "--only", f"e2e {group}", "--dry-run", "--json"]
        )
        assert only.exit_code == 0, only.output
        if group == "test_upgrade_from_wheel":
            decision = json.loads(only.stdout)["triggered"][group + ".py"]
            assert decision["selected_by"] == "--only"
        assert [entry["name"] for entry in json.loads(only.stdout)["planned"]] == [
            f"e2e {group}"
        ]


@pytest.mark.parametrize("release", [False, True])
def test_anfra_e2e_group_runs_with_or_without_the_historical_engine(
    repo_root: Path, release: bool
) -> None:
    from metrics_book.checks.e2e_proofs import e2e_checks, proof_decisions

    checks, expected = e2e_checks(repo_root, proof_decisions([], release=release), 8)
    name = "e2e anfra_upgrade_duckdb"
    (upgrade,) = [check for check in checks if check.name == name]
    assert upgrade.argv[upgrade.argv.index("--e2e-group") + 1] == "anfra_upgrade_duckdb"
    assert upgrade.environment["MB_E2E_UPGRADES"] == ("full" if release else "")
    assert upgrade.weight == 1
    assert upgrade.deadline_seconds == 1800
    assert expected[name] == 954


def test_e2e_ranking_uses_expected_seconds() -> None:
    from metrics_book.checks.registry import Invocation
    from metrics_book.checks.runner import _start_rank

    entries = [
        (0, Invocation("e2e small", "stack", ())),
        (1, Invocation("e2e large", "stack", ())),
        (2, Invocation("ordinary", "stack", ())),
    ]
    expected = {"e2e small": 200.0, "e2e large": 800.0, "ordinary": 400.0}
    assert [
        entry[1].name
        for entry in sorted(entries, key=lambda e: _start_rank(expected, e))
    ] == ["e2e large", "ordinary", "e2e small"]
    small = (0, Invocation("e2e", "stack", ()))
    heavy = (1, Invocation("ordinary", "stack", (), weight=2))
    assert _start_rank(None, small) > _start_rank(None, heavy)


def test_e2e_plan_reads_the_checked_root(core: Repository) -> None:
    core.write(
        "stack/e2e/e2e_selection.py",
        "GROUP_SECONDS = {'branch_group': 321}\nOWN_CASE_MODULES = ()\n"
        "GROUP_STACKS = {'branch_group': None}\n"
        "FULL_RUN_GROUPS = frozenset({'branch_group'})\n",
    )
    result = CliRunner().invoke(app, ["check", "--all", "--e2e", "--dry-run", "--json"])
    assert result.exit_code == 0, result.output
    groups = [
        p for p in json.loads(result.stdout)["planned"] if p["name"].startswith("e2e ")
    ]
    assert [(p["name"], p["expected_seconds"]) for p in groups] == [
        ("e2e branch_group", 321)
    ]


def test_selecting_wheel_proof_does_not_force_full_upgrades() -> None:
    from metrics_book.checks.e2e_proofs import proof_decisions, proof_invocation
    from metrics_book.checks.registry import Invocation

    decisions = proof_decisions([])
    decisions["test_upgrade_from_wheel.py"]["ran"] = True
    invocation = proof_invocation(
        Invocation("e2e test_upgrade_from_wheel", "stack", ()), decisions
    )
    assert invocation.environment["MB_E2E_UPGRADES"] == ""


@pytest.mark.parametrize("workers", [3, 8])
def test_parallel_group_estimates(
    workers: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    import runpy

    from metrics_book.checks.e2e_proofs import e2e_checks

    monkeypatch.setenv("MB_TEST_WORKERS_E2E", str(workers))
    root = Path(__file__).resolve().parents[4]
    selection = runpy.run_path(str(root / "stack/e2e/e2e_selection.py"))
    _, expected = e2e_checks(root, {}, 16)
    planned = selection["GROUP_SECONDS"]
    cases = selection["OWN_CASE_COUNTS"]["test_own_source"]
    assert expected["e2e no_stack"] == planned["no_stack"]
    assert expected["e2e test_own_source"] == (
        math.ceil(cases / workers) * planned["test_own_source"]
    )


def test_only_reports_an_explicit_proof_selection(core: Repository) -> None:
    result = CliRunner().invoke(
        app, ["check", "--only", "e2e test_upgrade_from_wheel", "--dry-run", "--json"]
    )
    assert result.exit_code == 0, result.output
    decision = json.loads(result.stdout)["triggered"]["test_upgrade_from_wheel.py"]
    assert decision == {"ran": True, "paths": [], "selected_by": "--only"}
