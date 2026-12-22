"""Keep the dbt memory bound at production volume."""

import json

from e2e_support import E2eStack, JobRun, run

from metrics_book.dev.stack import SIZING_ENV_FILE
from metrics_book.sizing import memory_mib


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
    # mb dev up sized jobs from this Docker host, as mb sizing apply sizes a
    # deployment, and the scale_1 group pins it at the 8 GiB host's 2560m
    # (e2e_support.running_stack); the container enforces that size.
    sized = dict(
        line.split("=", 1)
        for line in (stack.root / SIZING_ENV_FILE).read_text().splitlines()
        if line and not line.startswith("#")
    )
    assert enforced == {
        "memory": memory_mib(sized["MB_HOST_JOBS_MEMORY"], field="jobs") * 2**20,
        "oom_killed": False,
    }
    if stack.warehouse == "postgres":
        # The build ran in Postgres, at the 8 GiB host's 1 GiB the scale_1 group
        # pins, with the memory settings mb sizing derived from that limit.
        postgres = stack.compose("ps", "--quiet", "postgres").strip()
        server = json.loads(
            run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    '{"memory":{{.HostConfig.Memory}},'
                    '"oom_killed":{{.State.OOMKilled}},'
                    '"shm_size":{{.HostConfig.ShmSize}}}',
                    postgres,
                ]
            )
        )
        assert server == {
            "memory": memory_mib(sized["MB_HOST_POSTGRES_MEMORY"], field="pg") * 2**20,
            "oom_killed": False,
            "shm_size": memory_mib(sized["MB_HOST_POSTGRES_SHM_SIZE"], field="shm")
            * 2**20,
        }
        settings = stack.sql(
            "warehouse",
            "warehouse",
            "select name, current_setting(name) as value from unnest("
            "array['shared_buffers', 'effective_cache_size', "
            "'maintenance_work_mem', 'work_mem']) as name",
        )
        assert {row["name"]: row["value"] for row in settings} == {
            name: sized[f"MB_HOST_POSTGRES_{name.upper()}"]
            for name in (
                "shared_buffers",
                "effective_cache_size",
                "maintenance_work_mem",
                "work_mem",
            )
        }
        events = stack.compose(
            "exec", "-T", "postgres", "cat", "/sys/fs/cgroup/memory.events"
        )
        assert "oom_kill 0" in events.splitlines(), events
        peak = stack.compose(
            "exec", "-T", "postgres", "cat", "/sys/fs/cgroup/memory.peak"
        ).strip()
        # Recorded for docs/decisions/runner.md; it counts the page cache too.
        print(json.dumps({"postgres_peak_bytes": int(peak), **server}))
    if stack.warehouse == "duckdb":
        memory_limit = stack.jobs_python("""
import io, json, os, shutil, tempfile
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from dbt.cli.main import dbtRunner
from metrics_book.dbt_profile import duckdb_memory_limit, write_profile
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
budget = duckdb_memory_limit(Path("/sys/fs/cgroup"))
print(json.dumps([previews[0][0]["memory_limit"], budget]))
""")
        # The profile's budget is the one duckdb_memory_limit derives from the
        # container's own cgroup limit, whatever size the host gave it.
        shown, budget = memory_limit
        assert budget.endswith("MiB"), budget
        # DuckDB shows its setting to one decimal.
        assert abs(_gib(shown) - int(budget[:-3]) / 1024) < 0.1, (shown, budget)


def _gib(shown: str) -> float:
    """DuckDB's current_setting('memory_limit'), such as "1.5 GiB", in GiB."""
    number, unit = shown.split()
    return float(number) * {"GiB": 1, "MiB": 1 / 1024, "TiB": 1024}[unit]
