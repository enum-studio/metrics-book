"""Task projects cut down to the inventory package, for whole runs of the grader.

The grader lints, compiles and builds every dbt model of a project more than once,
on one processor. A case about the grader's isolation asserts on the one file it
plants, so it proves the same on six models as on the whole template.
"""

from pathlib import Path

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


def trim_task_setup(task: Path) -> None:
    """Makes the setup of a test's own copy of a task leave a trimmed project."""
    setup = task / "setup"
    setup.write_text(
        setup.read_text()
        + "\nimport sys\nfrom pathlib import Path\n"
        + f"sys.path.insert(0, {str(TESTS)!r})\n"
        + "from agent_evals.grader_support import trim_capture_project\n"
        + "trim_capture_project(Path.cwd())\n"
    )
