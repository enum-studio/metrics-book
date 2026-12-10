"""Keep the dbt memory bound at production volume."""

import json

from e2e_support import E2eStack, JobRun, run


def test_the_dbt_build_stays_under_its_memory_bound(
    stack: E2eStack, first_run: JobRun
) -> None:
    steps = [s for s in stack.steps(first_run.id) if s["kind"] == "dbt_build"]
    # On duckdb the lake steps run as dbt_build too, under the same memory limit
    # (docs/specs/2026-12-09-ducklake-marts.md, D9), so every one must pass.
    assert [s["name"] for s in steps].count("dbt build") == 1
    assert [(s["name"], s["status"]) for s in steps if s["status"] != "passed"] == []
    assert stack.sql(
        "jobs_rw", "metrics_book", "select id from run where job = %s", ("chain",)
    ) == [{"id": first_run.id}]
    identifier = stack.compose("ps", "--quiet", "jobs").strip()
    enforced = json.loads(
        run(
            [
                "docker",
                "inspect",
                "--format",
                '{"memory":{{.HostConfig.Memory}},"oom_killed":{{.State.OOMKilled}}}',
                identifier,
            ]
        )
    )
    assert enforced == {"memory": 2560 * 2**20, "oom_killed": False}
    if stack.warehouse == "duckdb":
        memory_limit = stack.jobs_python("""
import io, json, os, shutil, tempfile
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from dbt.cli.main import dbtRunner
from metrics_book.dbt_profile import write_profile
from metrics_book.project import load_project
from metrics_book_runner.warehouses import load_warehouse
project = load_project()
os.environ["MB_RUN_ID"] = "00000000-0000-0000-0000-000000000001"
previews = []
def observe(event):
    if event.info.name == "ShowNode":
        previews.append(json.loads(event.data.preview))
target = load_warehouse(project.stack.warehouse).dbt_target()
# Only the memory setting is read: leave the lake the build lane owns unattached.
target.pop("attach")
target.pop("extensions")
with tempfile.TemporaryDirectory(dir=Path(target["path"]).parent) as directory:
    root = Path(directory)
    database = root / "build.duckdb"
    shutil.copyfile(target["path"], database)
    target["path"] = str(database)
    write_profile(root, target, "prod")
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        result = dbtRunner(callbacks=[observe]).invoke([
            "show", "--inline",
            "select current_setting('memory_limit') as memory_limit",
            "--output", "json", "--project-dir", str(project.root / "transform"),
            "--profiles-dir", directory, "--target-path", str(root / "target"),
            "--log-path", str(root / "logs"),
        ])
    assert result.success, result.exception
assert len(previews) == 1, previews
print(json.dumps(previews[0][0]["memory_limit"]))
""")
        assert memory_limit == "1.5 GiB"
