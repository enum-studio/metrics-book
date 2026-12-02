"""What keeps the groups' stacks apart, and a module's state from the next."""

import json
import os
from dataclasses import replace
from pathlib import Path

import e2e_support
import pytest
from e2e_support import Handoff, Observed, e2e_name, stack_port
from testkit.names import DNS_LABEL

HANDED = Handoff(frozenset({"first"}), "first", "a" * 40)
CLEAN = Observed(frozenset({"first"}), frozenset(), "first", *["a" * 40] * 3)


def test_a_run_left_behind_fails_the_next_modules_check() -> None:
    assert HANDED.problems(CLEAN) == []
    left = replace(
        CLEAN, runs=frozenset({"first", "left"}), unfinished=frozenset({"left"})
    )
    assert HANDED.problems(left) == [
        "runs nobody handed on: ['left']",
        "unfinished requests or runs: ['left']",
    ]


def test_a_handoff_names_the_job_and_linked_request_without_relaxing_checks() -> None:
    left = replace(
        CLEAN,
        runs=frozenset({"first", "left"}),
        unfinished=frozenset({"left", "pending"}),
        jobs=(
            {
                "kind": "request",
                "id": "pending",
                "job": "catalog",
                "trigger": "deploy",
                "status": "taken",
                "run_id": "left",
            },
            {
                "kind": "run",
                "id": "left",
                "job": "catalog",
                "trigger": "deploy",
                "status": "running",
                "run_id": None,
            },
        ),
    )
    unexpected, unfinished, metadata = HANDED.problems(left)
    assert unexpected == "runs nobody handed on: ['left']"
    assert unfinished == "unfinished requests or runs: ['left', 'pending']"
    assert metadata.startswith("job metadata (up to 16 rows): ")
    assert json.loads(metadata.split(": ", 1)[1]) == list(left.jobs)


def test_another_served_run_or_commit_fails_the_next_modules_check() -> None:
    assert len(HANDED.problems(replace(CLEAN, served="other"))) == 1
    assert len(HANDED.problems(replace(CLEAN, head="b" * 40))) == 1
    assert len(HANDED.problems(replace(CLEAN, catalog_sha="b" * 40))) == 1
    assert HANDED.problems(replace(CLEAN, catalog_sha=None)) == []


def test_two_workers_share_no_name_or_port(monkeypatch: pytest.MonkeyPatch) -> None:
    chosen = {}
    for worker in ("gw0", "gw1"):
        monkeypatch.setenv("PYTEST_XDIST_WORKER", worker)
        chosen[worker] = (e2e_name("sample", "duckdb", "api"), stack_port())
    (name_0, port_0), (name_1, port_1) = chosen.values()
    assert name_0 != name_1 and port_0 != port_1
    assert name_0.endswith(os.environ["MB_TEST_DOCKER_RUN_ID"])


def test_stack_ports_remain_reserved_before_compose_starts() -> None:
    first = stack_port()
    assert stack_port() != first


def test_sha_checkout_names_fit_and_keep_run_ownership(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    checkout = Path("/srv/checkouts/a644e08e6f7879fa18bf1386ee16282be5b964e6")
    run_id = "b" * 32
    monkeypatch.setattr(e2e_support, "CORE_ROOT", checkout)
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", run_id)
    monkeypatch.setenv("PYTEST_XDIST_WORKER", "gw11")
    receiver = e2e_name("reverse_etl_sync", "postgres", "reverse_etl_receiver")
    network = e2e_name("railway") + "_network"
    assert max(len(receiver), len(network)) <= DNS_LABEL
    assert run_id in receiver and run_id in network
    assert receiver == e2e_name("reverse_etl_sync", "postgres", "reverse_etl_receiver")
    assert receiver != e2e_name("reverse_etl_sync", "duckdb", "reverse_etl_receiver")
    assert receiver != e2e_name("reverse_etl_sync", "postgres", "phase_7_probe")
    monkeypatch.setattr(
        e2e_support, "CORE_ROOT", checkout.with_name(checkout.name + "2")
    )
    assert receiver != e2e_name("reverse_etl_sync", "postgres", "reverse_etl_receiver")
