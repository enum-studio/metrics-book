"""A step the kernel killed for memory, said as `step.out_of_memory`.

A step ends by SIGKILL (exit code -9) for more than one reason, so the exit
alone proves nothing. The jobs container's cgroup counts the kills its own
out-of-memory killer makes (`oom_kill` in `memory.events`); when that count
rose while the step ran and the step ended by SIGKILL, the kernel took it for
memory. Each step raises its own oom_score_adj first (identity.step_command),
so the kernel's pick is the step and not the worker.
"""

import math
from pathlib import Path

from metrics_book.dbt_profile import container_memory_limit
from metrics_book.output import codes
from metrics_book_runner.refusals import StepRefusal

# The jobs container's own cgroup: Docker gives each container its namespace.
CGROUP_ROOT = Path("/sys/fs/cgroup")
SIGKILL_EXIT_CODE = -9
MIB = 2**20
GIB = 2**30


def oom_kill_count(cgroup: Path) -> int | None:
    """The out-of-memory kills the container's kernel has made so far, or None
    where the cgroup keeps no count, as on macOS or under cgroup v1."""
    try:
        text = (cgroup / "memory.events").read_text()
    except OSError:
        return None
    for line in text.splitlines():
        name, _, value = line.partition(" ")
        if name == "oom_kill" and value.strip().isdecimal():
            return int(value)
    return None


def container_peak_bytes(cgroup: Path) -> int | None:
    try:
        return int((cgroup / "memory.peak").read_text().strip())
    except (OSError, ValueError):
        return None


def fitting_jobs_memory(limit_bytes: int) -> str:
    """A MB_JOBS_MEMORY value that fits: twice the current limit, rounded up to
    a whole GiB, such as "6g" for 2,560 MiB. The jobs container cannot see the
    host's budget, so it names the value its own limit allows; `mb sizing set`
    says when the host cannot give it."""
    return f"{math.ceil(2 * limit_bytes / GIB)}g"


def out_of_memory(
    name: str,
    exit_code: int,
    *,
    kills_before: int | None,
    cgroup: Path,
    step_peak_bytes: int,
    duckdb_limit_mib: int | None,
) -> StepRefusal | None:
    """The refusal for a step that ended by SIGKILL while the container's
    out-of-memory kills rose, or None for any other end."""
    if exit_code != SIGKILL_EXIT_CODE or kills_before is None:
        return None
    kills_after = oom_kill_count(cgroup)
    limit = container_memory_limit(cgroup)
    if kills_after is None or kills_after <= kills_before or limit is None:
        return None
    peak = container_peak_bytes(cgroup)
    fit = fitting_jobs_memory(limit)
    seen = [
        f"the step's own peak was {step_peak_bytes // MIB} MiB",
        *([f"the container's peak was {peak // MIB} MiB"] if peak else []),
        *(
            [f"DuckDB's own limit was {duckdb_limit_mib} MiB"]
            if duckdb_limit_mib is not None
            else []
        ),
    ]
    return StepRefusal(
        codes.STEP_OUT_OF_MEMORY,
        field="MB_JOBS_MEMORY",
        value=limit // MIB,
        rule=(
            f"Step {name} was killed by the kernel for memory: the jobs "
            f"container's limit is {limit // MIB} MiB; {'; '.join(seen)}"
        ),
        suggestion=(
            f"Run mb sizing set MB_JOBS_MEMORY {fit} --env-file <the stack's "
            "env file> --project-name <project>, then mb sizing apply and "
            "recreate jobs. If mb sizing set refuses that as "
            "sizing.pins_exceed_budget, raise MB_STACK_MEMORY instead. "
            f"{fit} is twice the current limit, rounded up to a whole GiB"
        ),
    )
