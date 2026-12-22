"""How much of the host the stack uses, and how it splits that among services.

Three layers, each a setting in the stack's env file with a default from the
host and bounds:

- The budget, MB_STACK_MEMORY and MB_STACK_CPUS: what the whole stack may use.
  On a server, the host less a reserve for the OS, Docker and the proxy, less
  what other containers on the same Docker daemon hold; when that leaves less
  memory than the stack's minimum, the default refuses rather than size it
  below, and a budget set by hand shares the host with them. CPU limits are
  quotas, so the CPU default keeps its floor beside them instead. Under
  `mb dev up`, half the Docker host. MB_STACK_CPU_MODE says whether jobs and
  anfra share every core of the budget, their CPU weights keeping serving
  ahead of builds (share), or split them (cap); share unless other containers
  were found.
- The split: every service but jobs, anfra, Postgres and the api keeps its
  fixed compose memory limit. The api takes a sixteenth of the budget, up to
  2 GiB, and runs as many anfra queries at once as its heap holds. The rest
  splits by the warehouse the project names in stack.yml. On postgres, where
  every build and every query runs in Postgres, anfra and jobs each get an
  eighth and Postgres the rest. On any other warehouse Postgres gets a
  sixteenth of the budget, from 1 to 16 GiB; anfra, which answers every query,
  a quarter of what is left; and jobs, where dlt and dbt build the warehouse,
  the rest. Postgres's own memory settings follow its limit. anfra runs one
  process per core of its share, at most
  8, each with an even share of its memory (MB_HOST_ANFRA_PROCESSES), because
  anfra 0.26 compiles one query at a time in each. The api, Postgres and
  Cerbos get more cores as the budget grows. Each keeps the floor that fits
  the smallest supported host, an 8 GiB VM.
- Pins, such as MB_JOBS_MEMORY, MB_ANFRA_CPUS and MB_API_CPUS: an
  operator's fixed value for one service, which must fit inside the budget.

Two limits of a load follow what the jobs container measures instead, so the
sizing names each and its rule but cannot know its value. A load's scratch
ceiling, LOAD_SCRATCH_CEILING_BYTES, is half the scratch disk's free space
above the build floor when each pipeline starts; the Docker host's disks are
out of the sizing's sight. A duckdb load's DuckDB headroom, the jobs memory it
leaves outside DuckDB, is at least DUCKDB_HEADROOM_BYTES and grows to the peak
memory the load's own process reached before it opens DuckDB, plus a margin:
a Parquet footer pyarrow decodes there can hold gigabytes.

On a duckdb warehouse each publish also needs disk: every kept run holds its
marts as Parquet and as DuckDB tables. The sizing names that rule too, and
publish refuses before it writes when the room is not there.

`mb sizing apply` writes the sized values as MB_HOST_* to an env file of its
own that compose reads after the stack env; compose takes a pin first.
Why it is sized this way: docs/decisions/runner.md, "The stack's limits follow
the host".
"""

import difflib
import itertools
import json
import math
import os
import re
import tempfile
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from metrics_book.assets import ASSETS
from metrics_book.dbt_profile import (
    DEFAULT_DUCKDB_HEADROOM_BYTES,
    DUCKDB_HEADROOM_SETTING,
    HEADROOM_RULE,
    MIN_DUCKDB_HEADROOM_BYTES,
)
from metrics_book.project.warehouse_traits import warehouse_builds_in_stack

MIB = 2**20
# A sized memory value counts as current within this much of what apply would
# write now: a neighbour container's usage moves it MiB for MiB, a kernel update
# moves the host by megabytes. mb verify's sizing check uses the same 256 MiB
# (SIZING_MEMORY_SLACK in apps/api/src/services/ops-health.ts).
SIZING_MEMORY_SLACK_MIB = 256
# The smallest supported host is an 8 GiB VM; its kernel reports a little less.
MIN_HOST_MEMORY_MIB = 7 * 1024
MIN_HOST_CPUS = 2
# What stays outside every container on a server: the OS, Docker, the proxy and
# the page cache. A sixteenth of the host, at least 1 GiB.
DEFAULT_RESERVE_MIB = 1024
RESERVE_SHARE = 16
# The smallest budget the stack is proven on: an 8 GiB host less its reserve.
# Its fixed limits and floors overcommit it, as they always have on that host.
MIN_BUDGET_MIB = MIN_HOST_MEMORY_MIB - DEFAULT_RESERVE_MIB
MIN_BUDGET_CPUS = 2
# mb dev up's budget: half the Docker host, leaving the rest to the laptop.
DEV_PERCENT = 50
# A load's scratch ceiling: measured by the load, named here
# (stack/runner/src/metrics_book_runner/jobs/load.py, scratch_ceiling).
SCRATCH_CEILING = "LOAD_SCRATCH_CEILING_BYTES"
MIN_SCRATCH_CEILING_BYTES = 8 * 1024**3
SCRATCH_CEILING_RULE = (
    "half the scratch disk's free space above BUILD_DISK_FLOOR_BYTES when the "
    "pipeline starts, at least 8 GiB"
)
# Each kept run's marts as DuckDB tables: checked by each publish, named here
# (stack/runner/src/metrics_book_runner/warehouses/serve_tables.py).
SERVED_TABLES_RULE = (
    "each kept run holds its marts as Parquet and as DuckDB tables, 0.9 to 1.8 "
    "times the Parquet; writing them needs twice the run's Parquet free above "
    "BUILD_DISK_FLOOR_BYTES, on the marts' disk and on the lake's, and both "
    "amounts when one disk holds them"
)
# What anfra's large queries may take of the disk, for all its processes together
# (stack/runner/src/metrics_book_runner/warehouses/anfra_limits.py).
ANFRA_SCRATCH_MAX = "ANFRA_SCRATCH_MAX_BYTES"
DEFAULT_ANFRA_SCRATCH_MAX_BYTES = 20 * 1024**3
ANFRA_SCRATCH_RULE = (
    "the most disk anfra's large queries spill to for one run, split evenly "
    "between its processes; a query past its share is refused"
)
# anfra's share of what the fixed services leave; jobs takes the rest.
ANFRA_SHARE = 4
# Cores jobs leaves to serving in cap mode, shared by Postgres and the api.
SERVING_CPUS = 2
# At this many cores or fewer, jobs leaves one free even in share mode.
SMALL_HOST_CPUS = 4
# The api runs one event loop, but V8's collector, libuv's pool and compression
# run beside it: a quarter of the budget's cores, from one to four. Measured on a
# 16-core host, a page read that ran 7.3 s throttled at 1 CPU ran unthrottled at 4.
API_MAX_CPUS = 4
# In cap mode anfra takes half the budget's cores: DuckDB's threads follow its
# quota, and one query's time stops falling at 4 to 8 threads (measured on a
# 16-core host), with several queries of a page in flight beside it.
ANFRA_CAP_CPU_SHARE = 2
# The api's memory: a sixteenth of the budget, from its floor to 2 GiB.
API_MEMORY_SHARE = 16
API_MEMORY_MAX_MIB = 2048
# Node gives V8 about half the container's memory (259 MiB of 512 MiB, 1,120 of
# 2,048, measured); each anfra query in flight may hold 60 MiB of it beside a
# 139 MiB base, the api's own rule in apps/api/src/semantic/engine.ts.
API_HEAP_SHARE = 2
API_BASE_HEAP_MIB = 139
API_SLOT_HEAP_MIB = 60
API_QUERY_SLOTS_MIN = 2
# anfra 0.26 compiles one query at a time in each process: one page read at 15
# queries in flight to one process ran slower than at 3. So anfra runs as
# several processes, one per core of its share up to ANFRA_PROCESSES_MAX, each
# with at least ANFRA_PROCESS_MIN_MIB, and a page reads one query per process at
# once, at least 3 (apps/api/src/services/page-read.ts). The sized slots are two
# readers' worth of that; the heap rule above still caps a smaller api.
ANFRA_PROCESSES_MAX = 8
ANFRA_PROCESS_MIN_MIB = 1536
PAGE_READ_LANES_MIN = 3
API_QUERY_SLOTS_PER_LANE = 2
# Postgres and Cerbos serve every read beside the api: a quarter of the budget's
# cores each, from their old fixed limits up to these.
SERVING_SHARE = 4
POSTGRES_MAX_CPUS = 4
CERBOS_MAX_CPUS = 2
# Postgres's memory. On a warehouse whose builds run in the stack's Postgres
# (the builds_in_stack trait) anfra and jobs each take an eighth of
# what the api and pins leave, Postgres the rest. On any other warehouse it
# holds the app's state, the audit and the rate limits: a sixteenth of the
# budget, from its old 1 GiB limit to 16 GiB, within what the other services'
# floors leave.
POSTGRES_BUILD_SHARE = 8
POSTGRES_MEMORY_SHARE = 16
POSTGRES_MEMORY_MAX_MIB = 16 * 1024
# Postgres's settings from its limit. Its connections stay at Postgres's
# default 100, which holds the api's pools (at most 72) beside jobs and anfra.
# work_mem is pgtune's data warehouse rule (github.com/le0pard/pgtune): what
# shared_buffers leaves, over three per connection, over the 2 parallel workers
# per gather, halved, so every connection's sorts and hashes fit at once. Each
# setting falls back in compose to Postgres's own default, so an unsized stack
# keeps it.
POSTGRES_MAX_CONNECTIONS = 100
POSTGRES_WORK_MEM_PER_CONNECTION = 3
POSTGRES_WORKERS_PER_GATHER = 2
POSTGRES_SHARED_BUFFERS_SHARE = 4
POSTGRES_MAINTENANCE_SHARE = 16
POSTGRES_MAINTENANCE_MIB = (64, 2048)
POSTGRES_WORK_MEM_MIB = (4, 2048)
POSTGRES_SHM_MIN_MIB = 256
# The smallest pin: below it jobs starts no build; anfra's is its compose
# memory reservation, which Docker refuses a limit under.
MIN_PIN_MIB = 512

STACK_MEMORY = "MB_STACK_MEMORY"
STACK_CPUS = "MB_STACK_CPUS"
CPU_MODE = "MB_STACK_CPU_MODE"
CPU_MODES = ("share", "cap")
HEADER = "# Written by mb sizing apply."

DEFAULT = "default from host"
OVERRIDE = "operator override"
CLAMPED = "clamped to bound"


@dataclass(frozen=True)
class CpuService:
    """A service whose CPU limit can follow the budget or a separate operator pin."""

    name: str
    floor_cpus: float

    @property
    def pin_cpus(self) -> str:
        return f"MB_{self.name.upper()}_CPUS"

    @property
    def host_cpus(self) -> str:
        return f"MB_HOST_{self.name.upper()}_CPUS"

    @property
    def cpus_expression(self) -> str:
        return (
            f"${{{self.pin_cpus}:-${{{self.host_cpus}:-{cpus_text(self.floor_cpus)}}}}}"
        )


@dataclass(frozen=True)
class Service(CpuService):
    """A service whose memory is also split and pinned within the budget."""

    floor_memory_mib: int
    min_pin_mib: int = MIN_PIN_MIB

    @property
    def pin_memory(self) -> str:
        return f"MB_{self.name.upper()}_MEMORY"

    @property
    def host_memory(self) -> str:
        return f"MB_HOST_{self.name.upper()}_MEMORY"

    @property
    def memory_expression(self) -> str:
        return (
            f"${{{self.pin_memory}:-${{{self.host_memory}:-{self.floor_memory_mib}m}}}}"
        )


JOBS = Service("jobs", floor_memory_mib=2560, floor_cpus=2)
ANFRA = Service("anfra", floor_memory_mib=2048, floor_cpus=2, min_pin_mib=1024)
API = Service("api", floor_memory_mib=512, floor_cpus=1, min_pin_mib=512)
POSTGRES = Service("postgres", floor_memory_mib=1024, floor_cpus=1, min_pin_mib=1024)
CERBOS = CpuService("cerbos", floor_cpus=0.5)
# jobs, anfra and Postgres split what the budget leaves after the api and the
# fixed services.
SIZED = (JOBS, ANFRA, POSTGRES)
MEMORY_SIZED = (JOBS, ANFRA, API, POSTGRES)
CPU_SIZED = (JOBS, ANFRA, API, POSTGRES, CERBOS)
MEMORY_NAMES = frozenset(s.host_memory for s in MEMORY_SIZED)
PINS = (*(s.pin_memory for s in MEMORY_SIZED), *(s.pin_cpus for s in CPU_SIZED))
SETTINGS = (STACK_MEMORY, STACK_CPUS, CPU_MODE, *PINS)
# Read by the api as ANFRA_QUERIES_IN_FLIGHT; follows the api's memory.
API_QUERY_SLOTS = "MB_HOST_API_QUERY_SLOTS"
# anfra's replicas, and the api's ANFRA_PROCESSES; follows anfra's cores.
ANFRA_PROCESSES = "MB_HOST_ANFRA_PROCESSES"
# Postgres's /dev/shm and memory settings, each from its memory limit: the
# variable compose reads, and Postgres's own default it falls back to.
POSTGRES_SHM_SIZE = "MB_HOST_POSTGRES_SHM_SIZE"
POSTGRES_SETTINGS = {
    "shared_buffers": ("MB_HOST_POSTGRES_SHARED_BUFFERS", "128MB"),
    "effective_cache_size": ("MB_HOST_POSTGRES_EFFECTIVE_CACHE_SIZE", "4GB"),
    "maintenance_work_mem": ("MB_HOST_POSTGRES_MAINTENANCE_WORK_MEM", "64MB"),
    "work_mem": ("MB_HOST_POSTGRES_WORK_MEM", "4MB"),
}
SIZED_VARIABLES = (
    *(s.host_memory for s in MEMORY_SIZED),
    *(s.host_cpus for s in CPU_SIZED),
    API_QUERY_SLOTS,
    ANFRA_PROCESSES,
    POSTGRES_SHM_SIZE,
    *(variable for variable, _ in POSTGRES_SETTINGS.values()),
)
# Every name the sizing owns: the stack's secrets manifest reserves them all.
VARIABLES = (*SETTINGS, *SIZED_VARIABLES)


class SizingError(ValueError):
    """A value the sizing cannot use: which rule it broke, and what would pass."""

    def __init__(
        self,
        message: str,
        *,
        kind: str,
        field: str,
        value: object,
        rule: str,
        suggestion: str,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.field = field
        self.value = value
        self.rule = rule
        self.suggestion = suggestion


@dataclass(frozen=True)
class Host:
    memory_mib: int
    cpus: int
    source: str


@dataclass(frozen=True)
class Neighbour:
    """A container on the same Docker daemon outside this stack."""

    name: str
    memory_mib: int
    cpus: float
    source: str  # "limit" or "usage"


@dataclass(frozen=True)
class Value:
    """One sized number: what is used, why, and its bounds."""

    value: float
    source: str
    rule: str
    min: float
    max: float
    setting: str | None = None

    def document(self) -> dict[str, object]:
        return {
            "value": self.value,
            "source": self.source,
            "rule": self.rule,
            "min": self.min,
            "max": self.max,
            "setting": self.setting,
        }


NO_PROJECT = "no stack.yml found from here; sized for a warehouse that builds elsewhere"


@dataclass(frozen=True)
class Sizing:
    host: Host
    deployment: str  # "server" or "dev"
    project: str | None
    neighbours: tuple[Neighbour, ...]
    reserve_mib: int
    fixed_mib: int
    budget_memory: Value
    budget_cpus: Value
    cpu_mode: str
    cpu_mode_source: str
    services: Mapping[str, Mapping[str, Value]] = field(default_factory=dict)
    warehouse: str | None = None
    warehouse_source: str = NO_PROJECT

    def variables(self) -> dict[str, str]:
        """The sized values, by the names compose reads them under. anfra's
        memory and cores are each process's: compose limits every replica."""
        found = {}
        anfra = self.services[ANFRA.name]
        for service in MEMORY_SIZED:
            limit = (
                anfra["process_memory_mib"].value
                if service is ANFRA
                else self.services[service.name]["memory_mib"].value
            )
            found[service.host_memory] = f"{int(limit)}m"
        for cpu_service in CPU_SIZED:
            limit = (
                anfra["process_cpus"].value
                if cpu_service is ANFRA
                else self.services[cpu_service.name]["cpus"].value
            )
            found[cpu_service.host_cpus] = cpus_text(limit)
        found[API_QUERY_SLOTS] = str(int(self.services[API.name]["query_slots"].value))
        found[ANFRA_PROCESSES] = str(int(anfra["processes"].value))
        found.update(postgres_variables(self.services[POSTGRES.name]))
        return found

    def env_file(self) -> str:
        lines = [
            HEADER,
            f"# Sized from {self.host.memory_mib} MiB and {self.host.cpus} CPUs "
            f"({self.host.source}) for a budget of",
            f"# {int(self.budget_memory.value)} MiB and "
            f"{cpus_text(self.budget_cpus.value)} CPUs, CPU mode "
            f"{self.cpu_mode}. Never edit it: change a setting",
            "# with mb sizing set, then rerun mb sizing apply. mb sizing show "
            "--json says why.",
            *(f"{name}={value}" for name, value in self.variables().items()),
        ]
        return "\n".join(lines) + "\n"

    def document(self) -> dict[str, object]:
        return {
            "host": {
                "memory_mib": self.host.memory_mib,
                "cpus": self.host.cpus,
                "source": self.host.source,
            },
            "deployment": self.deployment,
            "project": self.project,
            "warehouse": {
                "value": self.warehouse,
                "source": self.warehouse_source,
                "rule": (
                    "stack.yml's warehouse.type: on postgres, Postgres takes the "
                    "build's share of the memory"
                ),
            },
            "neighbours": [
                {
                    "name": n.name,
                    "memory_mib": n.memory_mib,
                    "cpus": n.cpus,
                    "source": n.source,
                }
                for n in self.neighbours
            ],
            "reserve_memory_mib": self.reserve_mib,
            "budget": {
                "memory_mib": self.budget_memory.document(),
                "cpus": self.budget_cpus.document(),
                "cpu_mode": {
                    "value": self.cpu_mode,
                    "source": self.cpu_mode_source,
                    "rule": (
                        "cap when other containers share the Docker daemon, else share"
                    ),
                    "allowed": list(CPU_MODES),
                    "setting": CPU_MODE,
                },
            },
            "fixed_services_memory_mib": self.fixed_mib,
            "memory": {
                "load_duckdb_headroom_bytes": {
                    "value": None,
                    "source": "measured by each load",
                    "rule": HEADROOM_RULE,
                    "default": DEFAULT_DUCKDB_HEADROOM_BYTES,
                    "min": MIN_DUCKDB_HEADROOM_BYTES,
                    "max": None,
                    "setting": DUCKDB_HEADROOM_SETTING,
                }
            },
            "disk": {
                "load_scratch_ceiling_bytes": {
                    "value": None,
                    "source": "measured by each load",
                    "rule": SCRATCH_CEILING_RULE,
                    "min": MIN_SCRATCH_CEILING_BYTES,
                    "max": None,
                    "setting": SCRATCH_CEILING,
                },
                "served_tables_bytes": {
                    "value": None,
                    "source": "measured by each publish on a duckdb warehouse",
                    "rule": SERVED_TABLES_RULE,
                    "min": None,
                    "max": None,
                    "setting": None,
                },
                "anfra_scratch_bytes": {
                    "value": DEFAULT_ANFRA_SCRATCH_MAX_BYTES,
                    "source": "default",
                    "rule": ANFRA_SCRATCH_RULE,
                    "min": 0,
                    "max": None,
                    "setting": ANFRA_SCRATCH_MAX,
                },
            },
            "services": {
                name: {key: value.document() for key, value in values.items()}
                for name, values in self.services.items()
            },
            "variables": self.variables(),
        }


def cpus_text(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else f"{value:g}"


def memory_mib(value: str, *, field: str) -> int:
    """A Compose memory value such as "512m" or "2g" in MiB."""
    match = re.fullmatch(r"(\d+)([mg])", value.strip().lower())
    if not match or int(match[1]) == 0:
        raise SizingError(
            f"{field} must be a whole number of MiB or GiB, such as 2048m or 32g; "
            f"got {shown(value)!r}",
            kind="value_invalid",
            field=field,
            value=shown(value),
            rule="a whole number followed by m or g, above zero",
            suggestion=f"{field}=2048m",
        )
    return int(match[1]) * (1024 if match[2] == "g" else 1)


def cpus_number(value: str, *, field: str) -> float:
    match = re.fullmatch(r"\d+(\.\d{1,2})?", value.strip())
    if not match or float(value) <= 0:
        raise SizingError(
            f"{field} must be a number of CPUs above zero, such as 4 or 1.5; "
            f"got {shown(value)!r}",
            kind="value_invalid",
            field=field,
            value=shown(value),
            rule="a number above zero with at most two decimals",
            suggestion=f"{field}=2",
        )
    return float(value)


def percent(value: str) -> int | None:
    match = re.fullmatch(r"(\d{1,3})%", value.strip())
    return int(match[1]) if match else None


def api_query_slots(memory_mib: int, processes: int = 1) -> int:
    """The anfra queries an api with this much memory runs at once: two
    readers' worth of a page read's lanes, within what half its memory holds
    beside the base, 60 MiB each, and at least two."""
    fit = (memory_mib // API_HEAP_SHARE - API_BASE_HEAP_MIB) // API_SLOT_HEAP_MIB
    return max(API_QUERY_SLOTS_MIN, min(api_query_slots_max(processes), fit))


def api_query_slots_max(processes: int) -> int:
    return API_QUERY_SLOTS_PER_LANE * max(PAGE_READ_LANES_MIN, processes)


def anfra_process_cpus(cpus: float, processes: int, mode: str) -> float:
    """One anfra process's cores: every core in share mode, where CPU weights
    keep serving ahead; the cores split evenly and rounded down in cap mode."""
    return cpus if mode == "share" else math.floor(cpus / processes * 100) / 100


def anfra_process_memory(memory_mib: float, processes: int) -> int:
    """One anfra process's memory: the total split evenly."""
    return int(memory_mib) // processes


def anfra_processes(memory_mib: float, cpus: float) -> int:
    """anfra processes for this memory and these cores: one per whole core, at
    most ANFRA_PROCESSES_MAX, each with at least ANFRA_PROCESS_MIN_MIB."""
    return max(
        1,
        min(
            ANFRA_PROCESSES_MAX,
            math.floor(cpus),
            int(memory_mib) // ANFRA_PROCESS_MIN_MIB,
        ),
    )


def postgres_settings(memory_mib: int) -> dict[str, Value]:
    """Postgres's memory settings for a limit of memory_mib, in whole MiB."""
    lowest, highest = POSTGRES_MAINTENANCE_MIB
    work_lowest, work_highest = POSTGRES_WORK_MEM_MIB
    shared = memory_mib // POSTGRES_SHARED_BUFFERS_SHARE
    sharers = POSTGRES_MAX_CONNECTIONS * POSTGRES_WORK_MEM_PER_CONNECTION
    work_mem = (memory_mib - shared) // sharers // POSTGRES_WORKERS_PER_GATHER // 2
    return {
        "shared_buffers_mib": Value(
            shared,
            DEFAULT,
            "a quarter of Postgres's memory",
            0,
            memory_mib,
            None,
        ),
        "effective_cache_size_mib": Value(
            memory_mib * 3 // 4,
            DEFAULT,
            "three quarters of Postgres's memory",
            0,
            memory_mib,
            None,
        ),
        "maintenance_work_mem_mib": Value(
            min(highest, max(lowest, memory_mib // POSTGRES_MAINTENANCE_SHARE)),
            DEFAULT,
            f"a sixteenth of Postgres's memory, from {lowest} to {highest} MiB",
            lowest,
            highest,
            None,
        ),
        "work_mem_mib": Value(
            min(work_highest, max(work_lowest, work_mem)),
            DEFAULT,
            "what shared_buffers leaves of Postgres's memory, over "
            f"{POSTGRES_WORK_MEM_PER_CONNECTION} for each of its "
            f"{POSTGRES_MAX_CONNECTIONS} connections, over "
            f"{POSTGRES_WORKERS_PER_GATHER} parallel workers, halved, from "
            f"{work_lowest} to {work_highest} MiB",
            work_lowest,
            work_highest,
            None,
        ),
        "shm_size_mib": Value(
            max(POSTGRES_SHM_MIN_MIB, shared),
            DEFAULT,
            f"a quarter of Postgres's memory, at least {POSTGRES_SHM_MIN_MIB} MiB: "
            "parallel queries share their work through /dev/shm",
            POSTGRES_SHM_MIN_MIB,
            memory_mib,
            None,
        ),
    }


def postgres_variables(values: Mapping[str, Value]) -> dict[str, str]:
    """Postgres's settings by the names compose reads them under."""
    return {
        POSTGRES_SHM_SIZE: f"{int(values['shm_size_mib'].value)}m",
        **{
            variable: f"{int(values[f'{setting}_mib'].value)}MB"
            for setting, (variable, _) in POSTGRES_SETTINGS.items()
        },
    }


def project_warehouse(start: Path | None = None) -> tuple[str | None, str]:
    """The warehouse type the nearest project's stack.yml names, and where it
    was read; None outside a project. A stack.yml that does not parse refuses,
    as every command that reads the project does."""
    from metrics_book.project import (
        STACK_FILE,
        ProjectError,
        find_root,
        parse_stack,
    )

    try:
        root = find_root(start)
    except ProjectError:
        return None, NO_PROJECT
    try:
        stack = parse_stack(
            (root / STACK_FILE).read_text(newline=""),
            allow_missing_search=(root / "access/anonymous.yml").exists(),
        )
    except ProjectError as error:
        raise SizingError(
            str(error),
            kind="project_unusable",
            field=error.field or STACK_FILE,
            value=None,
            rule="mb sizing reads the warehouse from a stack.yml that mb check passes",
            suggestion="Run mb check in the project and fix what it names",
        ) from None
    return stack.warehouse.type, f"{root / STACK_FILE}: warehouse.type"


def fixed_services_mib(
    files: tuple[Path, ...] = (
        ASSETS / "compose.yml",
        ASSETS / "compose.warehouse_gateway.yml",
    ),
) -> int:
    """The memory limits of every service but jobs, anfra, Postgres and the api,
    summed over the core's compose file and the warehouse gateway's overlay: a
    deployment that leaves the overlay out keeps that much more for the host."""
    total = 0
    for path in files:
        services = yaml.safe_load(path.read_text()).get("services") or {}
        for name, declared in services.items():
            if name in {sized.name for sized in MEMORY_SIZED}:
                continue
            limits = (
                ((declared or {}).get("deploy") or {}).get("resources") or {}
            ).get("limits") or {}
            if "memory" in limits:
                total += memory_mib(
                    str(limits["memory"]), field=f"{path.name}:{name}.memory"
                )
    return total


def _too_small(host: Host) -> None:
    if host.memory_mib < MIN_HOST_MEMORY_MIB or host.cpus < MIN_HOST_CPUS:
        field, value, need = (
            ("host.memory_mib", host.memory_mib, f"{MIN_HOST_MEMORY_MIB} MiB")
            if host.memory_mib < MIN_HOST_MEMORY_MIB
            else ("host.cpus", host.cpus, f"{MIN_HOST_CPUS} CPUs")
        )
        raise SizingError(
            f"the host has {value} of {field.split('.')[1]}; the stack needs a "
            f"host of at least 8 GiB and 2 CPUs ({need} or more)",
            kind="host_too_small",
            field=field,
            value=value,
            rule="the smallest supported host is an 8 GiB VM with 2 CPUs",
            suggestion="Use a host with at least 8 GiB and 2 CPUs",
        )


def _budget_memory(
    host: Host,
    settings: Mapping[str, str],
    *,
    deployment: str,
    reserve: int,
    neighbours: tuple[Neighbour, ...],
    project: str | None,
) -> Value:
    neighbours_mib = sum(n.memory_mib for n in neighbours)
    if deployment == "dev":
        default = max(
            min(host.memory_mib, MIN_BUDGET_MIB), host.memory_mib * DEV_PERCENT // 100
        )
        rule = f"{DEV_PERCENT}% of the Docker host, at least {MIN_BUDGET_MIB} MiB"
        top = host.memory_mib
    else:
        default = host.memory_mib - reserve - neighbours_mib
        rule = (
            "the host less a sixteenth (at least 1 GiB) for the OS, Docker and "
            "the proxy, less what other containers hold"
        )
        top = host.memory_mib - reserve
    raw = settings.get(STACK_MEMORY)
    if raw is None:
        if deployment != "dev" and default < MIN_BUDGET_MIB:
            # Other containers' limits are ceilings, not reservations: a budget
            # set by hand may share the host with them, but the default never
            # sizes the stack below what it needs to run.
            largest = ", ".join(
                f"{n.name} {n.memory_mib} MiB"
                for n in sorted(neighbours, key=lambda n: -n.memory_mib)[:3]
            )
            if project is None:
                # Without a project, the stack's own containers count as other
                # containers; a smaller budget would shrink the stack for nothing.
                advice = (
                    "If they include this stack's own containers, name its "
                    "compose project; otherwise stop or shrink them, or set "
                    f"{STACK_MEMORY} to share the host with them"
                )
                suggestion = "--project-name <the stack's compose project>"
            else:
                advice = (
                    "Stop or shrink them, or set "
                    f"{STACK_MEMORY} to share the host with them"
                )
                suggestion = f"{STACK_MEMORY}={math.ceil(MIN_BUDGET_MIB / 1024)}g"
            raise SizingError(
                f"the host's {host.memory_mib} MiB less {reserve} MiB for the OS "
                f"and Docker and the {neighbours_mib} MiB other containers hold "
                f"(largest: {largest}) leaves the stack {default} MiB; it needs "
                f"at least {MIN_BUDGET_MIB} MiB. {advice}",
                kind="budget_below_minimum",
                field=STACK_MEMORY,
                value=default,
                rule=(
                    f"at least {MIN_BUDGET_MIB} MiB left after the reserve and "
                    "what other containers hold"
                ),
                suggestion=suggestion,
            )
        return Value(default, DEFAULT, rule, MIN_BUDGET_MIB, top, STACK_MEMORY)
    share = percent(raw)
    value = (
        host.memory_mib * share // 100
        if share is not None
        else memory_mib(raw, field=STACK_MEMORY)
    )
    if share is not None and not 1 <= share <= 100:
        raise SizingError(
            f"{STACK_MEMORY} {raw} is not a share of the host",
            kind="value_invalid",
            field=STACK_MEMORY,
            value=raw,
            rule="a percentage from 1% to 100%, or 24g, 2048m",
            suggestion=f"{STACK_MEMORY}=50%",
        )
    if value > top:
        raise SizingError(
            f"{STACK_MEMORY} {raw} is {value} MiB, more than the host's "
            f"{host.memory_mib} MiB less {host.memory_mib - top} MiB kept for "
            f"the OS and Docker; use at most {top // 1024}g",
            kind="stack_budget_exceeds_host",
            field=STACK_MEMORY,
            value=raw,
            rule=f"at most the host less its reserve, {top} MiB",
            suggestion=f"{STACK_MEMORY}={top // 1024}g",
        )
    if value < MIN_BUDGET_MIB:
        raise SizingError(
            f"{STACK_MEMORY} {raw} is {value} MiB; the stack needs a budget of "
            f"at least {MIN_BUDGET_MIB} MiB, what an 8 GiB host gives it",
            kind="budget_below_minimum",
            field=STACK_MEMORY,
            value=raw,
            rule=f"at least {MIN_BUDGET_MIB} MiB",
            suggestion=f"{STACK_MEMORY}={math.ceil(MIN_BUDGET_MIB / 1024)}g",
        )
    return Value(value, OVERRIDE, rule, MIN_BUDGET_MIB, top, STACK_MEMORY)


def _budget_cpus(
    host: Host,
    settings: Mapping[str, str],
    *,
    deployment: str,
    neighbours_cpus: float,
) -> Value:
    floor = min(host.cpus, MIN_BUDGET_CPUS)
    clamped = False
    if deployment == "dev":
        default: float = max(floor, host.cpus * DEV_PERCENT // 100)
        rule = f"{DEV_PERCENT}% of the Docker host's CPUs, at least {floor}"
    else:
        left = host.cpus - math.ceil(neighbours_cpus)
        default = max(floor, left)
        rule = "the host's CPUs less the CPU limits of other containers"
        clamped = left < floor
        if clamped:
            # CPU limits are quotas: past the host they make processes wait,
            # never kill them, so the stack keeps its floor beside them.
            rule = (
                f"the host's {host.cpus} CPUs less the "
                f"{math.ceil(neighbours_cpus)} CPUs that other containers' limits "
                f"claim, rounded up, leaves {left}, under the {floor} the stack "
                "needs, so it keeps that floor and shares the cores"
            )
    raw = settings.get(STACK_CPUS)
    if raw is None:
        source = CLAMPED if clamped else DEFAULT
        return Value(default, source, rule, floor, host.cpus, STACK_CPUS)
    share = percent(raw)
    if share is not None and not 1 <= share <= 100:
        raise SizingError(
            f"{STACK_CPUS} {raw} is not a share of the host",
            kind="value_invalid",
            field=STACK_CPUS,
            value=raw,
            rule="a percentage from 1% to 100%, or a number of CPUs",
            suggestion=f"{STACK_CPUS}=50%",
        )
    value = (
        max(1.0, host.cpus * share / 100 // 0.5 * 0.5)
        if share is not None
        else cpus_number(raw, field=STACK_CPUS)
    )
    if value > host.cpus:
        raise SizingError(
            f"{STACK_CPUS} {raw} is more than the host's {host.cpus} CPUs; "
            f"use at most {host.cpus}",
            kind="stack_budget_exceeds_host",
            field=STACK_CPUS,
            value=raw,
            rule=f"at most the host's {host.cpus} CPUs",
            suggestion=f"{STACK_CPUS}={host.cpus}",
        )
    if value < floor:
        raise SizingError(
            f"{STACK_CPUS} {raw} is below the {floor} CPUs the stack needs",
            kind="budget_below_minimum",
            field=STACK_CPUS,
            value=raw,
            rule=f"at least {floor} CPUs",
            suggestion=f"{STACK_CPUS}={floor}",
        )
    return Value(value, OVERRIDE, rule, floor, host.cpus, STACK_CPUS)


def _pins(settings: Mapping[str, str], budget_cpus: float) -> dict[str, float]:
    pins: dict[str, float] = {}
    for service in MEMORY_SIZED:
        if (raw := settings.get(service.pin_memory)) is not None:
            pins[service.pin_memory] = memory_mib(raw, field=service.pin_memory)
            if pins[service.pin_memory] < service.min_pin_mib:
                raise SizingError(
                    f"{service.pin_memory} {raw} is below {service.min_pin_mib} MiB",
                    kind="value_invalid",
                    field=service.pin_memory,
                    value=raw,
                    rule=f"at least {service.min_pin_mib} MiB",
                    suggestion=f"{service.pin_memory}={service.floor_memory_mib}m",
                )
    for cpu_service in CPU_SIZED:
        if (raw := settings.get(cpu_service.pin_cpus)) is not None:
            pins[cpu_service.pin_cpus] = cpus_number(raw, field=cpu_service.pin_cpus)
            if pins[cpu_service.pin_cpus] > budget_cpus:
                raise SizingError(
                    f"{cpu_service.pin_cpus} {raw} is more than the budget's "
                    f"{cpus_text(budget_cpus)} CPUs; use at most "
                    f"{cpus_text(budget_cpus)}",
                    kind="pins_exceed_budget",
                    field=cpu_service.pin_cpus,
                    value=raw,
                    rule=f"at most the budget, {cpus_text(budget_cpus)} CPUs",
                    suggestion=f"{cpu_service.pin_cpus}={cpus_text(budget_cpus)}",
                )
    return pins


def size(
    host: Host,
    settings: Mapping[str, str] | None = None,
    *,
    deployment: str = "server",
    project: str | None = None,
    neighbours: Iterable[Neighbour] = (),
    fixed_mib: int | None = None,
    warehouse: str | None = None,
    warehouse_source: str = NO_PROJECT,
) -> Sizing:
    """The budget and every sized limit for this host, these settings and the
    project's warehouse.

    A server below the smallest supported host refuses; `mb dev up` keeps the
    floors on a smaller Docker VM instead, as before sizing.
    """
    settings = {k: v for k, v in (settings or {}).items() if k in SETTINGS and v != ""}
    for name, given in settings.items():
        check_value(name, given)
    neighbours = tuple(neighbours)
    if deployment == "server":
        _too_small(host)
    reserve = (
        max(DEFAULT_RESERVE_MIB, host.memory_mib // RESERVE_SHARE)
        if deployment == "server"
        else 0
    )
    fixed = fixed_services_mib() if fixed_mib is None else fixed_mib
    budget_memory = _budget_memory(
        host,
        settings,
        deployment=deployment,
        reserve=reserve,
        neighbours=neighbours,
        project=project,
    )
    budget_cpus = _budget_cpus(
        host,
        settings,
        deployment=deployment,
        neighbours_cpus=sum(n.cpus for n in neighbours),
    )
    mode_raw = settings.get(CPU_MODE)
    if mode_raw is not None and mode_raw not in CPU_MODES:
        raise SizingError(
            f"{CPU_MODE} is {shown(mode_raw)!r}; it must be share or cap",
            kind="value_invalid",
            field=CPU_MODE,
            value=shown(mode_raw),
            rule="share or cap",
            suggestion=f"{CPU_MODE}=share",
        )
    mode = mode_raw or ("cap" if neighbours else "share")
    pins = _pins(settings, budget_cpus.value)

    memory: dict[str, Value] = {}
    left = int(budget_memory.value) - fixed
    others = sum(int(pins.get(s.pin_memory, s.floor_memory_mib)) for s in SIZED)
    if API.pin_memory in pins:
        if pins[API.pin_memory] > left - others:
            most = max(left - others, API.min_pin_mib)
            raise SizingError(
                f"{API.pin_memory} {settings[API.pin_memory]} exceeds the "
                f"budget's {int(budget_memory.value)} MiB less "
                f"{int(budget_memory.value) - (left - others)} MiB for the other "
                f"services; use at most {most}m",
                kind="pins_exceed_budget",
                field=API.pin_memory,
                value=settings[API.pin_memory],
                rule=(
                    "a pin fits the budget beside every other service's limit or floor"
                ),
                suggestion=f"{API.pin_memory}={most}m",
            )
        memory[API.name] = Value(
            pins[API.pin_memory],
            OVERRIDE,
            "the operator's pin",
            API.min_pin_mib,
            left,
            API.pin_memory,
        )
    else:
        # A pin on jobs, anfra or Postgres comes first: the api then takes what is left.
        api_want = min(
            API_MEMORY_MAX_MIB,
            int(budget_memory.value) // API_MEMORY_SHARE,
            left - others,
        )
        api_value = max(api_want, API.floor_memory_mib)
        memory[API.name] = Value(
            api_value,
            DEFAULT if api_value == api_want else CLAMPED,
            f"a sixteenth of the budget, at most {API_MEMORY_MAX_MIB} MiB, "
            "within what pins on jobs, anfra and Postgres leave",
            API.floor_memory_mib,
            API_MEMORY_MAX_MIB,
            API.pin_memory,
        )
    pool = left - int(memory[API.name].value)
    unpinned = [s for s in SIZED if s.pin_memory not in pins]
    pinned_total = sum(int(pins[s.pin_memory]) for s in SIZED if s not in unpinned)
    for service in SIZED:
        if service.pin_memory in pins:
            others = sum(s.floor_memory_mib for s in unpinned)
            room = pool - (pinned_total - int(pins[service.pin_memory])) - others
            if pins[service.pin_memory] > room:
                most = max(room, service.min_pin_mib)
                raise SizingError(
                    f"{service.pin_memory} {settings[service.pin_memory]} exceeds "
                    f"the budget's {int(budget_memory.value)} MiB less "
                    f"{int(budget_memory.value) - room} MiB for the other "
                    f"services; use at most {most}m",
                    kind="pins_exceed_budget",
                    field=service.pin_memory,
                    value=settings[service.pin_memory],
                    rule=(
                        "a pin fits the budget beside every other service's "
                        "limit or floor"
                    ),
                    suggestion=f"{service.pin_memory}={most}m",
                )
    free = pool - pinned_total
    on_postgres = warehouse is not None and warehouse_builds_in_stack(warehouse)
    # The first unpinned service of these takes what the others leave.
    rest = next(
        (
            s
            for s in (
                (POSTGRES, JOBS, ANFRA) if on_postgres else (JOBS, ANFRA, POSTGRES)
            )
            if s in unpinned
        ),
        None,
    )
    shares: dict[str, tuple[int, str]] = {}
    for service in (ANFRA, JOBS):
        if service not in unpinned or service is rest:
            continue
        if on_postgres:
            shares[service.name] = (
                free // POSTGRES_BUILD_SHARE,
                "an eighth of what the fixed services and the api leave of the "
                "budget: the build runs in the stack's Postgres",
            )
        else:
            # Serving's quarter is what it was beside a fixed 1 GiB Postgres:
            # Postgres's sixteenth comes out of the build's rest.
            shares[service.name] = (
                (free - (POSTGRES.floor_memory_mib if POSTGRES in unpinned else 0))
                // ANFRA_SHARE,
                "a quarter of what the fixed services and Postgres's floor leave "
                "of the budget",
            )
    if POSTGRES in unpinned and POSTGRES is not rest:
        # The pin checks count Postgres at its floor: its sixteenth takes only
        # what the others' shares and the rest's floor leave, so a pin that
        # passed still fits.
        held = sum(
            max(share, next(s for s in SIZED if s.name == name).floor_memory_mib)
            for name, (share, _) in shares.items()
        ) + (rest.floor_memory_mib if rest is not None else 0)
        shares[POSTGRES.name] = (
            min(
                POSTGRES_MEMORY_MAX_MIB,
                int(budget_memory.value) // POSTGRES_MEMORY_SHARE,
                free - held,
            ),
            f"a sixteenth of the budget, at most {POSTGRES_MEMORY_MAX_MIB} MiB, "
            "within what the other services leave, on a warehouse whose builds "
            "run elsewhere",
        )
    if rest is not None:
        taken = sum(
            max(share, next(s for s in SIZED if s.name == name).floor_memory_mib)
            for name, (share, _) in shares.items()
        )
        shares[rest.name] = (
            free - taken,
            (
                "the rest of the budget: every build and query runs in the "
                "stack's Postgres"
                if rest is POSTGRES and on_postgres
                else "what the fixed services, the api, the pins and the other "
                "sized services leave of the budget"
            ),
        )
    for service in SIZED:
        if service.pin_memory in pins:
            memory[service.name] = Value(
                pins[service.pin_memory],
                OVERRIDE,
                "the operator's pin",
                service.min_pin_mib,
                pool,
                service.pin_memory,
            )
            continue
        share, rule = shares[service.name]
        limit = max(share, service.floor_memory_mib)
        memory[service.name] = Value(
            limit,
            DEFAULT if limit == share else CLAMPED,
            rule,
            service.floor_memory_mib,
            max(pool, service.floor_memory_mib),
            service.pin_memory,
        )

    cores = budget_cpus.value
    cpus: dict[str, Value] = {}
    for cpu_service in CPU_SIZED:
        top = cores
        if cpu_service.pin_cpus in pins:
            cpus[cpu_service.name] = Value(
                pins[cpu_service.pin_cpus],
                OVERRIDE,
                "the operator's pin",
                0.01,
                top,
                cpu_service.pin_cpus,
            )
            continue
        if cpu_service is API:
            want: float = min(API_MAX_CPUS, math.floor(cores / SERVING_SHARE))
            rule = f"a quarter of the budget's cores, from 1 to {API_MAX_CPUS}"
            floor = API.floor_cpus
        elif cpu_service in (POSTGRES, CERBOS):
            most = POSTGRES_MAX_CPUS if cpu_service is POSTGRES else CERBOS_MAX_CPUS
            want = min(most, math.floor(cores / SERVING_SHARE))
            rule = (
                f"a quarter of the budget's cores, from "
                f"{cpus_text(cpu_service.floor_cpus)} to {most}"
            )
            floor = cpu_service.floor_cpus
        elif mode == "share":
            if cpu_service is JOBS and cores <= SMALL_HOST_CPUS:
                want, rule = (
                    max(1.0, cores - 1),
                    f"every budget core but one at {SMALL_HOST_CPUS} cores or "
                    "fewer; its low CPU weight keeps serving ahead",
                )
            else:
                want, rule = (
                    cores,
                    "every budget core; CPU weights keep serving ahead of builds",
                )
            floor = min(want, cpu_service.floor_cpus)
        else:
            if cpu_service is JOBS:
                want, rule = (
                    cores - SERVING_CPUS,
                    f"the budget's cores less {SERVING_CPUS} for Postgres and the api",
                )
            else:
                want, rule = (
                    cores // ANFRA_CAP_CPU_SHARE,
                    "half the budget's cores; CPU weights keep serving ahead",
                )
            floor = min(cores, cpu_service.floor_cpus)
        value = max(want, floor)
        cpus[cpu_service.name] = Value(
            value,
            DEFAULT if value == want else CLAMPED,
            rule,
            floor,
            top,
            cpu_service.pin_cpus,
        )

    anfra_memory = memory[ANFRA.name].value
    anfra_cpus = cpus[ANFRA.name].value
    # A pin on anfra is one container's limit, as it always was.
    pinned = ANFRA.pin_memory in pins or ANFRA.pin_cpus in pins
    processes = 1 if pinned else anfra_processes(anfra_memory, anfra_cpus)
    anfra_values = {
        "processes": Value(
            processes,
            CLAMPED if pinned else DEFAULT,
            "one per core of anfra's share, at most "
            f"{ANFRA_PROCESSES_MAX}, each with at least {ANFRA_PROCESS_MIN_MIB} MiB: "
            "anfra 0.26 compiles one query at a time in each; one when anfra's "
            "memory or cores are pinned",
            1,
            ANFRA_PROCESSES_MAX,
            None,
        ),
        "process_memory_mib": Value(
            anfra_process_memory(anfra_memory, processes),
            DEFAULT,
            "anfra's memory split evenly between its processes",
            ANFRA_PROCESS_MIN_MIB if processes > 1 else ANFRA.min_pin_mib,
            anfra_memory,
            ANFRA.pin_memory,
        ),
        "process_cpus": Value(
            anfra_process_cpus(anfra_cpus, processes, mode),
            DEFAULT,
            "every one of anfra's cores in share mode, where CPU weights keep "
            "serving ahead; anfra's cores split evenly between its processes in "
            "cap mode",
            0.01,
            anfra_cpus,
            ANFRA.pin_cpus,
        ),
    }
    postgres_values = postgres_settings(int(memory[POSTGRES.name].value))
    slots = api_query_slots(int(memory[API.name].value), processes)
    query_slots = Value(
        slots,
        DEFAULT,
        f"{API_QUERY_SLOTS_PER_LANE} readers' worth of a page read's lanes (one "
        f"per anfra process, at least {PAGE_READ_LANES_MIN}), within what half the "
        f"api's memory holds, 60 MiB each beside {API_BASE_HEAP_MIB} MiB, at "
        f"least {API_QUERY_SLOTS_MIN}",
        API_QUERY_SLOTS_MIN,
        api_query_slots_max(processes),
        None,
    )

    return Sizing(
        host=host,
        deployment=deployment,
        project=project,
        neighbours=neighbours,
        reserve_mib=reserve,
        fixed_mib=fixed,
        budget_memory=budget_memory,
        budget_cpus=budget_cpus,
        cpu_mode=mode,
        cpu_mode_source=OVERRIDE if mode_raw else DEFAULT,
        services={
            s.name: {
                **({"memory_mib": memory[s.name]} if s.name in memory else {}),
                "cpus": cpus[s.name],
                **({"query_slots": query_slots} if s is API else {}),
                **(anfra_values if s is ANFRA else {}),
                **(postgres_values if s is POSTGRES else {}),
            }
            for s in CPU_SIZED
        },
        warehouse=warehouse,
        warehouse_source=warehouse_source,
    )


Capture = Callable[[list[str]], str]


def docker_host(capture: Capture) -> Host:
    """The memory and CPUs of the machine Docker runs containers on: the VM
    itself, or Docker Desktop's VM on a Mac, never the Mac."""
    answer = capture(["docker", "info", "--format", "{{.MemTotal}} {{.NCPU}}"])
    try:
        memory, cpus = (int(part) for part in answer.split())
    except ValueError:
        raise SizingError(
            f"docker info did not report memory and CPUs: {answer.strip()[:200]!r}",
            kind="docker_unreachable",
            field="docker info",
            value=answer.strip()[:200],
            rule="docker info reports MemTotal and NCPU",
            suggestion="Pass --host-memory and --host-cpus to size a host by hand",
        ) from None
    return Host(memory_mib=memory // MIB, cpus=cpus, source="docker info")


UNITS = {
    "b": 1,
    "kb": 1000,
    "kib": 1024,
    "mb": 1000**2,
    "mib": MIB,
    "gb": 1000**3,
    "gib": 2**30,
    "tb": 1000**4,
    "tib": 2**40,
}


def usage_mib(text: str) -> int:
    """docker stats' MemUsage, such as "123.4MiB / 7.6GiB", in MiB."""
    match = re.match(r"\s*([\d.]+)\s*([a-zA-Z]+)", text)
    if not match or match[2].lower() not in UNITS:
        return 0
    return math.ceil(float(match[1]) * UNITS[match[2].lower()] / MIB)


def neighbours(capture: Capture, project: str | None) -> tuple[Neighbour, ...]:
    """Every running container outside this compose project: its memory limit,
    or what it uses now when it has none, and its CPU limit."""
    ids = capture(["docker", "ps", "-q", "--no-trunc"]).split()
    if not ids:
        return ()
    rows = capture(
        [
            "docker",
            "inspect",
            "--format",
            '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}'
            "|{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}",
            *ids,
        ]
    ).splitlines()
    found: list[tuple[str, int, float]] = []
    for row in rows:
        parts = row.split("|")
        if len(parts) != 4:
            continue
        name, label, memory, nano = parts
        if project is not None and label == project:
            continue
        found.append(
            (
                name.lstrip("/"),
                int(memory or 0) // MIB,
                int(nano or 0) / 1e9,
            )
        )
    unlimited = [name for name, memory, _ in found if memory == 0]
    used: dict[str, int] = {}
    if unlimited:
        for row in capture(
            [
                "docker",
                "stats",
                "--no-stream",
                "--format",
                "{{.Name}}|{{.MemUsage}}",
                *unlimited,
            ]
        ).splitlines():
            name, _, usage = row.partition("|")
            used[name] = usage_mib(usage)
    return tuple(
        Neighbour(
            name=name,
            memory_mib=memory or used.get(name, 0),
            cpus=cpus,
            source="limit" if memory else "usage",
        )
        for name, memory, cpus in sorted(found)
    )


ASSIGNMENT = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$")


def unquote(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        return value[1:-1]
    return value.split(" #", 1)[0].strip()


def assignments(text: str) -> list[tuple[str, re.Match[str] | None]]:
    """Each line with its assignment, or None for a line that is not one: a
    comment, or a line inside a quoted value that runs over several lines,
    such as a key's PEM, which is never read as a setting."""
    found: list[tuple[str, re.Match[str] | None]] = []
    open_quote: str | None = None
    for line in text.splitlines(keepends=True):
        if open_quote is not None:
            found.append((line, None))
            if open_quote in line:
                open_quote = None
            continue
        match = ASSIGNMENT.match(line.rstrip("\n"))
        found.append((line, match))
        if match:
            value = match[2].strip()
            if value[:1] in "'\"" and value[1:].count(value[:1]) == 0:
                open_quote = value[:1]
    return found


def read_settings_text(text: str) -> dict[str, str]:
    """The sizing settings in one env file's text; every other line is skipped."""
    found: dict[str, str] = {}
    for _, match in assignments(text):
        if match and match[1] in SETTINGS:
            found[match[1]] = unquote(match[2])
    return found


def read_settings(
    paths: Iterable[Path], environ: Mapping[str, str] | None = None
) -> dict[str, str]:
    """The sizing settings in these env files, a later file over an earlier one
    and the shell over them all, as compose reads them. Only the sizing's own
    names are read: no other line of a stack env file leaves this function."""
    found: dict[str, str] = {}
    for path in paths:
        try:
            found.update(read_settings_text(path.read_text()))
        except FileNotFoundError:
            continue
    for name in SETTINGS:
        if environ is not None and name in environ:
            found[name] = environ[name]
    return {k: v for k, v in found.items() if v != ""}


MEMORY_VALUE = re.compile(r"\d{1,7}[mg]|\d{1,3}%")
CPUS_VALUE = re.compile(r"\d{1,4}(\.\d{1,2})?|\d{1,3}%")
GRAMMAR = {
    STACK_MEMORY: (MEMORY_VALUE, "24g, 2048m or 50%"),
    STACK_CPUS: (CPUS_VALUE, "6, 1.5 or 50%"),
    CPU_MODE: (re.compile("share|cap"), "share or cap"),
    **{
        s.pin_memory: (re.compile(r"\d{1,7}[mg]"), "24g or 2048m") for s in MEMORY_SIZED
    },
    **{s.pin_cpus: (re.compile(r"\d{1,4}(\.\d{1,2})?"), "4 or 1.5") for s in CPU_SIZED},
}


def check_value(name: str, value: str) -> None:
    """Refuses a value that is not its setting's whole grammar: no other
    character, a newline above all, can reach the stack env file."""
    pattern, example = GRAMMAR[name]
    # Compose reads 4G as 4g; so does the grammar.
    if not pattern.fullmatch(value.lower() if "MEMORY" in name else value):
        raise SizingError(
            f"{name} must be written as {example}",
            kind="value_invalid",
            field=name,
            value=shown(value),
            rule=f"{name} is {example}, nothing else on the line",
            suggestion=f"{name}={example.split(' ')[0].rstrip(',')}",
        )


def shown(value: str) -> str:
    """A value fit to print back: a short sizing-shaped one, else nothing, so a
    refusal never echoes a line of the stack env file it misread."""
    return (
        value
        if re.fullmatch(r"\d{1,7}(\.\d{1,2})?[mgMG%]?|share|cap", value)
        else "<not shown>"
    )


def edit_setting(text: str, name: str, value: str | None) -> str:
    """The env file's text with one setting set, replaced or removed. Every
    other line stays byte for byte."""
    kept: list[str] = []
    placed = False
    for line, match in assignments(text):
        if match and match[1] == name:
            if value is not None and not placed:
                kept.append(f"{name}={value}\n")
                placed = True
            continue
        kept.append(line)
    if value is not None and not placed:
        if kept and not kept[-1].endswith("\n"):
            kept[-1] += "\n"
        kept.append(f"{name}={value}\n")
    return "".join(kept)


def read_sized_file(path: Path) -> str | None:
    """The sized file's text, or None when there is none. A file `mb sizing
    apply` did not write refuses, so it never rewrites a stack env of secrets."""
    try:
        text = path.read_text()
    except FileNotFoundError:
        return None
    own = text.startswith(HEADER) and all(
        not line or line.startswith("#") or line.split("=", 1)[0] in SIZED_VARIABLES
        for line in text.splitlines()
    )
    if not own:
        raise SizingError(
            f"{path} exists and was not written by mb sizing apply",
            kind="env_file_foreign",
            field="--to",
            value=str(path),
            rule="mb sizing apply writes only a file of its own",
            suggestion=(
                "Give --to a path of its own, such as "
                "/etc/metrics-book/<project>.sizing.env, never the stack env file"
            ),
        )
    return text


def diff(path: Path, before: str | None, after: str, *, redact: bool = False) -> str:
    """A unified diff. With redact, only lines that name a sizing setting are
    shown, so a diff of a stack env file never prints another value."""

    def keep(lines: list[str]) -> list[str]:
        if not redact:
            return lines
        return [
            line for line in lines if (m := ASSIGNMENT.match(line)) and m[1] in SETTINGS
        ]

    return "".join(
        difflib.unified_diff(
            keep((before or "").splitlines(keepends=True)),
            keep(after.splitlines(keepends=True)),
            fromfile=str(path) if before is not None else "/dev/null",
            tofile=str(path),
        )
    )


def write_file(path: Path, text: str, *, mode: int = 0o644) -> None:
    """Replaces the file at once, through a symlink to the file it names. An
    existing file keeps its mode and owner, or nothing is written."""
    path = path.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        stat = path.stat()
    except FileNotFoundError:
        stat = None
    descriptor, staged = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w") as file:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        os.chmod(staged, stat.st_mode & 0o7777 if stat else mode)
        if stat is not None:
            try:
                os.chown(staged, stat.st_uid, stat.st_gid)
            except PermissionError:
                raise SizingError(
                    f"{path} belongs to another user, and a copy written by "
                    "this one would change its owner",
                    kind="env_file_foreign",
                    field=str(path),
                    value=None,
                    rule="a file keeps its owner",
                    suggestion="Run the command as the file's owner, such as root",
                ) from None
        os.replace(staged, path)
    except BaseException:
        Path(staged).unlink(missing_ok=True)
        raise


# `mb sizing check` compares three things: what apply would write now, the
# sized file, and the limits Docker holds for the stack's running containers.
# Which MB_HOST_* name feeds which container limit is read from compose, so a
# service sized later is compared without a change here.
LIMIT_EXPRESSION = re.compile(r"\$\{(MB_\w+):-\$\{(MB_HOST_\w+):-([^}]+)\}\}")
REPLICAS_EXPRESSION = re.compile(r"\$\{(MB_HOST_\w+):-(\d+)\}")
SHM_EXPRESSION = re.compile(r"\$\{(MB_HOST_\w+):-(\d+[mg])\}")
# A command argument that sets one setting, such as name=${MB_HOST_X:-4MB}.
ARGUMENT_EXPRESSION = re.compile(r"(\w+)=\$\{(MB_HOST_\w+):-(\w+)\}")
NO_LIMIT = "none"
# A running argument's value fit to print back: a plain size, such as 128MB.
SETTING_VALUE = re.compile(r"(\d{1,12})(kB|MB|GB|TB)?")
UNIT_BYTES = {"kB": 1024, "MB": MIB, "GB": 1024**3, "TB": 1024**4}
# Postgres's unit for a bare number: 8 kB blocks or kB, by setting.
SETTING_UNIT_BYTES = {
    "shared_buffers": 8192,
    "effective_cache_size": 8192,
    "maintenance_work_mem": 1024,
    "work_mem": 1024,
}


@dataclass(frozen=True)
class Limit:
    """One compose value a sized name feeds: a service's memory, CPUs, replicas,
    /dev/shm size or command argument. Compose takes the pin first, then the sized
    value, then the floor."""

    service: str
    kind: str  # "memory", "cpus", "replicas", "shm_size" or "argument"
    pin: str | None
    floor: str
    argument: str = ""  # The setting an "argument" value is given to.


@dataclass(frozen=True)
class Running:
    """One running container of the stack and the limits Docker holds for it,
    with its command's name=value settings when compose sizes any."""

    service: str
    memory_bytes: int
    nano_cpus: int
    shm_bytes: int = 0
    arguments: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class Compared:
    """One sized name: what apply would write now, the sized file's value, what
    compose gives the containers, and what each running container has."""

    name: str
    expected: str
    sized: str | None
    limits: tuple[Limit, ...] = ()
    wanted: str | None = None
    running: tuple[str, ...] = ()
    # Services that read this name through their environment, such as the api's
    # query slots: a value change reaches them only when they are recreated.
    environment: tuple[str, ...] = ()
    # What apply would write for a value derived from memory when the memory it
    # comes from only moved within the slack: worked out from the sized file's
    # own memory, so a neighbour's usage moving is not drift in the slots.
    basis: str | None = None

    @property
    def services(self) -> tuple[str, ...]:
        return tuple(
            sorted({limit.service for limit in self.limits} | set(self.environment))
        )

    @property
    def file_behind(self) -> bool:
        if self.sized == self.expected or (
            self.basis is not None and self.sized == self.basis
        ):
            return False
        if self.name in MEMORY_NAMES and self.sized is not None:
            try:
                gap = abs(
                    memory_mib(self.sized, field=self.name)
                    - memory_mib(self.expected, field=self.name)
                )
            except SizingError:
                return True
            return gap > SIZING_MEMORY_SLACK_MIB
        return True

    @property
    def containers_behind(self) -> bool:
        if self.wanted is None:
            return False
        # An argument is compared by what it sets: 1GB is 1024MB.
        setting = next((x.argument for x in self.limits if x.kind == "argument"), "")
        wanted = setting_value(setting, self.wanted)
        return not self.running or any(
            setting_value(setting, value) != wanted for value in self.running
        )

    def document(self) -> dict[str, object]:
        return {
            "name": self.name,
            "services": list(self.services),
            "expected": self.expected,
            "sized_file": self.sized,
            "wanted": self.wanted,
            "running": list(self.running),
            "file_behind": self.file_behind,
            "containers_behind": self.containers_behind,
        }


def setting_value(name: str, text: str) -> int | str:
    """A Postgres memory setting in bytes; any other text as it is."""
    match = SETTING_VALUE.fullmatch(text)
    if match is None:
        return text
    unit = UNIT_BYTES[match[2]] if match[2] else SETTING_UNIT_BYTES.get(name)
    return int(match[1]) * unit if unit else text


def compose_limits(compose: Mapping[str, object]) -> dict[str, tuple[Limit, ...]]:
    """Each MB_HOST_* name a service's memory, CPUs, replicas, /dev/shm size or
    command reads in this compose file, with the pin compose takes first and the
    floor it falls to."""
    found: dict[str, list[Limit]] = {}
    services = compose.get("services")
    for service, spec in (services if isinstance(services, dict) else {}).items():
        if not isinstance(spec, dict):
            continue
        if match := SHM_EXPRESSION.fullmatch(str(spec.get("shm_size") or "")):
            found.setdefault(match[1], []).append(
                Limit(str(service), "shm_size", None, match[2])
            )
        command = spec.get("command")
        for argument in command if isinstance(command, list) else ():
            if match := ARGUMENT_EXPRESSION.fullmatch(str(argument)):
                found.setdefault(match[2], []).append(
                    Limit(str(service), "argument", None, match[3], match[1])
                )
        deploy = spec.get("deploy")
        if not isinstance(deploy, dict):
            continue
        resources = deploy.get("resources")
        limits = resources.get("limits") if isinstance(resources, dict) else None
        for kind in ("memory", "cpus"):
            value = limits.get(kind) if isinstance(limits, dict) else None
            if match := LIMIT_EXPRESSION.fullmatch(str(value or "")):
                found.setdefault(match[2], []).append(
                    Limit(str(service), kind, match[1], match[3])
                )
        if match := REPLICAS_EXPRESSION.fullmatch(str(deploy.get("replicas") or "")):
            found.setdefault(match[1], []).append(
                Limit(str(service), "replicas", None, match[2])
            )
    return {name: tuple(limits) for name, limits in found.items()}


def compose_environment(compose: Mapping[str, object]) -> dict[str, tuple[str, ...]]:
    """The services whose environment reads each MB_HOST_* name in this compose
    file, so a changed value names them for recreation."""
    found: dict[str, set[str]] = {}
    services = compose.get("services")
    for service, spec in (services if isinstance(services, dict) else {}).items():
        environment = spec.get("environment") if isinstance(spec, dict) else None
        values = (
            environment.values()
            if isinstance(environment, dict)
            else environment
            if isinstance(environment, list)
            else ()
        )
        for value in values:
            for name in re.findall(r"\$\{(MB_HOST_\w+)", str(value)):
                found.setdefault(name, set()).add(str(service))
    return {name: tuple(sorted(each)) for name, each in found.items()}


def shipped_compose() -> dict[str, object]:
    compose = yaml.safe_load((ASSETS / "compose.yml").read_text())
    return compose if isinstance(compose, dict) else {}


def shipped_limits() -> dict[str, tuple[Limit, ...]]:
    return compose_limits(shipped_compose())


def within_slack(expected: str | None, sized: str | None, name: str) -> int | None:
    """The sized file's memory in MiB when it is within the slack of the memory
    apply would write now, otherwise None."""
    if expected is None or sized is None:
        return None
    try:
        sized_mib = memory_mib(sized, field=name)
        gap = abs(sized_mib - memory_mib(expected, field=name))
    except SizingError:
        return None
    return sized_mib if gap <= SIZING_MEMORY_SLACK_MIB else None


def anfra_basis(
    expected: Mapping[str, str],
    sized: Mapping[str, str],
    cpu_mode: str,
) -> dict[str, str] | None:
    """anfra's processes, memory and CPUs worked out from the sized file's own
    total memory (its per-process memory times its processes) when that total
    is within the slack of the total apply would write now. The processes are
    counted from that total and the cores apply would give anfra now, then the
    per-process memory and CPUs are the values for that many processes, so a
    changed core count or a memory move beyond the slack still shows."""
    processes_now = int(expected[ANFRA_PROCESSES])
    per_process = memory_mib(expected[ANFRA.host_memory], field=ANFRA.host_memory)
    cpus = cpus_number(expected[ANFRA.host_cpus], field=ANFRA.host_cpus)
    # Cap mode's per-process cores are the total split and rounded down.
    cores = cpus if cpu_mode == "share" else round(cpus * processes_now)
    try:
        sized_processes = int(sized[ANFRA_PROCESSES])
    except ValueError:
        return None
    sized_each = memory_mib(sized[ANFRA.host_memory], field=ANFRA.host_memory)
    total = sized_each * sized_processes
    if abs(total - per_process * processes_now) > SIZING_MEMORY_SLACK_MIB:
        return None
    processes = anfra_processes(total, cores)
    return {
        ANFRA_PROCESSES: str(processes),
        ANFRA.host_memory: f"{anfra_process_memory(total, processes)}m",
        ANFRA.host_cpus: cpus_text(anfra_process_cpus(cores, processes, cpu_mode)),
    }


def derived_basis(
    name: str,
    expected: Mapping[str, str],
    sized: Mapping[str, str],
    settings: Mapping[str, str],
    cpu_mode: str,
) -> str | None:
    """The value of a name derived from memory, worked out from the sized file's
    own memory when that memory is within the slack of what apply would write.
    Its other inputs stay the ones apply would use, so a changed core count or
    an anfra pin still shows."""
    try:
        if name == POSTGRES_SHM_SIZE or name in {
            variable for variable, _ in POSTGRES_SETTINGS.values()
        }:
            if settings.get(POSTGRES.pin_memory):
                return None
            memory = within_slack(
                expected.get(POSTGRES.host_memory),
                sized.get(POSTGRES.host_memory),
                POSTGRES.host_memory,
            )
            if memory is None:
                return None
            return postgres_variables(postgres_settings(memory))[name]
        if name in (ANFRA_PROCESSES, ANFRA.host_memory, ANFRA.host_cpus):
            if settings.get(ANFRA.pin_memory) or settings.get(ANFRA.pin_cpus):
                return None
            found = anfra_basis(expected, sized, cpu_mode)
            return None if found is None else found[name]
        if name == API_QUERY_SLOTS:
            memory = within_slack(
                expected.get(API.host_memory),
                sized.get(API.host_memory),
                API.host_memory,
            )
            if memory is None:
                return None
            try:
                processes = int(sized.get(ANFRA_PROCESSES) or expected[ANFRA_PROCESSES])
            except ValueError:
                return None
            return str(api_query_slots(memory, processes))
    except (KeyError, SizingError):
        return None
    return None


def running_limits(
    capture: Capture,
    project: str,
    arguments: Mapping[str, Collection[str]] | None = None,
) -> tuple[Running, ...]:
    """The memory, CPU and /dev/shm limits of each running container of this
    compose project, and of each service in `arguments` the settings it names
    there. Only the service label and those fields are read, never an
    environment."""
    arguments = arguments or {}
    ids = capture(
        [
            "docker",
            "ps",
            "-q",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project}",
        ]
    ).split()
    if not ids:
        return ()
    wanted = "".join(
        f'{{{{if eq $service "{name}"}}}}{{{{json .Args}}}}{{{{end}}}}'
        for name in sorted(arguments)
    )
    rows = capture(
        [
            "docker",
            "inspect",
            "--format",
            '{{$service := index .Config.Labels "com.docker.compose.service"}}'
            "{{$service}}|{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}"
            "|{{.HostConfig.ShmSize}}|" + wanted,
            *ids,
        ]
    ).splitlines()
    found: list[Running] = []
    for row in rows:
        match = re.fullmatch(
            r"([a-zA-Z0-9][a-zA-Z0-9_.-]{0,62})"
            r"\|(\d{1,20})\|(\d{1,20})\|(\d{1,20})\|(.*)",
            row,
        )
        if match:
            found.append(
                Running(
                    match[1],
                    int(match[2]),
                    int(match[3]),
                    int(match[4]),
                    command_settings(match[5], arguments.get(match[1], ())),
                )
            )
    return tuple(sorted(found, key=lambda each: each.service))


def command_settings(text: str, names: Collection[str]) -> dict[str, str]:
    """The settings in `names` after each -c in a container's arguments, the
    last of a name winning, as the server takes them. No other is kept."""
    try:
        arguments = json.loads(text or "[]")
    except ValueError:
        return {}
    if not isinstance(arguments, list):
        return {}
    found: dict[str, str] = {}
    for flag, argument in itertools.pairwise(arguments):
        if flag == "-c" and isinstance(argument, str) and "=" in argument:
            name, _, value = argument.partition("=")
            if name in names:
                found[name] = value
    return found


def limit_text(kind: str, value: str) -> str:
    """A compose value in the form a running container's limit is shown in:
    memory and /dev/shm in whole MiB (2048m), CPUs as a number (1.5), replicas
    as a count, a command argument as it is written."""
    if kind == "argument":
        return value
    if kind in ("memory", "shm_size"):
        return f"{memory_mib(value, field=kind)}m"
    if kind == "cpus":
        return cpus_text(cpus_number(value, field=kind))
    return str(int(value))


def running_text(limit: Limit, container: Running) -> str:
    kind = limit.kind
    if kind == "argument":
        value = container.arguments.get(limit.argument)
        if value is None:
            return NO_LIMIT
        return value if SETTING_VALUE.fullmatch(value) else "<not shown>"
    if kind in ("memory", "shm_size"):
        memory = container.memory_bytes if kind == "memory" else container.shm_bytes
        if not memory:
            return NO_LIMIT
        return f"{memory // MIB}m" if memory % MIB == 0 else f"{memory}b"
    return cpus_text(container.nano_cpus / 1e9) if container.nano_cpus else NO_LIMIT


def sized_values(text: str | None) -> dict[str, str]:
    """The MB_HOST_* values in a sized file's text read with read_sized_file."""
    found: dict[str, str] = {}
    for _, match in assignments(text or ""):
        if match:
            found[match[1]] = unquote(match[2])
    return found


def compare(
    expected: Mapping[str, str],
    sized_text: str | None,
    settings: Mapping[str, str],
    running: Iterable[Running],
    limits: Mapping[str, tuple[Limit, ...]],
    environment: Mapping[str, tuple[str, ...]] | None,
    cpu_mode: str,
) -> tuple[Compared, ...]:
    """Every sized name, compared three ways. A container limit is what compose
    gives it: an operator's pin first, then the sized file, then the floor."""
    sized = sized_values(sized_text)
    containers = tuple(running)
    found: list[Compared] = []
    for name, value in expected.items():
        feeds = limits.get(name, ())
        wanted: str | None = None
        seen: list[str] = []
        for limit in feeds:
            source = settings.get(limit.pin, "") if limit.pin else ""
            source = source or sized.get(name) or limit.floor
            try:
                wanted = limit_text(limit.kind, source)
            except SizingError:
                wanted = source
            mine = [each for each in containers if each.service == limit.service]
            if limit.kind == "replicas":
                seen.extend([str(len(mine))] if mine else [])
            else:
                seen.extend(running_text(limit, each) for each in mine)
        found.append(
            Compared(
                name=name,
                expected=value,
                sized=sized.get(name),
                limits=feeds,
                environment=(environment or {}).get(name, ()),
                wanted=wanted,
                running=tuple(sorted(set(seen))),
                basis=derived_basis(name, expected, sized, settings, cpu_mode),
            )
        )
    return tuple(found)
