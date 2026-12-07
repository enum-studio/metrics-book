"""The CI split: a light gate on every change, the heavy check set before a release."""

import re
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).resolve().parents[4] / ".github/workflows"
CI = yaml.safe_load((WORKFLOWS / "ci.yml").read_text())
CHECKS = yaml.safe_load((WORKFLOWS / "release-checks.yml").read_text())
# PyYAML reads the bare key `on` as True.
ON = True


def steps(document: dict):
    for job in document["jobs"].values():
        yield from job["steps"]


def test_the_light_gate_runs_on_pull_requests_pushes_to_main_and_the_merge_queue():
    assert set(CI[ON]) == {"pull_request", "push", "merge_group"}
    assert CI[ON]["push"] == {"branches": ["main"]}
    assert CI["permissions"] == {}


def test_every_light_job_is_capped_at_two_minutes_and_read_only():
    assert CI["jobs"]
    for job in CI["jobs"].values():
        assert job["timeout-minutes"] == 2
        assert job["permissions"] == {"contents": "read"}


LIGHT_PYTEST = (
    "uv run --frozen pytest -q"
    " apps/cli/tests/agent_first/test_public_repository.py"
    " apps/cli/tests/agent_first/atomic_security_test.py"
)


def test_the_light_gate_leaves_the_heavy_checks_to_the_release():
    runs = " ".join(step.get("run", "") for step in steps(CI))
    # The one pytest the light gate runs: two security tests that take seconds.
    assert runs.count("pytest") == 1
    assert LIGHT_PYTEST in runs
    for heavy in (
        "mypy",
        "pnpm lint",
        "typecheck",
        "test:unit",
        "astro sync",
    ):
        assert heavy not in runs


def test_no_expression_reaches_a_light_run_script():
    runs = [step["run"] for step in steps(CI) if "run" in step]
    assert runs
    assert [run for run in runs if "${{" in run] == []


def test_the_light_gate_reads_file_names_nul_separated():
    runs = " ".join(step.get("run", "") for step in steps(CI))
    assert "git diff -z" in runs
    assert "xargs -0" in runs


def test_no_changed_file_name_can_become_a_prettier_option():
    prettier = [step["run"] for step in steps(CI) if "prettier" in step.get("run", "")]
    assert prettier
    for run in prettier:
        assert run.rstrip().endswith(" --")


def test_a_push_checks_every_commit_it_carries():
    changed = next(step for step in steps(CI) if step.get("id") == "changed")
    assert changed["env"]["BEFORE"] == "${{ github.event.before }}"
    assert '"$BEFORE" HEAD' in changed["run"]
    # Without the commit before the push, every matching file is checked.
    assert "git ls-files -z" in changed["run"]


def test_both_workflows_pin_every_action_and_drop_credentials():
    for document in (CI, CHECKS):
        uses = [step["uses"] for step in steps(document) if "uses" in step]
        assert uses
        assert [u for u in uses if not re.search(r"@[0-9a-f]{40}$", u)] == []
        for step in steps(document):
            if step.get("uses", "").startswith("actions/checkout@"):
                assert step["with"]["persist-credentials"] is False


def test_the_release_checks_are_callable_and_manual_with_no_default_permission():
    assert set(CHECKS[ON]) == {"workflow_call", "workflow_dispatch"}
    assert CHECKS["permissions"] == {}
    assert set(CHECKS["jobs"]) == {"python", "typescript"}
    for job in CHECKS["jobs"].values():
        assert job["permissions"] == {"contents": "read"}
        assert 1 <= job["timeout-minutes"] <= 30


def test_the_release_checks_run_what_ci_used_to():
    runs = " ".join(step.get("run", "") for step in steps(CHECKS))
    for heavy in ("mypy", "pytest", "pnpm lint", "typecheck", "test:unit"):
        assert heavy in runs
    assert [r for step in steps(CHECKS) if "${{" in (r := step.get("run", ""))] == []


def test_sign_off_also_reports_on_merge_queue_commits():
    sign_off = yaml.safe_load((WORKFLOWS / "sign-off.yml").read_text())
    assert {"pull_request", "merge_group"} <= set(sign_off[ON])


def test_no_workflow_can_satisfy_or_post_the_full_suite_check():
    # The VM's GitHub App alone posts the commit status "Full suite", and the
    # ruleset pins the required check to that app. A workflow that ran a job or
    # step of that name, or could write a commit status, could post it instead.
    workflows = sorted(WORKFLOWS.glob("*.yml"))
    assert workflows
    assert not (WORKFLOWS / "full-suite.yml").exists()

    def permissions(node):
        if isinstance(node, dict):
            yield node.get("permissions")
            for value in node.values():
                yield from permissions(value)
        elif isinstance(node, list):
            for value in node:
                yield from permissions(value)

    for path in workflows:
        document = yaml.safe_load(path.read_text())
        assert document["name"] != "Full suite", path.name
        for job_id, job in document["jobs"].items():
            assert job_id != "full-suite", path.name
            assert job.get("name") != "Full suite", path.name
            for step in job.get("steps", []):
                assert step.get("name") != "Full suite", path.name
        for granted in permissions(document):
            if isinstance(granted, dict):
                assert granted.get("statuses") != "write", path.name
        assert not re.search(r"statuses:\s*write", path.read_text()), path.name


def test_no_workflow_runs_on_a_self_hosted_runner():
    # On a public repository a fork's pull request could reach it.
    workflows = sorted(WORKFLOWS.glob("*.yml"))
    assert workflows
    for path in workflows:
        for job in yaml.safe_load(path.read_text())["jobs"].values():
            labels = job.get("runs-on", [])
            labels = [labels] if isinstance(labels, str) else labels
            assert "self-hosted" not in labels, path.name
