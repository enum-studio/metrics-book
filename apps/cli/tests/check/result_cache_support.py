"""What the result cache's tests share: a repository, a store and a green run."""

from collections.abc import Sequence
from pathlib import Path

from cli_support import Repository

from metrics_book.checks.registry import Invocation
from metrics_book.checks.result_cache import CachePlan, plan_cache
from metrics_book.checks.runner import CheckResult, TestCounts

STAGE = "test_images"
SECURITY_SHARD = "pytest stack/runner: serving"
PYTEST = ("uv", "run", "--frozen", "pytest", "-q", "-n", "4", "--dist", "loadgroup")

# One file in each kind of place a check can read from.
INPUTS = (
    "README.md",
    "uv.lock",
    "pnpm-lock.yaml",
    "pyproject.toml",
    "conftest.py",
    "apps/cli/pyproject.toml",
    "apps/cli/src/metrics_book/checks/result_cache.py",
    "apps/api/package.json",
    "apps/api/drizzle/0115_kit_preview_args.sql",
    "stack/testkit/src/testkit/__init__.py",
    "stack/runner/src/metrics_book_runner/restore.py",
    "stack/runner/tests/warehouses/served_generation_security_test.py",
    "templates/ecommerce/template.yml",
    "docs/decisions/runner.md",
    ".semgrep/rules/one.yml",
)


def repository_with_inputs(repository: Repository) -> Repository:
    for each in INPUTS:
        repository.write(each, f"{each}\n")
    repository.commit("inputs")
    return repository


def invocation(name: str = "check_a", *argv: str, **environment: str) -> Invocation:
    return Invocation(name, "python", argv or ("true",), environment=dict(environment))


def pytest_invocation(name: str = SECURITY_SHARD) -> Invocation:
    return Invocation(
        name, "python", (*PYTEST, "stack/runner/tests/warehouses"), junit_xml="x.xml"
    )


def plan(
    root: Path,
    store: Path,
    planned: Sequence[Invocation],
    *,
    requested: frozenset[str] = frozenset(),
    evidence: frozenset[str] = frozenset(),
) -> CachePlan:
    return plan_cache(
        root,
        planned,
        unplanned=None,
        conventions_evidence=evidence,
        requested=requested,
        stage=STAGE,
        directory=store,
    )


def green(
    name: str, *, counts: TestCounts | None = None, **fields: object
) -> CheckResult:
    return CheckResult(
        **{  # type: ignore[arg-type]
            "name": name,
            "area": "python",
            "passed": True,
            "duration_ms": 1234,
            "output_tail": "",
            "exit_code": 0,
            "test_counts": counts,
            "junit_xml": "x.xml" if counts is not None else None,
            **fields,
        }
    )


def passing_tests(total: int = 5) -> TestCounts:
    return TestCounts(total, total, 0, 0, 0)


def run_green(
    root: Path,
    store: Path,
    planned: Sequence[Invocation],
    run_id: str = "run-1",
) -> CachePlan:
    """Plan, run every check to a green pass, and let the plan store it."""
    first = plan(root, store, planned)
    results = [
        green(each.name, counts=passing_tests() if each.junit_xml else None)
        for each in planned
    ]
    first.finish(planned, results, run_id, root)
    return first
