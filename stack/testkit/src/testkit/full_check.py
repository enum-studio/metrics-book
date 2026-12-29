"""mb check --all of a project, less the checks that run dbt.

On a project mb init makes, six dbt checks run one after another and take 200 of
the 226 seconds. They are given transform/ alone. A test whose project differs from
a fully checked one outside transform/ learns nothing from running them again, so it
runs every other check that --all plans, by name. --only plans as --all does: the
same files, the same input validation and the same refusals before the first check.
"""

import json
import subprocess
from pathlib import Path

DBT_RUNS = frozenset(
    {
        "dbt_catalog",
        "dbt_dialect",
        "dbt_project_evaluator",
        "dbt_rules",
        "sqlfluff_lint",
        "staging_contracts",
    }
)


def check_without_dbt(mb: Path, project: Path) -> list[str]:
    """The mb arguments that run every check --all plans for project but DBT_RUNS.

    It fails when --all plans none of a name in DBT_RUNS, or gives one a file outside
    transform/, so a renamed or widened check comes back into the run."""
    result = subprocess.run(
        [str(mb), "check", "--all", "--dry-run", "--json"],
        cwd=project,
        check=True,
        capture_output=True,
        text=True,
    )
    planned = {
        each["name"]: each["argv"] for each in json.loads(result.stdout)["planned"]
    }
    assert planned.keys() >= DBT_RUNS, sorted(DBT_RUNS - planned.keys())
    for name in DBT_RUNS:
        outside = [
            argument
            for argument in planned[name]
            if not Path(argument).is_absolute()
            and (project / argument).is_file()
            and not argument.startswith("transform/")
        ]
        assert not outside, (name, outside)
    kept = [name for name in planned if name not in DBT_RUNS]
    return ["check", *(part for name in kept for part in ("--only", name))]
