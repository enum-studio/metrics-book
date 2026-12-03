"""Check deterministic monitoring output, including deleted project files."""

import argparse
import json
import sys
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

from metrics_book.checks.containers import Stack
from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.monitoring_config import main as check_rendering
from metrics_book.monitoring_paths import MONITORING, RUNTIME

SOURCE_ROOT = Path(__file__).resolve().parents[5]
SYNC_ASSETS = SOURCE_ROOT / "apps/cli/scripts/sync_assets.py"
SOURCE_TESTS = Path("stack/monitoring/tests")


def is_core_monitoring_asset(path: Path) -> bool:
    return (
        Path.cwd().resolve() == SOURCE_ROOT
        and SYNC_ASSETS.is_file()
        and not Path("stack.yml").exists()
        and (
            path
            in {
                Path("stack/compose.yml"),
                Path("apps/cli/scripts/sync_assets.py"),
                Path("apps/cli/src/metrics_book/assets/definition_paths.json"),
                Path("apps/api/src/services/definition-paths.json"),
            }
            or path.as_posix().startswith(
                (
                    "stack/monitoring/",
                    "apps/cli/src/metrics_book/checks/monitoring",
                    "apps/cli/src/metrics_book/monitoring_",
                    "apps/cli/src/metrics_book/dev/",
                    "apps/cli/tests/check/test_monitoring_",
                    "apps/cli/src/metrics_book/assets/stack/monitoring/",
                )
            )
        )
    )


def is_core_monitoring_source(path: Path) -> bool:
    return is_core_monitoring_asset(path) and (SOURCE_ROOT / SOURCE_TESTS).is_dir()


register(
    Check(
        "monitoring_tests",
        "monitoring",
        words(
            f"uv run --frozen pytest -q {SOURCE_TESTS} "
            f"--ignore={SOURCE_TESTS}/test_monitoring_end_to_end.py"
        ),
        is_core_monitoring_source,
        needs_all=True,
        required=True,
        # Its compose proof keeps up the restarts_only services alone.
        stacks=(Stack("stack/compose.yml", ("restarts_only",), profiled_only=True),),
    )
)


def roots_for(path: Path) -> tuple[Path, ...]:
    if (parent := project_root(path)) is not None:
        relative = path.relative_to(parent)
        if relative in (
            Path("stack.yml"),
            Path("perf/budgets.yml"),
            Path("compose.yml"),
        ) or relative.is_relative_to(MONITORING):
            return (parent,)
        return ()
    if (
        not Path("stack.yml").is_file()
        and Path("examples/ecommerce/stack.yml").is_file()
        and path.as_posix().startswith(
            (
                "stack/monitoring/",
                "apps/cli/src/metrics_book/monitoring_",
                "apps/cli/src/metrics_book/assets/stack/monitoring/",
            )
        )
    ):
        return (Path("examples/ecommerce"),)
    return ()


def is_monitoring_input(path: Path) -> bool:
    return bool(roots_for(path))


register(
    Check(
        "monitoring_assets",
        "monitoring",
        (sys.executable, "-I", str(SYNC_ASSETS), "--check"),
        is_core_monitoring_asset,
    )
)
register(
    Check(
        "monitoring_config",
        "monitoring",
        (sys.executable, "-I", "-m", "metrics_book.checks.monitoring", "{files}"),
        is_monitoring_input,
        required=True,
    )
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()
    failed = False
    for project in dict.fromkeys(
        root for path in args.paths for root in roots_for(path)
    ):
        destination = project / RUNTIME
        output = StringIO()
        with redirect_stdout(output):
            exit_code = check_rendering(
                [
                    "--project-root",
                    str(project),
                    "--destination",
                    str(destination),
                    "--check",
                    "--json",
                ]
            )
        result = json.loads(output.getvalue())
        for refusal in result["refusals"]:
            print(
                json.dumps(
                    {
                        "file": str(destination),
                        "line": 0,
                        "what": refusal["rule"],
                        **refusal,
                    }
                )
            )
        failed |= exit_code != 0
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
