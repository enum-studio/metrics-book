"""Task projects cut down for whole runs of the grader.

The grader lints, compiles and builds every dbt model of a project more than once,
and runs mb check on it twice, on one processor. A case about the grader's isolation
asserts on the one file it plants, so it proves the same on the inventory package's
six models as on the whole template, and with the checks it does not name turned off.
"""

from pathlib import Path

import yaml
from agent_evals.grader_support import trim_capture_project
from agent_evals.test_tasks import fresh_solution

TESTS = Path(__file__).resolve().parents[1]


def trimmed_solution(
    tmp_path: Path, task: str, bad: str | None = "untouched"
) -> tuple[Path, Path]:
    """fresh_solution's seed and tree, each a copy of the test's own, trimmed."""
    seed, tree = fresh_solution(tmp_path, task, bad)
    for project in (seed, tree):
        trim_capture_project(project)
    return seed, tree


def other_checks(selected: str) -> list[str]:
    """Every check but selected, yamllint and the required ones."""
    from metrics_book.checks import registry

    registry.load_checks()
    return [
        c.name
        for c in registry._checks
        if c.name not in (selected, "yamllint") and not c.required
    ]


def swap_settings(roots: tuple[Path, ...], selected: str) -> None:
    """Turns other_checks off in the stack.yml of each root."""
    for root in roots:
        stack = root / "stack.yml"
        settings = yaml.safe_load(stack.read_text())
        settings["checks"] = {"off": other_checks(selected)}
        stack.write_text(yaml.safe_dump(settings))


def trim_task_setup(task: Path) -> None:
    """Makes the setup of a test's own copy of a task leave a trimmed project with
    other_checks off. The agent and the grader's seed both start from it."""
    setup = task / "setup"
    setup.write_text(
        setup.read_text()
        + "\nimport sys\nfrom pathlib import Path\nimport yaml\n"
        + f"sys.path.insert(0, {str(TESTS)!r})\n"
        + "from agent_evals.grader_support import trim_capture_project\n"
        + "trim_capture_project(Path.cwd())\n"
        + "stack = Path('stack.yml')\n"
        + "settings = yaml.safe_load(stack.read_text())\n"
        + f"settings['checks'] = {{'off': {other_checks('yamllint')!r}}}\n"
        + "stack.write_text(yaml.safe_dump(settings))\n"
    )
