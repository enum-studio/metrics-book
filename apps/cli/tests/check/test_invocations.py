import subprocess
import sys
from pathlib import Path

import pytest
from cli_support import argv

from metrics_book.checks.builtin import TEST_REPORTER
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.tools import CONFIG

CLI_FILE = "apps/cli/src/metrics_book/cli.py"
RUNNER_FILE = "stack/runner/src/job.py"


@pytest.fixture(autouse=True)
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Two Python packages and one Node package, under a root with its own manifests."""
    for suite in ("CLI", "API", "CLI_AGENT_EVALS"):
        monkeypatch.delenv(f"MB_TEST_WORKERS_{suite}", raising=False)
    manifests = ["pyproject.toml", "package.json", "apps/api/package.json"]
    for manifest in [
        *manifests,
        "apps/cli/pyproject.toml",
        "stack/runner/pyproject.toml",
    ]:
        (tmp_path / manifest).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / manifest).write_text("")
    (tmp_path / "pnpm-workspace.yaml").write_text("packages: [apps/api]\n")
    monkeypatch.chdir(tmp_path)


def commands(paths: list[str], *, all: bool = False) -> dict[str, list[str]]:
    changed = [Path(path) for path in paths]
    for path in changed:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    return {
        invocation.name: list(invocation.argv)
        for check in checks_for(changed, all=all)
        for invocation in invocations(check, changed)
    }


def test_file_checks_get_the_changed_files_they_apply_to() -> None:
    composed = commands([CLI_FILE, RUNNER_FILE, "docs/note.yml"])

    assert composed["ruff_check"][-2:] == [CLI_FILE, RUNNER_FILE]
    assert composed["ruff_format"][-2:] == [CLI_FILE, RUNNER_FILE]
    assert composed["yamllint"][-1] == "docs/note.yml"


def test_the_python_tools_run_from_mbs_own_environment_with_its_own_configs() -> None:
    Path("transform").mkdir()
    Path("transform/dbt_project.yml").write_text("name: acme\n")
    composed = commands([CLI_FILE, "docs/note.yml", "transform/models/orders.sql"])
    # Project modules must never shadow the host tools or their imports.
    python = sys.executable

    assert composed["ruff_check"] == argv(
        f"{python} -I -m ruff check --no-cache "
        f"--config {CONFIG}/ruff_config.toml -- {CLI_FILE}"
    )
    assert composed["ruff_format"] == argv(
        f"{python} -I -m ruff format --no-cache "
        f"--config {CONFIG}/ruff_config.toml --check -- {CLI_FILE}"
    )
    assert composed["yamllint"] == argv(
        f"{python} -I -m yamllint --config-file {CONFIG}/yamllint.yml -- docs/note.yml"
    )
    assert composed["sqlfmt"] == argv(
        f"{python} -I -m metrics_book.dbt_rules.format --check -- "
        "transform/models/orders.sql"
    )
    assert composed["sqlfluff_lint"] == argv(
        f"{python} -I -m metrics_book.dbt_rules.lint --format-check "
        f"--config {CONFIG}/sqlfluff.cfg --dialect duckdb -- "
        "transform/models/orders.sql"
    )


def test_package_checks_run_once_for_each_package_touched() -> None:
    composed = commands([CLI_FILE, "apps/cli/tests/test_cli.py", RUNNER_FILE])

    assert composed["pytest apps/cli"] == argv(
        "uv run --frozen pytest -q -n 8 --dist loadgroup "
        "--ignore=apps/cli/tests/agent_evals apps/cli"
    )
    assert composed["pytest stack/runner"][-1] == "stack/runner"
    # Concurrent mypy runs never share a cache.
    assert composed["mypy apps/cli"] == argv(
        "uv run --frozen mypy --strict --cache-dir apps/cli/.mypy_cache apps/cli/src"
    )
    assert composed["mypy stack/runner"][-3:] == [
        "--cache-dir",
        "stack/runner/.mypy_cache",
        "stack/runner/src",
    ]
    assert [name for name in composed if name.startswith("pytest")] == [
        "pytest apps/cli",
        "pytest stack/runner",
        "pytest_agent_evals",
    ]


def test_a_python_file_outside_any_package_has_no_package_checks() -> None:
    composed = commands(["scripts/seed.py"])

    assert "ruff_check" in composed
    assert not [name for name in composed if name.startswith(("pytest", "mypy"))]


def test_changing_a_pyproject_runs_the_packages_tests_and_not_ruff() -> None:
    assert set(commands(["apps/cli/pyproject.toml"])) == {
        "pytest apps/cli",
        "pytest_agent_evals",
    }


def test_typescript_package_checks_run_in_the_package() -> None:
    composed = commands(["apps/api/src/server.ts"])

    assert composed["tsc apps/api"] == argv("pnpm --dir apps/api exec tsc --noEmit")
    assert composed["vitest apps/api"] == [
        *argv("pnpm --dir apps/api exec vitest run --maxWorkers 8"),
        "--reporter=default",
        f"--reporter={TEST_REPORTER}",
    ]
    assert composed["prettier_check"] == argv(
        "pnpm exec prettier --check -- apps/api/src/server.ts"
    )


def test_scanners_run_once_with_the_arguments_they_are_registered_with() -> None:
    composed = commands(
        [".github/workflows/ci.yml", "pnpm-lock.yaml", "uv.lock"], all=True
    )

    assert composed["zizmor"] == [
        "zizmor",
        "--config",
        str(CONFIG / "zizmor.yml"),
        "--strict-collection",
        "--no-ignores",
        "--",
        ".github/workflows/ci.yml",
    ]
    assert composed["osv_scanner"] == argv(
        f"osv-scanner scan source --config {CONFIG}/osv_scanner.toml "
        "-- pnpm-lock.yaml uv.lock"
    )
    assert composed["gitleaks_history"][:2] == ["gitleaks", "git"]


def test_the_typescript_tools_apply_only_where_a_package_json_is_at_the_root() -> None:
    Path("package.json").unlink()

    composed = commands(
        ["apps/api/src/server.ts", "docs/note.yml", "apps/api/package.json"]
    )

    assert set(composed) == {"yamllint"}


def test_apps_cli_tests_split_exactly_between_two_pytest_checks(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all")
    composed = commands(["apps/cli/pyproject.toml"], all=True)
    rest, evals = composed["pytest apps/cli"], composed["pytest_agent_evals"]

    assert evals == argv(
        "uv run --frozen pytest -q -n 8 --dist loadgroup apps/cli/tests/agent_evals"
    )
    assert rest[-2:] == ["--ignore=apps/cli/tests/agent_evals", "apps/cli"]
    for name, tests in (
        ("a/test_one.py", "def test_one(): ...\n"),
        ("agent_evals/test_two.py", "def test_two(): ...\n"),
        ("agent_evals/deeper/test_three.py", "def test_three(): ...\n"),
        ("b/test_four.py", "def test_four(): ...\n"),
    ):
        path = Path("apps/cli/tests") / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(tests)

    def collected(command: list[str]) -> set[str]:
        options = [
            token
            for token in command[command.index("pytest") + 1 :]
            if token.startswith("--ignore") or token.startswith("apps/")
        ]
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                "--collect-only",
                "-q",
                "-p",
                "no:cacheprovider",
                *options,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        return {line for line in result.stdout.splitlines() if "::" in line}

    first, second = collected(rest), collected(evals)
    assert first.isdisjoint(second)
    assert first | second == {
        f"tests/{name}::{test}"
        for name, test in (
            ("a/test_one.py", "test_one"),
            ("agent_evals/test_two.py", "test_two"),
            ("agent_evals/deeper/test_three.py", "test_three"),
            ("b/test_four.py", "test_four"),
        )
    }
    assert {line.split("/")[1] for line in second} == {"agent_evals"}


def test_a_change_under_agent_evals_leaves_the_rest_of_apps_cli_unplanned() -> None:
    composed = commands(["apps/cli/tests/agent_evals/test_grading.py"])

    assert [name for name in composed if name.startswith("pytest")] == [
        "pytest_agent_evals"
    ]


@pytest.mark.parametrize(
    "changed",
    [
        "apps/cli/tests/agent_evals/grader_support.py",
        "apps/cli/tests/agent_evals/verdict_security_test.py",
    ],
)
def test_an_agent_evals_file_read_outside_the_folder_plans_the_rest_of_apps_cli(
    changed: str,
) -> None:
    composed = commands([changed])

    assert {"pytest apps/cli", "pytest_agent_evals"} <= set(composed)
