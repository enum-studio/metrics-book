import filecmp
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unicodedata import normalize

from metrics_book.agent_evals.process import (
    MissingUsageError,
    OutputLimitError,
    Usage,
    agent_command,
    clean_environment,
    credentials,
    run_command,
    token_cap,
    usage,
)
from metrics_book.output import codes
from metrics_book.output.refusal import refuse

from .docker import (
    EvalInfrastructureError,
    EvalNetworkError,
    Ledger,
    UnsafeWorktreeError,
    build_image,
    containers,
    proxy_usage,
    read_ledger,
    run_agent,
    run_grader,
)


def write_new(path: Path, content: str) -> None:
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_EXCL, 0o600), "w"
    ) as output:
        output.write(content)


PROTECTED = {".git", ".git-common", ".gitignore", ".gitattributes", "dbt_packages"}
REASON_CODES = (
    "mb_check_failed grader_killed eval_python_model eval_seed_changed "
    "metric_contract reconciliation_failed refund_contract diagnosis "
    "finance_policy sales_report wholesale_contract"
)


def folded(value: str) -> str:
    return normalize("NFD", normalize("NFD", value).casefold())


def safe_path(path: Path, seen: set[str]) -> bool:
    key = folded(path.as_posix())
    spelled = all(p == folded(p) for p in path.parts if folded(p) in PROTECTED)
    valid = spelled and key not in seen
    seen.add(key)
    return valid


def safe_worktree(root: Path) -> bool:
    seen: set[str] = set()
    return not root.is_symlink() and all(
        not (path := Path(directory) / name).is_symlink()
        and safe_path(path.relative_to(root), seen)
        and path.resolve().is_relative_to(root.resolve())
        and not name.startswith(".env")
        and not name.endswith(".key")
        for directory, names, files in os.walk(root, followlinks=False)
        for name in (*names, *files)
    )


class EvalError(Exception):
    pass


def required(argv: list[str], root: Path, environment: dict[str, str]) -> None:
    try:
        completed = run_command(argv, root, environment)
    except (subprocess.TimeoutExpired, OutputLimitError) as error:
        raise EvalInfrastructureError(
            "Task setup timed out or exceeded its output limit"
        ) from error
    if completed.returncode:
        # Child output may contain arbitrary source or agent text.
        raise EvalError(
            f"{Path(argv[0]).name} preparation failed; no agent was started"
        )


def report_reasons(value: object) -> list[str]:
    allowed = REASON_CODES.split()
    return (
        [code for code in value if isinstance(code, str) and code in allowed]
        if isinstance(value, list)
        else []
    )


def evaluate(
    root: Path,
    task: str,
    runs: int,
    agent: str,
    skills: str,
    *,
    image: str | None = None,
) -> tuple[dict[str, Any], Path]:
    agent_credentials = credentials(agent)
    cap = token_cap()
    image = image or build_image(root)
    task_root = root / "stack/agent_evals/tasks" / task
    if not re.fullmatch(r"[a-z][a-z0-9_]*", task) or not all(
        (task_root / name).is_file() for name in ("task.md", "setup", "grade.py")
    ):
        raise EvalError("unknown or incomplete task; use stack/agent_evals/tasks/")
    state = root / ".metrics_book/state/agent_evals"
    state.mkdir(parents=True, exist_ok=True)
    rows: list[dict[str, object]] = []
    arms: dict[str, dict[str, object]] = {}
    infrastructure_failures = 0
    for arm in ("off", "on") if skills == "both" else (skills,):
        for run in range(runs):
            with tempfile.TemporaryDirectory(
                prefix=f"mb-agent-eval-{task}-{arm}-"
            ) as work:
                workspace = Path(work)
                home, seed, tree = (
                    workspace / name for name in ("home", "home/seed", "worktree")
                )
                started = time.monotonic()
                reasons: list[str] = []
                measured = None
                ledger: Ledger | None = None
                grading = False
                try:
                    home.mkdir()
                    seed.mkdir()
                    environment = clean_environment(home)
                    required(
                        [sys.executable, str(task_root / "setup")],
                        seed,
                        environment,
                    )
                    required(["git", "init", "-q", "-b", "main"], seed, environment)
                    write_new(
                        seed / "skills.lock.yml", (root / "skills.lock.yml").read_text()
                    )
                    if arm == "on":
                        required(
                            [
                                sys.executable,
                                "-m",
                                "metrics_book",
                                "skills",
                                "sync",
                                "--json",
                            ],
                            seed,
                            environment,
                        )
                    if not safe_worktree(seed):
                        raise EvalError("unsafe task setup")
                    shutil.copytree(seed, tree)
                    command = agent_command(
                        agent,
                        "Read AGENTS.md before editing.\n\n"
                        + (task_root / "task.md").read_text(),
                    )
                    with containers(image, tree, agent, command, agent_credentials) as (
                        name,
                        proxy,
                    ):
                        try:
                            completed = run_agent(name, tree, events=True)
                        finally:
                            ledger = read_ledger(proxy, tree)
                        reasons, measured = agent_result(completed, tree, agent, ledger)
                    if measured and not reasons:
                        grading = True
                        document = run_grader(
                            image,
                            tree,
                            task_root,
                            workspace / "verdict",
                            name.removesuffix("-agent"),
                            seed,
                        )
                        reasons.extend(verdict_reasons(document))
                except UnsafeWorktreeError:
                    reasons.append("unsafe_worktree")
                except (EvalInfrastructureError, EvalError) as error:
                    message = str(
                        EvalNetworkError(
                            "\n".join([str(error), *getattr(error, "__notes__", [])])
                        )
                    )
                    for secret in agent_credentials.values():
                        message = message.replace(secret, "[redacted]")
                    print(message, file=sys.stderr)
                    reasons.append("infrastructure_unavailable")
                    infrastructure_failures += 1
                except (OSError, RuntimeError) as error:
                    for note in getattr(error, "__notes__", []):
                        print(str(EvalInfrastructureError(note)), file=sys.stderr)
                    reasons.append("agent_failed")
                except subprocess.TimeoutExpired:
                    reasons.append("timeout")
                except (ValueError, KeyError, TypeError):
                    reasons.append(
                        "grader_output_invalid" if grading else "agent_failed"
                    )
                if ledger and ledger.cap_reached:
                    reasons.append("token_cap_reached")
                rows.append(
                    {
                        "skills": arm,
                        "run": run + 1,
                        "worktree": str(tree),
                        "passed": None
                        if "infrastructure_unavailable" in reasons
                        else not reasons,
                        "reasons": reasons,
                        # Without a finished measurement this is a lower bound.
                        "tokens": measured.tokens
                        if measured
                        else ledger.tokens
                        if ledger
                        else None,
                        "tokens_complete": measured is not None,
                        "provider_errors": ledger.provider_errors if ledger else None,
                        "refused_requests": sum(ledger.refused.values())
                        if ledger
                        else None,
                        "cost_micro_usd": measured.cost_micro_usd if measured else None,
                        "turns": measured.turns if measured else None,
                        "duration_ms": int((time.monotonic() - started) * 1000),
                    }
                )
        arms[arm] = summarize(rows, arm, runs)
    report, path = write_report(
        state, dict(task=task, agent=agent, token_cap=cap, runs=rows, arms=arms)
    )
    count = infrastructure_failures
    if count:
        refusal = refuse(
            codes.CHECK_RUN,
            f"{count} eval cases lack infrastructure; "
            f"results saved to {path.relative_to(root)}",
            field="docker",
            value=count,
            suggestion="Check Docker; for exhausted pools set MB_EVAL_SUBNET_POOL "
            "to an unused private IPv4 CIDR",
        )
        refusal.changed = (str(path.relative_to(root)),)
        refusal.details = report
        raise refusal
    return report, path


def agent_result(
    completed: subprocess.CompletedProcess[str],
    tree: Path,
    agent: str,
    ledger: Ledger | None = None,
) -> tuple[list[str], Usage | None]:
    reasons: list[str] = []
    measured = None
    if completed.returncode:
        reasons.append("agent_failed")
    try:
        measured = usage(agent, completed.stdout)
        if ledger is not None:
            measured = proxy_usage(ledger, measured)
    except MissingUsageError:
        measured = None
        if not completed.returncode:
            reasons.append("agent_failed")
    except (ValueError, KeyError, TypeError, ArithmeticError):
        measured = None
        if not completed.returncode:
            reasons.append("agent_usage_invalid")
    if not safe_worktree(tree):
        reasons.append("unsafe_worktree")
    return reasons, measured


def verdict_reasons(document: dict[str, Any]) -> list[str]:
    if document["passed"] is False and document.get("reasons") == [
        "infrastructure_unavailable"
    ]:
        raise EvalInfrastructureError("grader dependency setup is unavailable")
    reasons = report_reasons(document.get("reasons"))
    if document["passed"] is not True and "grader_killed" not in reasons:
        return ["grader_failed", *reasons]
    return reasons


def summarize(rows: list[dict[str, object]], arm: str, runs: int) -> dict[str, object]:
    selected = [row for row in rows if row["skills"] == arm]
    graded = [row for row in selected if row["passed"] is not None]
    incomplete = sum(row.get("tokens_complete") is not True for row in selected)
    summary: dict[str, object] = {
        "pass_rate": sum(row["passed"] is True for row in graded) / len(graded)
        if graded
        else None,
        "runs": runs,
        "graded_runs": len(graded),
        "excluded_runs": len(selected) - len(graded),
        "unmeasured_runs": sum(row["cost_micro_usd"] is None for row in selected),
        "unmeasured_token_runs": incomplete,
        "tokens_complete": not incomplete,
    }
    for key in ("tokens", "cost_micro_usd", "turns", "duration_ms"):
        values = [row[key] for row in selected]
        summary[key] = sum(value for value in values if isinstance(value, int))

    return summary


def write_report(state: Path, report: dict[str, Any]) -> tuple[dict[str, Any], Path]:
    path = state / f"{datetime.now(UTC):%Y%m%dT%H%M%S%fZ}.json"
    temporary = path.with_suffix(".tmp")
    write_new(temporary, json.dumps(report, indent=2) + "\n")
    temporary.replace(path)
    return report, path


def same_metrics(root: Path, seed: Path) -> bool:
    from metrics_book.semantic_rules.aml import AmlReadError, read_repo

    def metrics(folder: Path) -> set[tuple[str, str, str | None]]:
        return {
            (b.name, f.name, f.definition)
            for b in read_repo(folder)
            for f in b.fields
            if f.kind == "metric"
        }

    original = metrics(seed)
    try:
        return metrics(root) == original
    except AmlReadError:
        return False


def prepare_grading(root: Path, seed: Path, copy: Path, name: str) -> None:
    if not safe_worktree(root):
        raise UnsafeWorktreeError("unsafe grading tree")

    def ignore(directory: str, names: list[str]) -> list[str]:
        excluded = PROTECTED - {"dbt_packages"}
        if folded(Path(directory).relative_to(root).as_posix()) == "transform":
            excluded.add("dbt_packages")
        return [
            n
            for n in names
            if folded(n) in excluded or Path(directory) / n == copy.parent
        ]

    shutil.copytree(root, copy, dirs_exist_ok=True, ignore=ignore)
    for path in (*seed.rglob(".gitignore"), *seed.rglob(".gitattributes")):
        target = copy / path.relative_to(seed)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(path, target)
    prepare_check_settings(root, seed, copy)
    if (copy / "transform/dbt_project.yml").exists():
        for item in ("dbt_packages", "package-lock.yml"):
            target = copy / "transform" / item
            if target.is_dir():
                shutil.rmtree(target)
            elif target.is_file():
                target.unlink()
            source = f"{name}:/opt/eval-cache/transform/{item}"
            if run_command(
                ["docker", "cp", source, str(target)], seed, timeout=600
            ).returncode:
                raise EvalError("cannot prepare pinned dbt packages")


def prepare_check_settings(root: Path, seed: Path, copy: Path) -> None:
    from metrics_book.project import ProjectError, parse_yaml

    matches = True
    if (seed / "stack.yml").exists():
        import yaml

        original = parse_yaml("stack.yml", (seed / "stack.yml").read_text())
        try:
            settings = parse_yaml("stack.yml", (copy / "stack.yml").read_text())
            matches = settings["checks"] == original["checks"]
            settings["checks"] = original["checks"]
        except (OSError, ProjectError, KeyError, TypeError):
            settings, matches = original, False
        if not matches:
            (copy / "stack.yml").write_text(yaml.safe_dump(settings))
    (copy / ".mb-eval-checks").write_text(json.dumps(matches))
    if (copy / "transform/dbt_project.yml").exists():
        try:
            original = parse_yaml(
                "dbt_project.yml", (seed / "transform/dbt_project.yml").read_text()
            )
            if not isinstance(original, dict):
                raise TypeError("dbt_project.yml")
        except (OSError, ProjectError, TypeError):
            # The seed has no dbt project, so the one the agent added is refused,
            # and there are no seeded model or seed folders to compare with.
            (copy / ".mb-eval-checks").write_text(json.dumps("dbt_project.yml"))
            return
        try:
            actual = parse_yaml(
                "dbt_project.yml", (root / "transform/dbt_project.yml").read_text()
            )
            for key in actual.keys() | original.keys():
                if key.endswith(("-path", "-paths")) and actual.get(
                    key
                ) != original.get(key):
                    (copy / ".mb-eval-checks").write_text(
                        json.dumps(f"dbt_project.yml: {key}")
                    )
        except (OSError, ProjectError, AttributeError, TypeError):
            (copy / ".mb-eval-checks").write_text(json.dumps("dbt_project.yml"))
        paths = {
            p.relative_to(base)
            for base in (root, seed)
            for p in (base / "transform").rglob("*")
            if p.is_file() and "dbt_packages" not in p.parts
        }
        for path in paths:
            original_path, changed = seed / path, root / path
            csv = path.suffix.casefold() == ".csv"
            folders = original.get(
                "seed-paths" if csv else "model-paths", ["seeds" if csv else "models"]
            )
            if not any(path.is_relative_to(Path("transform") / p) for p in folders):
                continue
            code = "eval_python_model"
            if path.suffix.casefold() == ".csv":
                if (
                    original_path.is_file()
                    and changed.is_file()
                    and filecmp.cmp(original_path, changed, shallow=False)
                ):
                    continue
                code = "eval_seed_changed"
            elif path.suffix.casefold() != ".py" or not changed.is_file():
                continue
            (copy / ".mb-eval-checks").write_text(json.dumps(code))
        for item in ("packages.yml", "package-lock.yml"):
            original, changed = seed / "transform" / item, root / "transform" / item
            if original.is_file() != changed.is_file() or (
                original.is_file() and not filecmp.cmp(original, changed, shallow=False)
            ):
                (copy / ".mb-eval-checks").write_text(json.dumps(item))


def task_verdict(passed: bool | Callable[[], bool], reason: str, verdict: Path) -> None:
    from metrics_book.agent_evals.grading import checked, write_verdict

    reasons = task_reasons(checked(Path.cwd()), passed, reason)
    write_verdict(verdict, not reasons, reasons)


def task_reasons(
    checked: bool, passed: bool | Callable[[], bool], reason: str
) -> list[str]:
    if not checked:
        return ["mb_check_failed"]
    return [] if (passed() if callable(passed) else passed) else [reason]
