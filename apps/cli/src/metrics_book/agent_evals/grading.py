import ast
import ctypes
import filecmp
import json
import os
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
from collections.abc import Sequence
from configparser import Error as ConfigError
from dataclasses import replace
from pathlib import Path
from typing import Any

import yaml

from metrics_book.agent_evals.docker import EvalInfrastructureError
from metrics_book.agent_evals.offline_packages import verify_mirrors
from metrics_book.agent_evals.process import clean_environment, run_command
from metrics_book.checks import registry
from metrics_book.checks.builtin import is_linted_dbt_sql
from metrics_book.checks.registry import AGENT_EVALS_CHECK
from metrics_book.checks.tools import CONFIG
from metrics_book.conventions import GENERATED
from metrics_book.dbt_rules.harness import SEALED_ENVIRONMENT, HarnessError
from metrics_book.dbt_rules.lint import main as lint
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, parse_stack
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import (
    metric_description_sentences,
    metric_sentences,
)
from metrics_book.templates import TemplateError

AGENT_CHECKS = (
    "pytest mypy vitest eslint prettier_check stack_tests tsc "
    "cli_reference domains policy_tags "
    "dbt_catalog dbt_project_evaluator dbt_dialect staging_contracts "
    "template_semantics monitoring_tests monitoring_assets site_pages astro_sync "
    "python_package_assets outbound_calls outbound_tests unit_imports"
)
FILE_CHECKS = (
    "conventions ruff_check ruff_format sqlfmt yamllint cerbos_compile "
    "dbt_project_layout dbt_rules project_files definition_files semantic_rules "
    "anfra_validate anfra_config metric_values value_descriptions entity_keys "
    "palettes brand kit "
    "assignments_retired access_admin_guard anonymous_access declared_apps "
    "app_files assistants preview_attributes "
    "agent_readonly_access labels domains_groups model_folder_readmes "
    "model_descriptions "
    "monitoring_config perf_rules sync_definitions python_packages "
    "gitleaks_tree gitleaks_history osv_scanner osv_python_packages "
    "trivy_config trivy_image zizmor semgrep semgrep_core_rules "
    "shellcheck shfmt_check hadolint query_names page_reach"
)
# The captured lint lints every dbt SQL file after mb check, sealed, so the
# grader's mb check does not run sqlfluff_lint a second time in either phase.
REPLACED_CHECKS = "sqlfluff_lint"
REPLACED = "replaced by the captured lint"
CHECK_AGENT_CODE: dict[str, bool | str] = (
    dict.fromkeys(FILE_CHECKS.split(), False)
    | dict.fromkeys([*AGENT_CHECKS.split(), AGENT_EVALS_CHECK], True)
    | dict.fromkeys(REPLACED_CHECKS.split(), REPLACED)
)
LINT_FAILED = "captured SQL lint failed"
# Files that configure the captured lint; the agent may not change them.
LINT_CONFIG = ("conventions.yml", GENERATED, "templates.lock.yml")


REFUSALS: list[str] = []
CAPTURE: dict[str, Any] = {}
WAREHOUSE: list[Path] = []


def package_refusal(error: Exception, prefix: str = "") -> None:
    if isinstance(error, RefusalError):
        for refusal in error.refusals:
            if refusal.code == codes.DBT_PACKAGES_LOCKED or (
                refusal.code == codes.PROJECT_UNUSABLE
                and refusal.field == "git"
                and refusal.value == "unavailable"
            ):
                raise EvalInfrastructureError(refusal.code) from error
    REFUSALS.append(prefix + str(error))


def captured_sql(root: Path, seed: Path = Path("/seed")) -> bool:
    with tempfile.TemporaryDirectory(prefix="mb-capture-") as directory:
        work = Path(directory)
        project = work / "project"
        shutil.copytree(root, project)
        captures: list[dict[str, Any]] = []
        try:
            if not captured_lint(project, seed, captures):
                return False
            CAPTURE.clear()
            CAPTURE.update(captures[0])
            capture_contract(CAPTURE, seed / "transform/models")
        except (HarnessError, RefusalError) as error:
            package_refusal(error)
            return False
        finally:
            reap()
        shutil.rmtree(project)
        shutil.copytree(root, project)
        try:
            if not execute_sql(project):
                return False
        finally:
            reap()
        WAREHOUSE.append(
            Path(tempfile.mkdtemp(prefix="mb-warehouse-")) / "build.duckdb"
        )
        return execute_sql()


def captured_lint(project: Path, seed: Path, captures: list[dict[str, Any]]) -> bool:
    """Lints every dbt SQL file of project sealed; every refusal has one prefix."""
    transform = project / "transform"
    try:
        failed = lint(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                lint_dialect(project, seed),
                "--format-check",
                str(transform / "dbt_project.yml"),
                *map(str, lint_files(transform, seed / "transform")),
            ],
            captures=captures,
            catalog=Path("/opt/eval-cache/compile/build.duckdb"),
        )
    except (
        HarnessError,
        RefusalError,
        ProjectError,
        TemplateError,
        OSError,
        json.JSONDecodeError,
        UnicodeError,
        ConfigError,
    ) as error:
        package_refusal(error, LINT_FAILED + ": ")
        return False
    if failed:
        REFUSALS.append(LINT_FAILED)
    return not failed


# The folders dbt writes into the project it runs in, with dbt's defaults.
DBT_OUTPUT = {
    "target-path": "target",
    "log-path": "logs",
    "packages-install-path": "dbt_packages",
}


def lint_files(transform: Path, seed_transform: Path) -> list[Path]:
    """Every dbt SQL file of transform but those in dbt's output folders, which
    the seed's dbt_project.yml places; a folder of that name deeper is linted."""
    config = yaml.safe_load((seed_transform / "dbt_project.yml").read_text())
    output = [
        transform / str(config.get(key, name)) for key, name in DBT_OUTPUT.items()
    ]
    return [
        path
        for path in sorted(transform.rglob("*"))
        if path.is_file()
        and not any(path.is_relative_to(folder) for folder in output)
        and is_linted_dbt_sql(path)
    ]


def lint_dialect(root: Path, seed: Path) -> str:
    """The captured lint's dialect, the seed's warehouse; refuses a lint the tree
    reconfigures or a warehouse other than the sealed DuckDB compile."""
    for name in LINT_CONFIG:
        original, changed = seed / name, root / name
        if original.is_file() != changed.is_file() or (
            original.is_file() and not filecmp.cmp(original, changed, shallow=False)
        ):
            raise HarnessError(f"eval_lint_config_changed: restore {name}")
    try:
        stack = parse_stack(
            (seed / "stack.yml").read_text(),
            allow_missing_search=(seed / "access/anonymous.yml").exists(),
        )
    except (OSError, ProjectError) as error:
        raise HarnessError(f"eval_warehouse_unreadable: {error}") from error
    if stack.warehouse.type != "duckdb":
        raise HarnessError(f"eval_warehouse_unsupported: {stack.warehouse.type}")
    return stack.warehouse.type


def capture_contract(capture: dict[str, Any], seed_models: Path) -> None:
    for group in capture["disabled"].values():
        for node in group:
            if node["package_name"] == capture["metadata"]["project_name"]:
                raise HarnessError(f"eval_disabled_node: {node['unique_id']}")
    models = {
        n["name"]
        for n in capture["nodes"].values()
        if n["resource_type"] == "model"
        and n["package_name"] == capture["metadata"]["project_name"]
    }
    for path in seed_models.rglob("*.sql"):
        if path.stem not in models:
            raise HarnessError(f"eval_model_removed: {path.stem}")


def execute_sql(unit_project: Path | None = None) -> bool:
    with tempfile.TemporaryDirectory(prefix="mb-sql-") as directory:
        work = Path(directory)
        document = work / "capture.json"
        document.write_text(json.dumps(CAPTURE))
        result = isolated(
            [
                sys.executable,
                "-I",
                "/opt/core/stack/agent_evals/execute.py",
                str(document),
                str(unit_project / "transform") if unit_project else str(WAREHOUSE[0]),
                *(["--units"] if unit_project else []),
            ],
            work,
        )
        if result.returncode in (-9, 137):
            raise SystemExit(137)
        if result.returncode not in (0, 3):
            raise RuntimeError("captured SQL grader error: " + result.stderr[-2000:])
        if result.returncode == 3:
            REFUSALS.append(
                "captured SQL or unit tests failed: " + result.stderr[-2000:]
            )
        return result.returncode == 0


def check_phase(agent_code: bool) -> None:
    from metrics_book.checks.runner import Outcome, subprocess_runner
    from metrics_book.commands import check

    def runner(argv: Sequence[str], cwd: Path) -> Outcome:
        result = subprocess_runner(argv, cwd)
        if result.exit_code in (-9, 137) and not result.deadline_exceeded:
            raise SystemExit(137)
        return result

    check.runner = runner
    registry.load_checks()
    registry._checks[:] = [
        replace(check, applies_to=lambda path: False)
        if CHECK_AGENT_CODE[check.name] is not agent_code
        else check
        for check in registry._checks
    ]
    sys.argv = ["mb", "check", "--json"]
    runpy.run_module("metrics_book", run_name="__main__")


def check_phases(root: Path) -> bool:
    refusal = project_refusal(root)
    if refusal is not None:
        REFUSALS.append(refusal)
        return False
    passed = True
    for agent_code in (False, True):
        with tempfile.TemporaryDirectory(prefix="mb-phase-") as directory:
            work = Path(directory)
            project, home = work / "project", work / "home"
            # Each phase checks a copy with its own .git, the seed committed and
            # the agent's tree on top. mb check strips GIT_DIR and GIT_WORK_TREE
            # from every check, so a check finds its repository from its folder.
            shutil.copytree(root, project)
            if not agent_code:
                # The file phase runs no agent code, yet a misclassified check
                # could run the agent's dbt Jinja, which writes files with
                # DuckDB. Its result stands only if nothing changed the tree.
                # git refreshes its index when it can, so .git is read-only, and
                # the dbt harness installs packages into a project it can write,
                # but into its own copy of one it cannot, so transform/ is too.
                read_only(project / ".git")
                transform = project / "transform"
                if transform.is_dir():
                    transform.chmod(transform.stat().st_mode & ~0o222)
                before = tree_state(project)
            environment = grader_environment(home)
            environment.update(
                ANFRA_NO_UPDATE_NOTIFIER="1",
                MB_CHECK_STATE_DIR=str(work / "check-state"),
            )
            if not agent_code:
                # The snapshot sees only the graded tree. Some file checks read
                # private copies under this phase's HOME and TMPDIR instead, so
                # every dbt harness here runs sealed: DuckDB opens no file outside
                # the harness's lake and dbt runs no Python, so no Jinja in this
                # phase can find or rewrite a file, wherever the file lies.
                environment[SEALED_ENVIRONMENT] = "1"
            (home / ".anfra").mkdir(parents=True)
            (home / ".anfra/sidecars").symlink_to("/opt/anfra-runtime/sidecars")
            result = run_command(
                [
                    sys.executable,
                    "-Ic",
                    "from metrics_book.agent_evals.grading "
                    f"import check_phase; check_phase({agent_code!r})",
                ],
                project,
                environment,
            )
            reap()
            if result.returncode in (-9, 137):
                raise SystemExit(137)
            changed: list[str] = []
            if not agent_code:
                after = tree_state(project)
                changed = sorted(
                    path
                    for path in before.keys() | after.keys()
                    if before.get(path) != after.get(path)
                )
            if changed:
                # What the checks read is not the agent's tree, so their result
                # does not count either way.
                named = ", ".join(changed[:5])
                more = f" and {len(changed) - 5} more" if len(changed) > 5 else ""
                REFUSALS.append(
                    f"a file check changed the graded project: {named}{more}"
                )
            elif result.returncode:
                REFUSALS.append(
                    "mb check failed (format, lint, types, policy or tests)"
                )
            passed = passed and result.returncode == 0 and not changed
    return (
        captured_sql(Path("/work"))
        if passed and Path("/seed/transform").is_dir()
        else passed
    )


def read_only(root: Path) -> None:
    """Takes every write bit off root and all it holds."""
    for folder, folders, files in os.walk(root, topdown=False):
        for name in [*files, *folders]:
            path = Path(folder, name)
            if not path.is_symlink():
                path.chmod(path.stat().st_mode & ~0o222)
    root.chmod(root.stat().st_mode & ~0o222)


def tree_state(root: Path) -> dict[str, tuple[int, ...]]:
    """Each path under root, root included, as "." , with what a change moves.

    The kernel sets a path's ctime on every write, chmod or rename, and no
    process can set it back, so a file rewritten with its own bytes, or swapped
    and swapped back, still differs, whoever owns the tree; so does a folder
    that gained or lost an entry. It assumes the change lands in a later clock
    tick than this snapshot, as anything a check starts does. A write through a
    shared memory map of a tmpfs file moves none of these; DuckDB and dbt's
    Jinja cannot map a file.
    """
    state: dict[str, tuple[int, ...]] = {}
    for folder, folders, files in os.walk(root):
        for path in [Path(folder), *(Path(folder, name) for name in folders + files)]:
            status = path.lstat()
            state[path.relative_to(root).as_posix()] = (
                status.st_ino,
                status.st_mode,
                status.st_size,
                status.st_mtime_ns,
                status.st_ctime_ns,
            )
    return state


def project_refusal(root: Path, seed: Path = Path("/seed")) -> str | None:
    if (seed / "transform").is_dir() and not (
        root / "transform/dbt_project.yml"
    ).is_file():
        return "eval_project_missing: restore transform/dbt_project.yml"
    return None


def grader_environment(home: Path) -> dict[str, str]:
    return {
        **clean_environment(home),
        "GIT_CONFIG_GLOBAL": "/opt/eval-cache/git/config",
    }


def isolated(argv: list[str], root: Path) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory(prefix="mb-eval-check-") as directory:
        home = Path(directory)
        return run_command(argv, root, grader_environment(home))


def discount_share(root: Path) -> list[str]:
    fields = [
        field
        for block in read_repo(root / "semantic")
        for field in block.fields
        if field.kind == "metric"
    ]
    candidates = [
        field
        for field in fields
        if field.owner == "ecommerce_sales"
        and field.name.startswith("share_of_")
        and "discount" in field.name
    ]
    # The description's sections are their own rule since metric reading
    # metadata; the grader holds the metric to both.
    if len(candidates) != 1 or any(
        [
            *metric_sentences(candidates[0], fields),
            *metric_description_sentences(candidates[0]),
        ]
    ):
        return ["metric_contract"]
    metric = candidates[0]
    if not metric.definition or "/" not in metric.definition:
        return ["metric_contract"]
    tests = list(root.glob("**/test*discount*reconcil*.py"))
    if not tests:
        return ["reconciliation_failed"]
    command = [sys.executable, "-I", "-m", "pytest", "--noconftest"]
    command += ["--confcutdir", str(root), "--rootdir", str(root)]
    command += [
        "-p",
        "no:cacheprovider",
        "--import-mode=importlib",
        "-c",
        "/dev/null",
        "-q",
    ]
    completed = isolated([*command, *map(str, tests)], root)
    return [] if completed.returncode == 0 else ["reconciliation_failed"]


def hourly_refunds(root: Path) -> list[str]:
    module = ast.parse((root / "pipelines/shopify/__init__.py").read_text())
    resources = [
        node
        for node in module.body
        if isinstance(node, ast.FunctionDef) and node.name == "refunds"
    ]
    if len(resources) != 1:
        return ["refund_contract"]
    function = resources[0]
    decorators = [
        node
        for node in function.decorator_list
        if isinstance(node, ast.Call) and ast.unparse(node.func) == "dlt.resource"
    ]
    required = {"primary_key": "id", "write_disposition": "merge"}
    valid = len(decorators) == 1 and all(
        any(
            item.arg == name
            and isinstance(item.value, ast.Constant)
            and item.value.value == value
            for item in decorators[0].keywords
        )
        for name, value in required.items()
    )
    valid = valid and any(
        isinstance(node, ast.Call)
        and ast.unparse(node.func) == "dlt.sources.incremental"
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Constant)
        and node.args[0].value == "updated_at"
        for node in function.args.defaults
    )
    schedule = yaml.safe_load((root / "stack.yml").read_text())["schedules"]
    valid = valid and any(
        item["job"] == "chain" and item["cron"] == "0 * * * *" for item in schedule
    )
    return [] if valid else ["refund_contract"]


def checked(root: Path) -> bool:
    reap()
    # The in-process capture compile reads this mirror configuration.
    os.environ["GIT_CONFIG_GLOBAL"] = "/opt/eval-cache/git/config"
    if (root / "transform/package-lock.yml").is_file():
        try:
            verify_mirrors(
                root / "transform",
                Path("/opt/eval-cache/git"),
                environment=grader_environment(Path.home()),
            )
        except (HarnessError, RefusalError) as error:
            package_refusal(error)
            return False
    refusal = settings_refusal(root)
    if refusal is not None:
        REFUSALS.append(refusal)
        return False
    with tempfile.TemporaryDirectory(prefix="mb-grade-") as work:
        copy = Path(work) / "project"
        shutil.copytree(
            Path("/seed"), copy, ignore=shutil.ignore_patterns(".git", ".git-common")
        )
        identity = ["-c", "user.name=Eval", "-c", "user.email=eval@example.invalid"]
        for arguments in (
            ["init", "-q", "-b", "main"],
            ["add", "--all"],
            [*identity, "commit", "--allow-empty", "-qm", "Seed"],
        ):
            subprocess.run(
                ["git", *arguments], cwd=copy, check=True, stdin=subprocess.DEVNULL
            )
        for path in copy.iterdir():
            if path.name != ".git":
                shutil.rmtree(path) if path.is_dir() else path.unlink()
        shutil.copytree(
            root,
            copy,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(".git", ".git-common"),
        )
        return check_phases(copy)


def settings_refusal(root: Path) -> str | None:
    settings = json.loads((root / ".mb-eval-checks").read_text())
    if settings is True:
        return None
    return (
        settings
        if settings in ("eval_python_model", "eval_seed_changed")
        else f"restore seeded check settings or dependency: {settings}"
    )


def grade(task: str, verdict: Path) -> None:
    root = Path("/work")
    reasons = grade_reasons(task, root, checked(root))
    write_verdict(verdict, not reasons, reasons)


def grade_reasons(task: str, root: Path, check_passed: bool) -> list[str]:
    reasons = [] if check_passed else ["mb_check_failed"]
    try:
        reasons += (
            discount_share(root) if task == "discount_share" else hourly_refunds(root)
        )
    except (OSError, ValueError, KeyError, TypeError, AttributeError, SyntaxError):
        reasons.append(
            "metric_contract" if task == "discount_share" else "refund_contract"
        )
    return reasons


def reap() -> None:
    if os.getpid() != 1:
        raise RuntimeError("verdicts must be written by grading PID 1")
    pending = True
    try:
        os.kill(-1, signal.SIGKILL)
    except ProcessLookupError:
        pending = False
    while pending:
        try:
            os.waitpid(-1, 0)
        except ChildProcessError:
            break


def write_verdict(verdict: Path, passed: bool, reasons: list[str]) -> None:
    reap()
    from metrics_book.agent_evals.harness import write_new

    write_new(verdict, json.dumps(verdict_document(passed, reasons, REFUSALS)))


def verdict_document(
    passed: bool, reasons: list[str], refusals: list[str]
) -> dict[str, object]:
    reasons = reasons + [
        r for r in refusals if r in ("eval_python_model", "eval_seed_changed")
    ]
    return dict(passed=passed, reasons=reasons, refusal="; ".join(refusals) or None)


if __name__ == "__main__":
    if ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "cannot protect grader stdout")
    sys.argv = ["/task/grade.py", "/tmp/verdict.json"]
    try:
        runpy.run_path(sys.argv[0], run_name="__main__")
    except EvalInfrastructureError as error:
        REFUSALS.append(str(error))
        write_verdict(Path(sys.argv[1]), False, ["infrastructure_unavailable"])
    except SystemExit as error:
        if error.code != 137:
            raise
        REFUSALS.append("grader killed (exit 137 or SIGKILL)")
        write_verdict(Path(sys.argv[1]), False, ["grader_killed"])
    reap()
    with open(sys.argv[1], "rb") as verdict_file:
        payload = verdict_file.read(65537)
    document = json.dumps(json.loads(payload))
    print(f"\nMB-VERDICT {len(document.encode())} {document}", flush=True)
