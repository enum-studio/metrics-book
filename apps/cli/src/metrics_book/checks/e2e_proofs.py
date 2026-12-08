"""Inputs that require the expensive end-to-end proofs (architecture D8)."""

import math
import os
import runpy
import uuid
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path
from typing import NotRequired, TypedDict

from metrics_book.checks.containers import compose_cpus
from metrics_book.checks.registry import Invocation, suite_invocation


def e2e_checks(
    root: Path, decisions: dict[str, "ProofDecision"], budget: int
) -> tuple[list[Invocation], dict[str, float]]:
    selection = runpy.run_path(str(root / "stack/e2e/e2e_selection.py"))
    run_id = uuid.uuid4().hex
    checks = []
    expected = {}
    command = ("uv", "run", "--frozen", "pytest", "-q")
    stacks = selection["GROUP_STACKS"]
    if missing := selection["GROUP_SECONDS"].keys() - stacks.keys():
        raise ValueError(f"e2e groups without GROUP_STACKS entries: {sorted(missing)}")
    for group, seconds in selection["GROUP_SECONDS"].items():
        name = f"e2e {group}"
        if group + ".py" in decisions and not decisions[group + ".py"]["ran"]:
            continue
        parallel = group in {"no_stack", *selection["OWN_CASE_MODULES"]}
        invocation = Invocation(
            name,
            "stack",
            (
                *command,
                "-n",
                "8" if parallel else "1",
                *(
                    ("--dist", "load" if group == "no_stack" else "loadgroup")
                    if parallel
                    else ()
                ),
                "stack/e2e",
                "--e2e-group",
                group,
            ),
            environment={
                "MB_E2E_RUN_ID": run_id,
                "MB_E2E_CHECK_GROUP": group,
            },
            container_cpus=(
                0.0
                if stacks[group] is None
                else min(
                    compose_cpus(root / stacks[group][0], stacks[group][1]),
                    selection["STACK_BUSY_CPUS"],
                )
            ),
        )
        invocation = suite_invocation(invocation, budget)
        if seconds:
            cases = (
                selection["OWN_CASE_COUNTS"][group]
                if group in selection["OWN_CASE_MODULES"]
                else 1
            )
            expected[name] = float(math.ceil(cases / invocation.weight) * seconds)
        checks.append(proof_invocation(invocation, decisions))
    return checks, expected


ANFRA_INPUTS = (
    "stack/compose.yml",
    "examples/ecommerce/compose.yml",
    "apps/cli/src/metrics_book/assets/compose.yml",
)

PROOFS = {
    **dict.fromkeys(
        (
            "test_anfra_upgrade_contract.py",
            "test_anfra_grouped_upgrade_contract.py",
        ),
        ANFRA_INPUTS,
    ),
    "test_upgrade_from_wheel.py": (
        "apps/cli/**",
        "apps/api/src/app.test.ts",
        "apps/api/openapi.json",
        "apps/api/test/**",
        "stack/runner/pyproject.toml",
        "apps/api/package.json",
        "examples/ecommerce/**",
        "stack/e2e/test_upgrade_from_wheel.py",
        "stack/e2e/e2e_support.py",
        "stack/**",
        "templates/**",
        "docs/standards/**",
        "pyproject.toml",
        "uv.lock",
        "pnpm-lock.yaml",
    ),
}


class ProofDecision(TypedDict):
    ran: bool
    paths: list[str]
    selected_by: NotRequired[str]


def with_run_groups(planned: list[Invocation]) -> list[Invocation]:
    """Tell each planned e2e group every e2e group of the run.

    A full warning sweep checks its pin on every part's rows together, so a
    part refuses a run that leaves another part out (`require_every_part` in
    stack/e2e/warning_sweep.py). Called on the final plan, after --only.
    """
    groups = sorted(
        group
        for each in planned
        if (group := each.environment.get("MB_E2E_CHECK_GROUP"))
    )
    return [
        replace(
            each,
            environment={**each.environment, "MB_E2E_RUN_GROUPS": ",".join(groups)},
        )
        if "MB_E2E_CHECK_GROUP" in each.environment
        else each
        for each in planned
    ]


def proof_decisions(
    paths: Iterable[Path], *, release: bool = False
) -> dict[str, ProofDecision]:
    changed = sorted({path.as_posix() for path in paths})
    return {
        name: ProofDecision(
            ran=release
            or any(
                Path(p).full_match(pattern) for p in changed for pattern in patterns
            ),
            paths=[
                p
                for p in changed
                if any(Path(p).full_match(pattern) for pattern in patterns)
            ],
        )
        for name, patterns in PROOFS.items()
    }


def proof_invocation(
    invocation: Invocation, decisions: dict[str, ProofDecision]
) -> Invocation:
    return replace(
        invocation,
        argv=(
            *invocation.argv,
            *(
                f"--ignore=stack/e2e/{name}"
                for name, entry in decisions.items()
                if not entry["ran"]
            ),
        ),
        environment={
            **invocation.environment,
            "MB_E2E_UPGRADES": "full"
            if any(
                entry["ran"]
                for name, entry in decisions.items()
                if name.startswith("test_anfra")
            )
            else "",
        },
    )


def release_proof_environment() -> dict[str, str]:
    return {
        **os.environ,
        "MB_WARNING_SWEEP": "full",
        "MB_E2E_UPGRADES": "full",
        "MB_TEST_ROTATION": "all",
    }
