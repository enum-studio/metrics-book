"""Trusted contract fixtures use real tools without running the whole check suite."""

import fcntl
import json
import os
import runpy
import shutil
import subprocess
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import duckdb
import pytest

from metrics_book.agent_evals.grading import (
    LINT_FAILED,
    capture_contract,
    lint_dialect,
    lint_files,
    project_refusal,
    settings_refusal,
    verdict_document,
)
from metrics_book.agent_evals.harness import prepare_check_settings, task_reasons
from metrics_book.checks.files import is_dbt_sql
from metrics_book.checks.tools import CONFIG
from metrics_book.conventions.check import check as check_conventions
from metrics_book.dbt_packages import package_git_environment
from metrics_book.dbt_rules.__main__ import main as dbt_rules
from metrics_book.dbt_rules.contracts import main as staging_contracts
from metrics_book.dbt_rules.harness import HarnessError, dev_harness
from metrics_book.dbt_rules.lint import main as lint
from metrics_book.dev.images import base_images
from metrics_book.dev.test_resources import resource_labels
from metrics_book.output.refusal import RefusalError

CORE = Path(__file__).resolve().parents[4]
TASKS = CORE / "stack/agent_evals/tasks"
CAPTURED = pytest.StashKey[tuple[bool, dict[str, Any], Path, list[str]]]()
EXECUTE = runpy.run_path(str(CORE / "stack/agent_evals/execute.py"))["execute_capture"]
CHECK_FAILED = "mb check failed (format, lint, types, policy or tests)"


@dataclass(frozen=True)
class GradingData:
    raw: Path
    catalog: Path
    packages: Path


@pytest.fixture(scope="session")
def grading_data(eval_image: str) -> GradingData:
    from cli_support import resource_prefix

    work = CORE / ".metrics_book/state" / ("cli-deps-" + os.environ["MB_CLI_RUN_ID"])
    work = work / "grader-data"
    work.mkdir(parents=True, exist_ok=True)
    # warm_cache.py builds this same prepared project and sample-data snapshot.
    with (work / "build.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not (work / "ready").exists():
            name = resource_prefix() + "-grading-cache-" + uuid.uuid4().hex
            subprocess.run(
                [
                    "docker",
                    "create",
                    *(
                        f"--label={key}={value}"
                        for key, value in resource_labels().items()
                    ),
                    "--init",
                    "--pids-limit",
                    "128",
                    "--name",
                    name,
                    eval_image,
                ],
                check=True,
            )
            try:
                subprocess.run(
                    ["docker", "cp", name + ":/opt/eval-cache/.", str(work)],
                    check=True,
                )
            finally:
                subprocess.run(["docker", "rm", "-f", name], check=True)
            (work / "ready").touch()
    return GradingData(
        work / "raw.duckdb", work / "catalog/build.duckdb", work / "transform"
    )


@pytest.fixture(scope="session")
def wholesale_capture(grading_data: GradingData) -> tuple[dict[str, Any], Path]:
    from agent_evals.test_tasks import fresh_solution

    # The copied cache is itself a project; discovery must not see it as a parent.
    work = grading_data.raw.parent.parent / "wholesale"
    work.mkdir(exist_ok=True)
    with (work / "capture.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = work / "capture.json"
        if not path.exists():
            seed, tree = fresh_solution(work, "wholesale_portal", None)
            checked, capture, _, refusals = captured(tree, seed, grading_data)
            assert checked, refusals
            path.write_text(json.dumps(capture))
    return json.loads(path.read_text()), work / "build.duckdb"


PHASE_CHECKS = "MB-PHASE-CHECKS "


def reclassified_grader(folder: Path, phase: str) -> Path:
    """The grader with sqlfluff_lint run in its "agent" or "file" mb check phase,
    as before the captured lint replaced it, written to folder/grading.py.

    The copy prints each phase's checks that ran, so a test proves it graded.
    """
    from metrics_book.agent_evals import grading

    source = Path(grading.__file__).read_text()
    moved = {
        "agent": ("AGENT_CHECKS = (\n", 'AGENT_CHECKS = (\n    "sqlfluff_lint "\n'),
        "file": ("FILE_CHECKS = (\n", 'FILE_CHECKS = (\n    "sqlfluff_lint "\n'),
    }[phase]
    report = (
        "            reap()\n            if result.returncode in (-9, 137):\n",
        "            reap()\n"
        f"            print({PHASE_CHECKS!r} + json.dumps([agent_code, sorted("
        "c['name'] for c in json.loads(result.stdout)['checks'])]), flush=True)\n"
        "            if result.returncode in (-9, 137):\n",
    )
    for old, new in (
        ('REPLACED_CHECKS = "sqlfluff_lint"', 'REPLACED_CHECKS = ""'),
        moved,
        report,
    ):
        assert source.count(old) == 1, old
        source = source.replace(old, new)
    path = folder / "grading.py"
    path.write_text(source)
    return path


def phase_checks(stdout: str) -> dict[bool, list[str]]:
    """The checks each mb check phase of a reclassified grader ran."""
    return {
        agent_code: checks
        for line in stdout.splitlines()
        if line.startswith(PHASE_CHECKS)
        for agent_code, checks in [json.loads(line.removeprefix(PHASE_CHECKS))]
    }


def install_packages(
    transform: Path, packages: Path, *, seed: Path | None = None
) -> None:
    for name in ("dbt_packages", "package-lock.yml"):
        target = transform / name
        if (
            name == "package-lock.yml"
            and seed is not None
            and not target.exists()
            and not (seed / name).exists()
        ):
            # A trusted dependency resolution belongs to both sides of the fixture.
            shutil.copyfile(packages / name, seed / name)
        if not target.exists():
            source = packages / name
            if source.is_dir():
                shutil.copytree(source, target)
            else:
                shutil.copyfile(source, target)


def trim_capture_project(project: Path) -> None:
    transform = project / "transform"
    ecommerce = transform / "models/templates/ecommerce"
    # Packages sit in base_packages/ and high_level_packages/; sources/ stays.
    for group in ecommerce.iterdir():
        if not group.is_dir() or group.name == "sources":
            continue
        for package in group.iterdir():
            if package.is_dir() and package.name != "inventory_base":
                shutil.rmtree(package)
    # Singular tests span unrelated packages; inventory's YAML tests remain.
    shutil.rmtree(transform / "tests")
    (transform / "tests").mkdir()


def captured(
    tree: Path, seed: Path, data: GradingData
) -> tuple[bool, dict[str, Any], Path, list[str]]:
    transform = tree / "transform"
    install_packages(transform, data.packages, seed=seed / "transform")
    captures: list[dict[str, Any]] = []
    refusals: list[str] = []
    # dbt qualifies captured relations with the database's basename.
    warehouse = tree.parent / "build.duckdb"
    try:
        try:
            failed = lint(
                [
                    "--config",
                    str(CONFIG / "sqlfluff.cfg"),
                    "--dialect",
                    lint_dialect(tree, seed),
                    "--format-check",
                    str(transform / "dbt_project.yml"),
                    *map(str, lint_files(transform, seed / "transform")),
                ],
                captures=captures,
                catalog=data.catalog,
            )
        except (HarnessError, RefusalError) as error:
            return False, {}, warehouse, [f"{LINT_FAILED}: {error}"]
        if failed:
            return False, {}, warehouse, [LINT_FAILED]
        capture = captures[0]
        capture_contract(capture, seed / "transform/models")
        try:
            with dev_harness(transform, catalog=data.raw, sealed=True) as harness:
                EXECUTE(
                    capture,
                    harness.database,
                    models_only=True,
                    portal=seed / "imports/sample_wholesale_portal.csv",
                )
                harness.dbt("test", "--select", "test_type:unit")
        except HarnessError as error:
            raise ValueError(str(error)) from error
        shutil.copyfile(data.raw, warehouse)
        EXECUTE(capture, warehouse, portal=seed / "imports/sample_wholesale_portal.csv")
    except HarnessError as error:
        refusals.append(str(error))
    except (ValueError, duckdb.Error) as error:
        refusals.append("captured SQL or unit tests failed: " + str(error))
    return not refusals, captures[0] if captures else {}, warehouse, refusals


def sqlfmt_refused(tree: Path) -> bool:
    """The file phase's sqlfmt check, which refuses before the captured lint."""
    import sys

    files = (
        str(path)
        for path in sorted((tree / "transform").rglob("*"))
        if path.is_file() and "dbt_packages" not in path.parts and is_dbt_sql(path)
    )
    command = [sys.executable, "-m", "metrics_book.dbt_rules.format", "--check"]
    return bool(
        subprocess.run(
            [*command, "--", *files],
            capture_output=True,
            check=False,
        ).returncode
    )


def direct_grade(
    request: pytest.FixtureRequest,
    tree: Path,
    seed: Path,
    task: str,
    *,
    contract_only: bool = False,
    stub_validator: bool = False,
    check_phase: bool = False,
) -> dict[str, object]:
    if not contract_only:
        prepare_check_settings(tree, seed, tree)
        refusal = settings_refusal(tree) or project_refusal(tree, seed)
        if refusal is not None:
            return verdict_document(False, ["mb_check_failed"], [refusal])
        python_files = [str(p) for p in tree.rglob("*.py") if ".git" not in p.parts]
        if (
            python_files
            and subprocess.run(
                [
                    "ruff",
                    "check",
                    "--no-cache",
                    "--no-respect-gitignore",
                    "--config",
                    str(CONFIG / "ruff_config.toml"),
                    *python_files,
                ],
                capture_output=True,
                check=False,
            ).returncode
        ):
            from metrics_book.agent_evals.grading import grade_reasons

            reasons = (
                grade_reasons(task, tree, False)
                if task == "hourly_refunds"
                else ["mb_check_failed"]
            )
            return verdict_document(
                False,
                reasons,
                [CHECK_FAILED],
            )
    if task == "hourly_refunds":
        from metrics_book.agent_evals.grading import grade_reasons

        reasons = grade_reasons(task, tree, True)
        return verdict_document(not reasons, reasons, [])
    module = runpy.run_path(str(TASKS / task / "grade.py"))
    arguments: dict[str, object] = {"root": tree, "seed": seed}
    checked, refusals = True, []
    validation_failed = False
    if task == "wholesale_portal":
        data = request.getfixturevalue("grading_data")
        # The dbt checks of mb check that refuse a wholesale solution before capture.
        transform = [str(tree / "transform")]
        if check_phase and (
            sqlfmt_refused(tree) or dbt_rules(transform) or staging_contracts(transform)
        ):
            return verdict_document(False, ["mb_check_failed"], [CHECK_FAILED])
        if CAPTURED not in request.node.stash:
            request.node.stash[CAPTURED] = captured(tree, seed, data)
        checked, capture, warehouse, refusals = request.node.stash[CAPTURED]
        arguments.update(capture=capture, warehouse=warehouse, catalog=data.catalog)
    elif task == "finance_margins":
        start = request.getfixturevalue("tool_container")
        arguments["work_directory"] = tree.parent
        compiler = (
            "docker",
            "exec",
            start(base_images(CORE / "stack/compose.yml")["cerbos"]),
            "/cerbos",
        )
        arguments["compiler"] = compiler
        if not contract_only:
            from metrics_book.checks.cerbos import (
                _skipped,
                _suite_refusal,
                policy_layout_refusal,
            )

            access = tree / "access"
            refused = policy_layout_refusal(
                access, [access / "policies", access / "tests"]
            ) or _suite_refusal(access / "tests")
            if refused is None:
                import tempfile

                # Like compile_access, exclude declarations beside these folders.
                with tempfile.TemporaryDirectory(dir=tree.parent) as work:
                    folder = Path(work)
                    for name in ("policies", "tests"):
                        shutil.copytree(access / name, folder / name)
                    result = subprocess.run(
                        [
                            "docker",
                            "exec",
                            compiler[2],
                            "/cerbos",
                            "compile",
                            "--strict-evaluation",
                            "--test-output=json",
                            str(folder),
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    checked = result.returncode == 0 and not _skipped(
                        json.loads(result.stdout)
                    )
            else:
                checked = False
    elif task == "sales_by_channel":
        name = None
        if not stub_validator:
            start = request.getfixturevalue("tool_container")
            name = start(base_images(CORE / "stack/compose.yml")["anfra"])

        def validate(argv: list[str], repo: Path) -> bool:
            nonlocal validation_failed
            if name is None:
                return True
            valid = (
                subprocess.run(
                    ["docker", "exec", "--workdir", str(repo), name, "anfra", *argv],
                    capture_output=True,
                    check=False,
                ).returncode
                == 0
            )
            validation_failed |= not valid
            return valid

        arguments["work_directory"] = tree.parent
        arguments["validator"] = validate
    reason = {
        "house_style": "house_style",
        "late_morning_numbers": "diagnosis",
        "finance_margins": "finance_policy",
        "sales_by_channel": "sales_report",
        "wholesale_portal": "wholesale_contract",
    }[task]
    if task == "house_style" and not contract_only:
        try:
            check_conventions(tree)
        except RefusalError:
            checked = False
    if (
        task in {"finance_margins", "sales_by_channel", "house_style"}
        and not contract_only
    ):
        from metrics_book.semantic_rules.__main__ import main as semantic_check

        checked = checked and semantic_check([str(tree / "semantic")]) == 0
    passed = module["check"](**arguments) if checked else False
    if validation_failed and not contract_only:
        checked = False
    if not checked and not contract_only and task != "wholesale_portal":
        refusals = [CHECK_FAILED]
    reasons = task_reasons(checked, passed, reason)
    if contract_only:
        reasons = [] if checked and passed else ["contract_failed"]
    return verdict_document(not reasons, reasons, refusals)


def direct_capture_grade(
    request: pytest.FixtureRequest, tree: Path, seed: Path, *, check_phase: bool = False
) -> dict[str, object]:
    prepare_check_settings(tree, seed, tree)
    refusal = settings_refusal(tree) or project_refusal(tree, seed)
    if refusal is not None:
        return verdict_document(False, ["mb_check_failed"], [refusal])
    data = request.getfixturevalue("grading_data")
    if check_phase and sqlfmt_refused(tree):
        return verdict_document(False, ["mb_check_failed"], [CHECK_FAILED])
    passed, _, _, refusals = captured(tree, seed, data)
    return verdict_document(passed, [] if passed else ["mb_check_failed"], refusals)


def direct_evaluate(root: Path, task: str, binary: Path) -> tuple[dict[str, Any], Path]:
    import sys
    import tempfile
    import time

    from cli_support import resource_prefix

    from metrics_book.agent_evals.harness import (
        agent_result,
        summarize,
        verdict_reasons,
        write_report,
    )
    from metrics_book.agent_evals.process import clean_environment, run_command

    rows: list[dict[str, object]] = []
    task_root = root / "stack/agent_evals/tasks" / task
    for arm in ("off", "on"):
        for run in range(2):
            with tempfile.TemporaryDirectory(
                prefix=resource_prefix() + "-report-"
            ) as work:
                workspace = Path(work)
                tree, home = workspace / "tree", workspace / "home"
                started = time.monotonic()
                tree.mkdir()
                environment = clean_environment(home)
                subprocess.run(
                    [sys.executable, str(task_root / "setup")],
                    cwd=tree,
                    env=environment,
                    check=True,
                    capture_output=True,
                )
                subprocess.run(
                    ["git", "init", "-q"],
                    cwd=tree,
                    env=package_git_environment(),
                    check=True,
                )
                environment["ANTHROPIC_API_KEY"] = "eval-dummy"
                completed = run_command(
                    [sys.executable, str(binary)], tree, environment
                )
                reasons, measured = agent_result(completed, tree, "claude")
                if not completed.returncode and "unsafe_worktree" not in reasons:
                    output = workspace / "verdict"
                    subprocess.run(
                        [sys.executable, str(task_root / "grade.py"), str(output)],
                        cwd=tree,
                        env=clean_environment(home),
                        check=True,
                    )
                    reasons.extend(verdict_reasons(json.loads(output.read_text())))
                rows.append(
                    dict(
                        skills=arm,
                        run=run + 1,
                        worktree=str(tree),
                        passed=not reasons,
                        reasons=reasons,
                        tokens=measured.tokens if measured else None,
                        tokens_complete=measured is not None,
                        cost_micro_usd=measured.cost_micro_usd if measured else None,
                        turns=measured.turns if measured else None,
                        duration_ms=int((time.monotonic() - started) * 1000),
                    )
                )
    state = root / ".metrics_book/state/agent_evals"
    state.mkdir(parents=True)
    return write_report(
        state,
        dict(
            task=task,
            agent="claude",
            runs=rows,
            arms={arm: summarize(rows, arm, 2) for arm in ("off", "on")},
        ),
    )


def local_probe(root: Path, script: str) -> dict[str, object]:
    import sys

    from metrics_book.agent_evals.process import clean_environment

    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys, json\nfrom pathlib import Path\n"
            "from metrics_book.agent_evals.grading import verdict_document\n"
            + script
            + "\nprint(json.dumps(verdict_document(passed, [], [])))",
        ],
        cwd=root,
        env=clean_environment(root / "home"),
        capture_output=True,
        text=True,
        check=True,
    )
    document: dict[str, object] = json.loads(result.stdout)
    return document


def missing_validator(tree: Path, seed: Path, task: str) -> dict[str, object]:
    import sys

    from metrics_book.agent_evals.docker import read_verdict
    from metrics_book.agent_evals.process import clean_environment

    arguments = (
        "compiler=('/missing/cerbos',)"
        if task == "finance_margins"
        else "validator=lambda argv,repo: subprocess.run("
        "['/missing/anfra',*argv],cwd=repo,check=True)"
    )
    script = (
        "import runpy,subprocess\nfrom pathlib import Path\n"
        f"check=runpy.run_path({str(TASKS / task / 'grade.py')!r})['check']\n"
        f"check(root=Path({str(tree)!r}),seed=Path({str(seed)!r}),"
        f"work_directory=Path({str(tree.parent)!r}),{arguments})"
    )
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=tree,
        env=clean_environment(tree.parent / "home"),
        capture_output=True,
        text=True,
        check=False,
    )
    return read_verdict(result)


@pytest.fixture(scope="session")
def image_properties(eval_image: str) -> subprocess.CompletedProcess[str]:
    import uuid

    from cli_support import resource_prefix

    from metrics_book.agent_evals.docker import HARDENED, cleanup_commands
    from metrics_book.agent_evals.process import run_command

    name = resource_prefix() + "-image-properties-" + uuid.uuid4().hex
    script = """from pathlib import Path
import json, os, shutil
from ruff import find_ruff_bin
from metrics_book.checks import registry
registry.load_checks()
paths=[os.path.realpath(p) for c in registry._checks
       if (p := shutil.which(c.argv[0]))]
paths += [*json.loads(Path('/opt/eval-cache/validators.sha256').read_text()),
          '/usr/bin/git', str(find_ruff_bin()), shutil.which('git')]
for path in paths.copy():
    if os.access(path, os.R_OK):
        with open(path, 'rb') as f: header=f.readline(256)
        if header.startswith(b'#!'):
            paths.remove(path)
            paths.extend(os.path.realpath(p) for word in header[2:].decode().split()
                         if (p := shutil.which(word)))
passed=all(p and not os.access(p, os.R_OK) and os.stat(p).st_uid == 0
           and os.stat(p).st_mode & 0o777 == 0o711 for p in paths)

private=passed

import duckdb
from metrics_book.agent_evals.harness import report_reasons
codes = ['diagnosis', 'finance_policy', 'sales_report', 'wholesale_contract']
assert report_reasons(codes + ['untrusted prose']) == codes
with duckdb.connect('/opt/eval-cache/raw.duckdb', read_only=True) as db:
    raw = not db.execute(
        "select table_name from information_schema.tables "
        "where table_schema in ('staging','intermediate','marts')"
    ).fetchall()
versions = ''.join(subprocess.run([tool, '--version'], check=True,
    capture_output=True, text=True).stdout for tool in ('anfra', 'cerbos'))
print(json.dumps(dict(private=private, raw=raw, versions=versions)))
"""
    script = "import subprocess\n" + script
    try:
        return run_command(
            [
                "docker",
                "run",
                "--name",
                name,
                "--network",
                "none",
                "--label",
                "metrics-book.agent-eval=" + name,
                *HARDENED,
                eval_image,
                "python",
                "-I",
                "-c",
                script,
            ],
            CORE,
            timeout=600,
        )
    finally:
        cleanup_commands([["docker", "rm", "-f", name]], CORE)


def python_through_a_macro(transform: Path, read: Path) -> Path:
    """A model whose macro has dbt run Python in its own process at compile.

    dbt lets a macro named like a materialization submit Python. The Python reads
    a file DuckDB may not open and leaves its size in a table, which the model
    then reads back: it compiles only if the Python ran and read the file."""
    code = (
        "from pathlib import Path\\n"
        "class dbtObj:\\n"
        "    def __init__(self, load): pass\\n"
        "def model(dbt, con):\\n"
        f"    size = len(Path('{read}').read_bytes())\\n"
        "    con.execute(f'create temp table python_read as select {size} as size')\\n"
        "def materialize(df, con): pass\\n"
    )
    macro = transform / "macros/probe_materialization.sql"
    macro.parent.mkdir(exist_ok=True)
    macro.write_text(
        "{% macro probe_materialization() %}\n"
        "{% call statement('probe', language='python') %}"
        f'{{{{ "{code}" }}}}'
        "{% endcall %}\n{% endmacro %}\n"
    )
    model = transform / "models/probe_python.sql"
    model.write_text(
        "{% if execute %}{% do probe_materialization() %}"
        "{% if run_query('select size from python_read').columns[0].values()[0] == 0 %}"
        "{{ exceptions.raise_compiler_error('the file was empty') }}{% endif %}"
        "{% endif %}\nselect 1 as probe_value\n"
    )
    return model
