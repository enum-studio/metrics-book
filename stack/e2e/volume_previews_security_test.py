"""Read production volume renders from the existing chain on both warehouses."""

from pathlib import Path

import pytest
from e2e_support import SUMMARY, E2eStack, JobRun
from full_template_previews_security_test import assert_previews


def prepare(root: Path) -> None:
    receiver = root / ".metrics_book/state/dev/receiver.env"
    receiver.parent.mkdir(parents=True, mode=0o700)
    receiver.write_text("ALERT_WEBHOOK_URL=http://host.docker.internal:9/\n")
    receiver.chmod(0o600)


def test_production_volume_previews(
    request: pytest.FixtureRequest, stack: E2eStack, first_run: JobRun
) -> None:
    # Every page of the example for the viewer role in light and dark: 16 pages
    # since a sub page (management/profit/by-market) and the three guides
    # arrived. The core's own guides are not the project's and get no preview.
    budget = assert_previews(stack, first_run, 0, page_count=32, allow_budget=True)
    request.config.stash[SUMMARY].append(
        f"{stack.warehouse} scale_1 preview_budget_exhausted: {budget}"
    )
