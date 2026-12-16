import json

import pytest
from cli_support import Repository
from typer.testing import CliRunner

from metrics_book.checks.registry import Check, register
from metrics_book.cli import app


@pytest.fixture
def named_plan(repository: Repository, isolated_registry: None) -> None:
    register(Check("chosen", "test", ("true",), lambda _: True))
    register(Check("omitted", "test", ("true",), lambda _: True))
    repository.write("docs/build/check-durations.json", '{"chosen": 10, "omitted": 10}')


@pytest.mark.parametrize("all_flag", [[], ["--all"]])
@pytest.mark.parametrize("dry_run", [False, True])
def test_only_filters_full_plan_and_json(
    named_plan: None, all_flag: list[str], dry_run: bool
) -> None:
    result = CliRunner().invoke(
        app,
        ["check", "--jobs", "1", "--only", "chosen", "--json", *all_flag]
        + (["--dry-run"] if dry_run else []),
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    key = "planned" if dry_run else "checks"
    assert [item["name"] for item in document[key]] == ["chosen"]
    assert document["added_for_dependencies"] == []
    assert document["duration_warnings"] == []


@pytest.mark.parametrize("name", ["chose", "zzzzzz"])
def test_only_unknown_name_refuses_with_suggestion(named_plan: None, name: str) -> None:
    result = CliRunner().invoke(app, ["check", "--jobs", "1", "--only", name, "--json"])
    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "check.unknown_name"
    assert refusal["field"] == "--only"
    assert refusal["value"] == name
    assert refusal["rule"] == "--only takes names from mb check --all --dry-run --json"
    assert refusal["suggestion"] == (
        "Use --only chosen"
        if name == "chose"
        else "List names with mb check --all --dry-run --json"
    )


def test_only_a_suite_name_selects_every_shard(named_plan: None) -> None:
    for shard in ("a", "b", "c", "d", "e"):
        register(Check(f"suite x: {shard}", "test", ("true",), lambda _: True))
    result = CliRunner().invoke(
        app, ["check", "--jobs", "1", "--only", "suite x", "--json", "--dry-run"]
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert [item["name"] for item in document["planned"]] == [
        f"suite x: {shard}" for shard in "abcde"
    ]
    assert document["added_for_dependencies"] == []
    assert document["expanded_suites"] == {
        "suite x": [f"suite x: {shard}" for shard in "abcde"]
    }


def test_only_unknown_suite_suggests_quoted_shard_names(named_plan: None) -> None:
    for shard in ("a", "b", "c", "d", "e"):
        register(Check(f"suite x: {shard}", "test", ("true",), lambda _: True))
    result = CliRunner().invoke(
        app, ["check", "--jobs", "1", "--only", "suite y: a", "--json"]
    )
    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "check.unknown_name"
    assert "--only 'suite x: a'" in refusal["suggestion"]
    assert refusal["suggestion"].count("--only") == 5


@pytest.mark.parametrize("release", [False, True])
def test_only_names_a_release_only_check(
    named_plan: None, monkeypatch: pytest.MonkeyPatch, release: bool
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all" if release else "")
    register(
        Check(
            "pytest_agent_evals",
            "test",
            ("uv", "run", "pytest", "apps/cli/tests/agent_evals"),
            lambda _: True,
        )
    )
    result = CliRunner().invoke(
        app,
        ["check", "--jobs", "1", "--only", "pytest_agent_evals", "--dry-run", "--json"],
    )
    document = json.loads(result.stdout)
    if release:
        assert result.exit_code == 0, result.output
        assert [item["name"] for item in document["planned"]] == ["pytest_agent_evals"]
    else:
        assert result.exit_code == 1, result.output
        [refusal] = document["refusals"]
        assert (refusal["code"], refusal["field"], refusal["value"]) == (
            "check.release_only",
            "--only",
            "pytest_agent_evals",
        )
        assert refusal["suggestion"] == (
            "MB_TEST_ROTATION=all mb check --only pytest_agent_evals"
        )


@pytest.mark.parametrize("flag", ["--area", "--staged", "--no-docker", "--no-tests"])
def test_only_conflicting_modes_are_usage_errors(named_plan: None, flag: str) -> None:
    result = CliRunner().invoke(
        app, ["check", "--jobs", "1", "--only", "chosen", flag, "--json"]
    )
    assert result.exit_code == 2, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "--only"
    assert flag in refusal["suggestion"]


def test_only_keeps_image_dependency_and_accepts_repeated_names(
    named_plan: None, repository: Repository
) -> None:
    register(
        Check(
            "pytest apps/cli",
            "cli",
            ("uv", "run", "pytest", "apps/cli"),
            lambda _: True,
        )
    )
    for folder in ("stack/runner", "apps/api", "stack/agent_evals"):
        repository.write(f"{folder}/Dockerfile", "FROM scratch\n")
        repository.write(f"{folder}/Dockerfile.dockerignore", "*\n")
    result = CliRunner().invoke(
        app,
        [
            "check",
            "--jobs",
            "1",
            "--only",
            "pytest apps/cli",
            "--only",
            "chosen",
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.output
    document = json.loads(result.stdout)
    assert {item["name"] for item in document["planned"]} == {
        "test_images",
        "pytest apps/cli",
        "chosen",
    }
    assert document["added_for_dependencies"] == ["test_images"]
