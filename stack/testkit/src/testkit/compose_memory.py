"""A compose memory limit read from the YAML as typed, for tests that sum or
compare limits."""

import re

JOBS_MEMORY = "${MB_JOBS_MEMORY:-2560m}"
_INTERPOLATED = re.compile(r"^\$\{MB_JOBS_MEMORY:-(\d+[mg])\}$")


def memory_mib(value: str) -> int:
    """A memory limit such as "320m" or "2g" in MiB. `${MB_JOBS_MEMORY:-<default>}`
    resolves to its default, as with the variable unset; any other
    interpolation raises ValueError."""
    if match := _INTERPOLATED.match(value):
        value = match[1]
    if not re.fullmatch(r"\d+[mg]", value):
        raise ValueError(f"not a plain memory limit: {value!r}")
    return int(value[:-1]) * (1024 if value.endswith("g") else 1)
