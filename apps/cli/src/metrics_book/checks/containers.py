"""What a check's containers can draw, read from the compose files it starts.

The scheduler admits a check that starts a stack by the CPU limits of the
services that stay up, and keeps the sum over running checks within the
container budget (architecture D13).
"""

import ast
import math
import os
import re
from collections.abc import Iterable
from pathlib import Path
from typing import NamedTuple

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import refuse

# Limits are ceilings. On the 12-CPU test VM, 25 November 2026, four own-source
# workers drew 2.8 busy CPUs; on 1 December eight stacks, 64 CPUs of limits,
# drew 7 to 10 container CPUs while the host ran at load 40 to 48 with 3 to 5%
# idle. Twice the CPUs admits two stacks with monitoring or three without.
CONTAINER_OVERCOMMIT = 2
CONTAINER_CPUS_ENV = "MB_CHECK_CONTAINER_CPUS"
# A limit with a default, such as jobs' `${MB_JOBS_CPUS:-${MB_HOST_JOBS_CPUS:-2}}`.
DEFAULTED = re.compile(r"^\$\{\w+:-(.*)\}$")


def cpus_value(value: object) -> float:
    """A CPU limit as compose declares it, an interpolation read at its innermost
    default. A test stack sizes jobs and anfra from the host (`mb dev up`), but
    the scheduler plans every stack at the floors in the file: limits are
    ceilings, and planning at the host's size would admit one stack at a time."""
    text = str(value)
    while match := DEFAULTED.match(text):
        text = match[1]
    return float(text)


def compose_cpus(
    path: Path,
    profiles: Iterable[str] = (),
    *,
    profiled_only: bool = False,
    require_limits: bool = True,
) -> float:
    """The CPU limits of the services `docker compose up` keeps running.

    A service runs when it has no profiles or one of them is turned on. A
    service another one waits for with service_completed_successfully is a
    one-shot step that exits before the stack serves, so it does not count.
    Replicas multiply. Every running service must declare a CPU limit.
    profiled_only counts just the services a turned-on profile adds. Without
    require_limits, a service with no CPU limit counts nothing.
    """
    services: dict[str, dict[str, object]] = (
        yaml.safe_load(path.read_text())["services"] or {}
    )
    active = set(profiles)
    one_shot = {
        name
        for service in services.values()
        for name, condition in _depends_on(service).items()
        if condition == "service_completed_successfully"
    }
    total = 0.0
    for name, service in services.items():
        wanted = service.get("profiles")
        if (
            name in one_shot
            or (isinstance(wanted, list) and not active.intersection(wanted))
            or (profiled_only and not isinstance(wanted, list))
        ):
            continue
        deploy = service.get("deploy")
        deploy = deploy if isinstance(deploy, dict) else {}
        resources = deploy.get("resources")
        limits = resources.get("limits") if isinstance(resources, dict) else None
        cpus = (limits or {}).get("cpus") if isinstance(limits, dict) else None
        cpus = service.get("cpus", cpus)
        if cpus is None:
            if not require_limits:
                continue
            raise ValueError(f"{path}: service {name} declares no CPU limit")
        replicas = deploy.get("replicas", 1)
        # Read at its innermost default too: one anfra unless sized.
        total += cpus_value(cpus) * int(cpus_value(replicas))
    return total


class Stack(NamedTuple):
    """A compose file a check's tests keep up, relative to the checkout."""

    compose: str
    profiles: tuple[str, ...] = ()
    profiled_only: bool = False


def stacks_cpus(stacks: Iterable[Stack], root: Path = Path()) -> float:
    """The CPU limits of the stacks a check keeps up, each counted once.

    A checkout without a stack's compose file, such as a project repository,
    starts none of it. A service without a CPU limit counts nothing here, so a
    half-edited compose file never stops planning; stack/tests'
    compose_security_test refuses one in the core.
    """
    return sum(
        compose_cpus(
            root / each.compose,
            each.profiles,
            profiled_only=each.profiled_only,
            require_limits=False,
        )
        for each in stacks
        if (root / each.compose).is_file()
    )


class WorkerContainer(NamedTuple):
    """A container each test worker starts and keeps up for its session.

    `source` is where its CPU limit is declared, relative to the checkout: a
    compose file, whose service `name` it copies, or a testkit module (Python
    or TypeScript), whose constant `name` it passes to docker run --cpus.
    """

    source: str
    name: str


def worker_cpus(containers: Iterable[WorkerContainer], root: Path = Path()) -> float:
    """The CPU limits one test worker's own containers hold, each counted once.

    A checkout without a source, such as a project repository, starts none of
    it, and a source without the limit counts nothing, as in stacks_cpus.
    """
    total = 0.0
    for each in containers:
        path = root / each.source
        if not path.is_file():
            continue
        if path.suffix in {".yml", ".yaml"}:
            services = yaml.safe_load(path.read_text())["services"] or {}
            service = services.get(each.name) or {}
            deploy = service.get("deploy") or {}
            limits = (deploy.get("resources") or {}).get("limits") or {}
            cpus = service.get("cpus", limits.get("cpus"))
        elif path.suffix == ".ts":
            match = re.search(
                rf"^(?:export )?const {re.escape(each.name)}(?::\s*\w+)?\s*=\s*"
                r'"?([0-9.]+)"?\s*;',
                path.read_text(),
                re.MULTILINE,
            )
            cpus = match.group(1) if match else None
        else:
            cpus = _module_constant(path, each.name)
        if cpus is not None:
            total += cpus_value(cpus)
    return total


def _module_constant(path: Path, name: str) -> object:
    """A module-level literal, read without importing the module."""
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign):
            targets, value = node.targets, node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            targets, value = [node.target], node.value
        else:
            continue
        if any(isinstance(each, ast.Name) and each.id == name for each in targets):
            return ast.literal_eval(value)
    return None


def workers_within(
    workers: int, stack_cpus: float, per_worker: float, budget: float
) -> int:
    """The most of `workers` whose own containers and the shared stacks fit the
    container budget, and at least one: a check that does not fit with one
    worker runs alone, as admission allows (architecture D13)."""
    if per_worker <= 0:
        return workers
    return max(1, min(workers, math.floor((budget - stack_cpus) / per_worker)))


def _depends_on(service: dict[str, object]) -> dict[str, str | None]:
    depends = service.get("depends_on")
    if isinstance(depends, dict):
        return {
            name: entry.get("condition") if isinstance(entry, dict) else None
            for name, entry in depends.items()
        }
    if isinstance(depends, list):
        return dict.fromkeys(map(str, depends))
    return {}


def container_budget(cpus: int) -> float:
    """The CPU limits running checks' containers may hold at once."""
    value = os.environ.get(CONTAINER_CPUS_ENV)
    if value is None:
        return float(CONTAINER_OVERCOMMIT * cpus)
    try:
        budget = float(value)
    except ValueError:
        budget = 0
    if not (math.isfinite(budget) and budget > 0):
        raise refuse(
            codes.USAGE,
            f"{CONTAINER_CPUS_ENV} must be a positive number of CPUs",
            field=CONTAINER_CPUS_ENV,
            value=value,
            suggestion=f"Set {CONTAINER_CPUS_ENV}={CONTAINER_OVERCOMMIT * cpus}",
            exit_code=2,
        )
    return budget
