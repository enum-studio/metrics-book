"""Check or atomically write the alert rules derived from project budgets."""

import argparse
import json
import shutil
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.checks.files import is_test_fixture
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.perf.budgets import FILE, BudgetError, load_budgets
from metrics_book.perf.rules import render_rules
from metrics_book.project import ProjectError

CORE_RULES = Path("stack/monitoring/rules.yml")
PROJECT_RULES = Path(".metrics_book") / CORE_RULES
EXAMPLE = Path("examples/ecommerce")


def rules_path(root: Path) -> Path:
    core = (
        not (root / "stack.yml").is_file() and (root / EXAMPLE / "stack.yml").is_file()
    )
    return root / (CORE_RULES if core else PROJECT_RULES)


def format_rules(root: Path, *, write: bool) -> tuple[Path, bool]:
    path = rules_path(root)
    project = root / EXAMPLE if path == root / CORE_RULES else root
    budgets = load_budgets(project)
    from metrics_book.monitoring_config import (
        differing_files,
        monitoring_content,
    )
    from metrics_book.monitoring_paths import RUNTIME, validate_path

    validate_path(root, path, directory=False)
    destination = project / RUNTIME
    validate_path(project, destination, directory=True)
    content = monitoring_content(root, verify_rules=False)
    desired = render_rules(budgets).encode()
    needs_base = bool(budgets.entries) or path.exists()
    base_changed = needs_base and (not path.is_file() or path.read_bytes() != desired)
    changed = base_changed or bool(differing_files(project, destination, content))
    if write and changed:
        _write_outputs(project, path, destination, content, desired, base_changed)
    return path, changed


def _write_outputs(
    project: Path,
    path: Path,
    destination: Path,
    content: dict[str, str],
    desired: bytes,
    base_changed: bool,
) -> None:
    from metrics_book.monitoring_config import write_monitoring

    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        staging = Path(temporary)
        runtime = staging / "runtime"
        write_monitoring(project, runtime, content)
        outputs = [(destination, runtime)]
        if base_changed:
            rules = staging / "rules.yml"
            rules.write_bytes(desired)
            rules.chmod(0o644)
            outputs.append((path, rules))
        moved: list[tuple[Path, Path]] = []
        installed: list[Path] = []
        try:
            for index, (target, _) in enumerate(outputs):
                if target.exists():
                    backup = staging / f"previous-{index}"
                    target.rename(backup)
                    moved.append((target, backup))
            for target, pending in outputs:
                target.parent.mkdir(parents=True, exist_ok=True)
                pending.rename(target)
                installed.append(target)
        except OSError:
            for target in reversed(installed):
                if target.is_dir():
                    shutil.rmtree(target)
                else:
                    target.unlink()
            for target, backup in reversed(moved):
                backup.rename(target)
            raise


def roots_for(path: Path) -> tuple[Path, ...]:
    if is_test_fixture(path):
        return ()
    for parent in path.parents:
        if (parent / "stack.yml").is_file():
            if path.relative_to(parent) not in (
                Path(FILE),
                Path("stack.yml"),
                PROJECT_RULES,
            ) and not path.is_relative_to(
                parent / ".metrics_book/stack/monitoring/runtime"
            ):
                return ()
            if parent == EXAMPLE and Path("apps/cli/pyproject.toml").is_file():
                return (Path("."), parent)
            return (parent,)
    if path == CORE_RULES or path.as_posix().startswith(
        "apps/cli/src/metrics_book/perf/"
    ):
        return (Path("."),) if (EXAMPLE / "stack.yml").is_file() else ()
    return ()


def needs_rules(path: Path) -> bool:
    for root in roots_for(path):
        try:
            if format_rules(root, write=False)[1]:
                return True
        except (ProjectError, OSError):
            return True
    return False


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    from metrics_book.monitoring_config import MonitoringError

    roots = dict.fromkeys(root for path in arguments.paths for root in roots_for(path))
    failed = False
    for root in roots:
        budget_path = root / (
            EXAMPLE / FILE if rules_path(root) == root / CORE_RULES else FILE
        )
        try:
            path, changed = format_rules(root, write=arguments.write)
            if not changed or arguments.write:
                continue
            message = "Budget alert rules are missing or stale"
            refusal = Refusal(
                codes.PERF_RULES_STALE,
                path.as_posix(),
                "differs",
                "Alert rules must be derived from valid project budgets",
                "run mb fmt",
            )
        except BudgetError as error:
            path = budget_path
            refusal, message = error.refusal, str(error)
        except MonitoringError as error:
            path = budget_path.parent.parent / "stack.yml"
            refusal = error.refusal
            message = refusal.rule
        except ProjectError as error:
            path = budget_path.parent.parent / "stack.yml"
            message = str(error)
            refusal = Refusal(
                codes.MONITORING_SETTING_INVALID,
                path.as_posix(),
                None,
                message,
                "Fix stack.yml, then run mb fmt",
            )
        except OSError as error:
            path = budget_path
            message = str(error)
            refusal = Refusal(
                codes.PERF_RULES_INVALID,
                path.as_posix(),
                None,
                message,
                "Fix perf/budgets.yml, then run mb fmt",
            )
        finding = {
            "file": path.as_posix(),
            "line": 0,
            "what": message,
            **asdict(refusal),
        }
        print(
            json.dumps(finding) if arguments.json else f"{path}: {message}; run mb fmt"
        )
        failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
