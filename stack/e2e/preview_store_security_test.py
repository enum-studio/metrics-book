"""Repair named stores after the main chain and all of its readers."""

from e2e_support import E2eStack, JobRun
from test_phase_7 import named_store_observations


def test_named_stores_after_the_real_chain(stack: E2eStack, first_run: JobRun) -> None:
    assert (first_run.status, first_run.error) == ("passed", None)
    named_store_observations(stack)
