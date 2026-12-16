"""Read the shipped preview results without adding a stack or a chain."""

from pathlib import Path

import yaml
from e2e_support import E2eStack, JobRun
from full_template_previews_security_test import assert_previews
from test_phase_eight_screens import prepare as prepare_screens


def prepare(root: Path) -> None:
    prepare_screens(root)
    from testkit.reports import report_only

    report_only(root)
    # A team is one shell.yml declares, and only a team has a home to edit
    # (test_team_home_matches_person_cli). The group lists no page to preview.
    (root / "shell.yml").write_text(
        "groups:\n  - name: Marketing\n    teams: [marketing]\n    pages: []\n"
    )
    config = root / "stack.yml"
    document = yaml.safe_load(config.read_text())
    document.setdefault("reports", {})["previews"] = True
    document["checks"] = {"off": []}
    config.write_text(yaml.safe_dump(document))


def test_every_template_preview_finishes_in_one_chain(
    stack: E2eStack, first_run: JobRun
) -> None:
    before = stack.observe()
    assert_previews(stack, first_run, 16)
    assert stack.observe() == before
