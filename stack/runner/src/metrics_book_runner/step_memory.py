"""A step the kernel killed for memory, said as `step.out_of_memory`.

A step ends by SIGKILL (exit code -9) for more than one reason, so the exit
alone proves nothing. The jobs container's cgroup v2 `memory.events` counts
two things: `oom`, each time the container reached its own limit and the
kernel's out-of-memory killer ran for it, and `oom_kill`, each process of the
container any out-of-memory killer took, the host's global one included.

A SIGKILL while both rose is the container's limit: the refusal names it and a
limit that fits. A SIGKILL while only `oom_kill` rose is the host running out
of memory, which a larger container limit would make worse, so that refusal
suggests none. Each step raises its own oom_score_adj as it starts
(identity.step_command), so the kernel picks a step before the worker.

This is a diagnosis, not proof: a step can OOM-kill a child of its own and
then end by SIGKILL, and is told it ran out of memory.
"""

import math
from collections.abc import Callable
from pathlib import Path
from typing import NamedTuple

from metrics_book.dbt_profile import container_memory_limit
from metrics_book.output import codes
from metrics_book_runner.refusals import StepRefusal
from metrics_book_runner.warehouses import EngineLimit

# The jobs container's own cgroup: Docker gives each container its namespace.
CGROUP_ROOT = Path("/sys/fs/cgroup")
SIGKILL_EXIT_CODE = -9
MIB = 2**20
GIB = 2**30


class MemoryEvents(NamedTuple):
    """The container's own out-of-memory events, then the kills by any
    out-of-memory killer, from cgroup v2 `memory.events`."""

    oom: int
    oom_kill: int


def memory_events(cgroup: Path) -> MemoryEvents | None:
    """The counts so far, or None where the cgroup keeps no count, as on
    macOS or under cgroup v1."""
    try:
        text = (cgroup / "memory.events").read_text()
    except OSError:
        return None
    counts: dict[str, int] = {}
    for line in text.splitlines():
        name, _, value = line.partition(" ")
        if value.strip().isdecimal():
            counts[name] = int(value)
    if "oom" not in counts or "oom_kill" not in counts:
        return None
    return MemoryEvents(counts["oom"], counts["oom_kill"])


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


RESIZE = (
    "mb sizing apply --to <the sized file> --env-file <the stack's env file> "
    "--project-name <the stack's compose project>, then recreate jobs and anfra "
    "with dc up -d jobs anfra (deploy/vm.md)"
)


def out_of_memory(
    name: str,
    exit_code: int,
    *,
    events_before: MemoryEvents | None,
    cgroup: Path,
    step_peak_bytes: int,
    engine_limit: Callable[[], EngineLimit | None],
) -> StepRefusal | None:
    """The refusal for a step that ended by SIGKILL while an out-of-memory
    killer took a process of the container, or None for any other end.
    engine_limit is called only then."""
    if exit_code != SIGKILL_EXIT_CODE or events_before is None:
        return None
    events_after = memory_events(cgroup)
    if events_after is None or events_after.oom_kill <= events_before.oom_kill:
        return None
    limit = container_memory_limit(cgroup)
    peak = container_peak_bytes(cgroup)
    seen = [
        f"the step's own peak was {step_peak_bytes // MIB} MiB",
        *([f"the container's peak was {peak // MIB} MiB"] if peak else []),
    ]
    if events_after.oom <= events_before.oom:
        return StepRefusal(
            codes.STEP_HOST_OUT_OF_MEMORY,
            field="host.memory_mib",
            value=None,
            rule=(
                f"Step {name} was killed by the host's out-of-memory killer: the "
                "jobs container stayed under its own limit"
                + ("" if limit is None else f" of {limit // MIB} MiB")
                + f"; {'; '.join(seen)}"
            ),
            suggestion=(
                "Free memory on the host. mb sizing apply leaves room for what "
                f"else runs there: rerun {RESIZE}. A larger MB_JOBS_MEMORY "
                "would make this worse"
            ),
        )
    if limit is None:
        return None
    engine = engine_limit()
    if engine is not None:
        bound = "at most " if engine.at_most else ""
        seen.append(f"{engine.label} was {bound}{engine.mib} MiB")
    fit = fitting_jobs_memory(limit)
    return StepRefusal(
        codes.STEP_OUT_OF_MEMORY,
        field="MB_JOBS_MEMORY",
        value=limit // MIB,
        rule=(
            f"Step {name} was killed by the kernel for memory: the jobs "
            f"container's limit is {limit // MIB} MiB; {'; '.join(seen)}"
        ),
        suggestion=(
            f"Run mb sizing set MB_JOBS_MEMORY {fit} --env-file <the stack's env "
            "file> --project-name <the stack's compose project>, then "
            f"{RESIZE}. If mb sizing set refuses that as "
            "sizing.pins_exceed_budget, raise MB_STACK_MEMORY instead. "
            f"{fit} is twice the current limit, rounded up to a whole GiB"
        ),
    )
