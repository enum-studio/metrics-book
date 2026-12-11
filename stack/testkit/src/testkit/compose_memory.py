"""A compose memory limit read from the YAML as typed, for tests that sum or
compare limits."""

import re

from metrics_book.sizing import ANFRA, JOBS

JOBS_MEMORY = JOBS.memory_expression
JOBS_CPUS = JOBS.cpus_expression
ANFRA_MEMORY = ANFRA.memory_expression
ANFRA_CPUS = ANFRA.cpus_expression
_SIZED = {
    expression: f"{service.floor_memory_mib}m"
    for service in (JOBS, ANFRA)
    for expression in (service.memory_expression,)
}


def memory_mib(value: str) -> int:
    """A memory limit such as "320m" or "2g" in MiB. The jobs and anfra limits,
    `${MB_JOBS_MEMORY:-${MB_HOST_JOBS_MEMORY:-<floor>}}` and anfra's alike,
    resolve to their floor, as on a host nobody sized; any other interpolation
    raises ValueError."""
    value = _SIZED.get(value, value)
    if not re.fullmatch(r"\d+[mg]", value):
        raise ValueError(f"not a plain memory limit: {value!r}")
    return int(value[:-1]) * (1024 if value.endswith("g") else 1)
