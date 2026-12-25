"""A maintainer's paid run on a real BigQuery account, without Docker: a project loads,
builds, is copied into the lake and is served with the right rows.

    uv run --frozen pytest -s -n 0 stack/e2e_real/test_build_and_copy.py

docs/agents/checking.md, "The paid tests on a real account", names the variables. The
steps are in e2e_scenario; test_stand_in runs the same ones without an account."""

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

import pytest
from e2e_redact import run_redacted
from preflight import SCALE, STATE, preflight, program_environment

from metrics_book.output.refusal import RefusalError

EVIDENCE = STATE / "build_and_copy.json"
RUN = Path(__file__).with_name("e2e_run.py")


def test_a_project_loads_builds_is_copied_and_is_served() -> None:
    environ = {**os.environ, SCALE: os.environ.get(SCALE, "0.02")}
    try:
        preflight(environ)
    except RefusalError as error:
        pytest.fail(json.dumps([asdict(item) for item in error.refusals]))
    EVIDENCE.unlink(missing_ok=True)
    # A process of its own, so that all it and its children print passes one filter.
    code = run_redacted(
        [sys.executable, str(RUN), f"--evidence={EVIDENCE}"],
        program_environment(environ),
    )
    assert code == 0, f"the run failed; its evidence is in {EVIDENCE.name}"
    evidence = json.loads(EVIDENCE.read_text())
    assert evidence["status"] == "passed"
    assert {step["status"] for step in evidence["steps"].values()} == {"passed"}
