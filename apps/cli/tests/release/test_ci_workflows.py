"""The CI split: a light gate on every change, the heavy check set before a release."""

import re
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).resolve().parents[4] / ".github/workflows"
CI = yaml.safe_load((WORKFLOWS / "ci.yml").read_text())
CHECKS = yaml.safe_load((WORKFLOWS / "release-checks.yml").read_text())
CHANGED = (WORKFLOWS.parent / "changed-files.sh").read_text()
# PyYAML reads the bare key `on` as True.
ON = True


def steps(document: dict):
    for job in document["jobs"].values():
        yield from job["steps"]


def test_the_light_gate_runs_on_pull_requests_and_pushes_to_main():
    assert set(CI[ON]) == {"pull_request", "push"}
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
    " apps/cli/tests/agent_first/test_migration_lists_follow_journal.py"
    " stack/runner/tests/restore_inventory_security_test.py"
    " apps/cli/tests/agent_first/test_unique_source_shapes.py"
    " apps/cli/tests/agent_first/test_api_contract.py"
    " stack/monitoring/tests/test_probe.py"
    "::test_the_evidence_names_the_images_compose_starts"
    " apps/cli/tests/agent_first/reserved_name_guards_security_test.py"
    " apps/cli/tests/secrets/host_launch_security_test.py"
    "::test_every_compose_interpolation_is_reserved_for_projects"
    " apps/cli/tests/secrets/test_core_secrets.py"
    "::test_every_variable_a_core_container_reads_is_declared_or_not_a_secret"
    # A pull request that left copied files stale, a test folder in no shard and
    # an agent guide too long merged red: only a run of the whole suite saw them.
    # The deselected test asks Vitest, and this job installs no Node packages.
    " --deselect apps/cli/tests/checks/test_suite_shards.py"
    "::test_vitest_lists_every_file_in_exactly_one_shard"
    " apps/cli/tests/checks/test_suite_shards.py"
    " apps/cli/tests/init/test_assets.py"
    "::test_every_asset_equals_its_source_in_the_core"
    " apps/cli/tests/init/test_assets.py"
    "::test_examples_ecommerce_holds_what_this_mb_writes"
    " apps/cli/tests/init/test_init_project.py"
    "::test_the_block_stays_short_and_points_to_each_topic_file_once"
)


def test_the_light_gate_leaves_the_heavy_checks_to_the_release():
    runs = " ".join(step.get("run", "") for step in steps(CI))
    # The one pytest the light gate runs: fourteen file checks that take seconds.
    assert runs.count("pytest") == 1
    assert LIGHT_PYTEST in runs
    for heavy in ("mypy", "pnpm lint", "test:unit", "astro sync"):
        assert heavy not in runs


def test_the_light_gate_builds_the_page_preview_bundle():
    # No workflow ran the preview suite or any web test, so a page preview
    # bundle carrying the app shell merged red on the light gate.
    runs = [step.get("run", "") for step in CI["jobs"]["preview"]["steps"]]
    # look_tokens and kit-specimen take seconds and sat red on main the same way.
    assert (
        "pnpm --dir apps/web exec vitest run --project unit"
        " src/pages/preview-bundle.test.ts"
        " src/look_tokens.test.ts"
        " src/pages/kit-specimen.test.tsx"
    ) in runs


def test_the_light_gate_checks_the_types_of_the_web_app_and_the_api():
    # Neither ran before a merge, so a type error could sit on main until a release.
    job = CI["jobs"]["typescript"]
    assert [entry["app"] for entry in job["strategy"]["matrix"]["include"]] == [
        "web",
        "api",
    ]
    run = job["steps"][-1]["run"]
    assert 'pnpm --dir "apps/$APP" exec tsc --noEmit' in run
    assert 'exit "$failed"' in run
    # The names a pull request picks never become an option of ESLint.
    assert re.search(r"xargs -0 .*pnpm exec eslint --no-warn-ignored -- ", run)


def test_no_expression_reaches_a_light_run_script():
    runs = [step["run"] for step in steps(CI) if "run" in step]
    assert runs
    assert [run for run in runs if "${{" in run] == []


def test_the_light_gate_reads_file_names_nul_separated():
    assert "git diff -z" in CHANGED
    assert "git ls-files -z" in CHANGED
    reads = [step["run"] for step in steps(CI) if "xargs" in step.get("run", "")]
    assert len(reads) == 2
    assert [run for run in reads if "xargs -0 -r " not in run] == []


def test_no_changed_file_name_can_become_a_prettier_option():
    prettier = [step["run"] for step in steps(CI) if "prettier" in step.get("run", "")]
    assert prettier
    for run in prettier:
        assert run.rstrip().endswith(" --")


def test_a_push_checks_every_commit_it_carries():
    changed = [step for step in steps(CI) if step.get("id") == "changed"]
    assert len(changed) == 2
    for step in changed:
        assert step["env"]["BEFORE"] == "${{ github.event.before }}"
        assert step["run"].startswith(".github/changed-files.sh ")
    assert '("$BEFORE" HEAD)' in CHANGED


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
    assert set(CHECKS["jobs"]) == {"python", "typescript", "web"}
    for job in CHECKS["jobs"].values():
        assert job["permissions"] == {"contents": "read"}
        assert 1 <= job["timeout-minutes"] <= 30


def test_a_hand_run_of_the_release_checks_takes_no_ref():
    """checks-run matches the run's headSha, the tip of the branch it started on.
    A dispatch with a ref would check one commit and be filed under another."""
    assert not (CHECKS[ON]["workflow_dispatch"] or {}).get("inputs")
    assert "ref" in CHECKS[ON]["workflow_call"]["inputs"]


def test_the_release_checks_run_what_ci_used_to():
    runs = " ".join(step.get("run", "") for step in steps(CHECKS))
    for heavy in ("mypy", "pytest", "pnpm lint", "typecheck", "test:unit"):
        assert heavy in runs
    assert [r for step in steps(CHECKS) if "${{" in (r := step.get("run", ""))] == []


def test_the_release_checks_run_the_web_unit_tests():
    # They ran in no workflow, so three red files reached main unseen.
    runs = [step.get("run", "") for step in CHECKS["jobs"]["web"]["steps"]]
    assert "pnpm --dir apps/web test:unit" in runs


def test_no_workflow_runs_on_a_self_hosted_runner():
    # On a public repository a fork's pull request could reach it.
    workflows = sorted(WORKFLOWS.glob("*.yml"))
    assert workflows
    for path in workflows:
        for job in yaml.safe_load(path.read_text())["jobs"].values():
            labels = job.get("runs-on", [])
            labels = [labels] if isinstance(labels, str) else labels
            assert "self-hosted" not in labels, path.name
