"""mb check: run the checks the change calls for."""

import os
import runpy
import shlex
import time
from contextlib import suppress
from dataclasses import asdict, replace
from datetime import UTC, datetime
from difflib import get_close_matches
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.checks.access import require_sample_project
from metrics_book.checks.changes import (
    ChangesError,
    all_files,
    changed_files,
    staged_files,
)
from metrics_book.checks.container_cpu import progress_status
from metrics_book.checks.durations import (
    cpu_ledger_warnings,
    duration_warnings,
    load_cpu_ledger,
    load_duration_ledger,
)
from metrics_book.checks.e2e_proofs import (
    e2e_checks,
    proof_decisions,
    with_run_groups,
)
from metrics_book.checks.full_run import (
    full_run_groups,
    release_entries,
    release_rotation,
    security_only,
)
from metrics_book.checks.light import (
    AREA_TESTS,
    light_invocations,
    select_tests,
    without_docker,
)
from metrics_book.checks.node_dependencies import require_node_dependencies
from metrics_book.checks.planning import planning
from metrics_book.checks.registry import (
    TEST_IMAGE_CHECK,
    check_deadline,
    checks_for,
    invocations,
    release_only_left_out,
    suite_invocation,
    test_image_plan,
    with_option,
    with_soft_dependencies,
    with_test_image_tags,
)
from metrics_book.checks.report import (
    append_progress,
    enter_repository_root,
    progress_in_use,
    progress_run_id,
    report,
    result_check,
    result_entry,
    run_planned,
    sample_load,
    summary_table,
    total_tests,
)
from metrics_book.checks.result_cache import global_bypass, plan_cache
from metrics_book.checks.runner import (
    CheckResult,
    Runner,
    default_budget,
    format_result,
    inherited_cpus,
    machine_cpu_ms,
    subprocess_runner,
)
from metrics_book.checks.services import borrowed
from metrics_book.commands import JsonOption, project_unusable
from metrics_book.conventions import GENERATED
from metrics_book.conventions.check import observe, owner_warnings, unused_exceptions
from metrics_book.conventions.load import RULE_BY_ID, load_conventions
from metrics_book.conventions.model import RULES
from metrics_book.dbt_packages import validate_lock
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import Project, ProjectError, as_refusal, parse_stack
from metrics_book.project.inputs import require_project_files
from metrics_book.project.syncs import load_syncs
from metrics_book.secrets import SecretsError
from metrics_book.secrets.manifest import ManifestNameError
from metrics_book.secrets.scopes import project_folder_findings
from metrics_book.secrets.stored import check_review_owner, check_stored_names

runner: Runner = subprocess_runner

END_TO_END = Path("stack/e2e")


@refusing(
    "check",
    (
        codes.CHECK_RUN,
        codes.CHECK_UNKNOWN_NAME,
        codes.CONVENTIONS_INVALID,
        codes.CONVENTIONS_UNKNOWN,
        codes.CONVENTIONS_FIXED,
        codes.CONVENTIONS_CONFLICT,
        codes.CONVENTIONS_EXCEPTION_INVALID,
        codes.CONVENTIONS_EXCEPTION_UNUSED,
        codes.CONVENTIONS_REQUIRED_SECTION_OFF,
        codes.CHECK_DURATION_LEDGER_INVALID,
        codes.CHECK_NODE_MODULES_MISSING,
        codes.CHECK_DEADLINE,
        codes.TEST_IMAGE_REFUSED,
        codes.E2E_UNAVAILABLE,
        codes.SECRETS_REFUSED,
        codes.SECRETS_CHECK,
        *codes.CODEOWNERS_PARSE,
        codes.ANONYMOUS_ROLE_NOT_VIEWER,
        codes.ANONYMOUS_NEEDS_SAMPLE_DATA,
        codes.ANONYMOUS_PAID_KEY,
        codes.ANONYMOUS_NOT_SAMPLE_PROJECT,
        codes.ANONYMOUS_SCHEMA,
        codes.WAREHOUSE_DROPS_INVALID,
        codes.WAREHOUSE_BUILD_NOT_READY,
        codes.CHECK_REQUIRED,
        codes.SYNC_REVIEW_REQUIRED,
        codes.SYNC_REVIEW_UNVERIFIED,
        codes.SYNC_PACKAGE_LOCK_UNTRACKED,
        codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
        codes.SYNC_DESTINATION_ADDRESS,
        codes.SYNC_NON_IDEMPOTENT,
        codes.SYNC_ADAPTER_UNREGISTERED,
        *codes.SHARED,
    ),
)
def command(
    only: Annotated[
        list[str] | None,
        typer.Option(
            "--only",
            help="Run named checks and dependencies; repeat: --only ruff_check.",
        ),
    ] = None,
    staged: Annotated[
        bool,
        typer.Option(
            "--staged",
            help="Check the staged files instead of the branch's changes. During a "
            "merge, the staged files that differ from MERGE_HEAD.",
        ),
    ] = False,
    everything: Annotated[
        bool,
        typer.Option(
            "--all",
            help="Check every file and scan local builds. Fixable HIGH/CRITICAL fail; "
            "unfixed HIGH warn, unfixed CRITICAL need a reviewed core exception. "
            "Missing builds warn. In the core, a full run keeps every "
            "*_security_test file and the e2e groups that hold one; the other "
            "pytest apps/cli, pytest stack/runner and web stack files and e2e "
            "groups wait for MB_TEST_ROTATION=all, and --json lists them under "
            "left_out_by_design and security_only.",
        ),
    ] = False,
    area: Annotated[
        bool,
        typer.Option(
            "--area",
            help=(
                "Run every test of each changed area instead of the light set. "
                "A project always does."
            ),
        ),
    ] = False,
    no_docker: Annotated[
        bool,
        typer.Option(
            "--no-docker", help="Leave Docker tests out of the core light set."
        ),
    ] = False,
    no_tests: Annotated[
        bool,
        typer.Option(
            "--no-tests",
            help="Run the core light set's format, lint and type checks and none "
            "of its tests, as the commit hook does.",
        ),
    ] = False,
    dry_run: Annotated[
        bool,
        typer.Option(
            "--dry-run", help="Print the checks and tests it would run; run nothing."
        ),
    ] = False,
    no_cache: Annotated[
        bool,
        typer.Option(
            "--no-cache",
            help="Run every check, and keep no result for a later run.",
        ),
    ] = False,
    end_to_end: Annotated[
        bool,
        typer.Option(
            "--e2e",
            help=(
                "Also run the end-to-end test: mb dev up on examples/ecommerce. "
                "Needs Docker and the core's checkout."
            ),
        ),
    ] = False,
    protected_base: Annotated[
        str | None,
        typer.Option(
            help="Protected review base of syncs and new app folders; defaults to "
            "origin's default branch."
        ),
    ] = None,
    jobs: Annotated[
        str | None,
        typer.Option(
            "--jobs",
            metavar="INTEGER",
            help=(
                "Budget of slots; defaults to one per usable CPU (affinity and "
                "cgroup limits, capped by the Docker engine's CPUs), fewer when "
                "memory cannot hold them. "
                "A heavier check runs alone; --jobs 1 runs serially."
            ),
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Run the format checks, linters, types and tests a change calls for.

    The change is every file that differs from the merge base with main or
    origin/main, whichever is closer, the staged files with --staged, or all
    files with --all. Nothing is fetched. During a merge, such as main merged
    into a branch, --staged takes the staged files that differ from MERGE_HEAD:
    the branch's own work and any conflict resolution, not what main changed,
    which was checked on main. One line per check shows pass or fail and how
    long it took; the exit code is 1 if any failed.

    Three modes. In the core, plain mb check runs the light set: format, lint
    and types for the changed files, the changed test files, the test beside
    each changed source file, and the fast suite. For apps/api, light runs use
    the unit project. Changed integration and security test files appear under
    area_tests_not_run. --area runs every test of each changed area. --all
    checks every file and adds the scanners. In a project, plain mb check is the
    area run. In the core, --json names the mode and lists the tests under
    tests, each with its reason: changed, beside_changed_file,
    shares_changed_support_file, api_unit_project,
    reads_changed_agent_evals_file, guards_changed_check_registry,
    guards_changed_fixture_scopes, guards_test_setup or fast_suite.
    A test's path is a file, or
    file::name for one test picked by itself, such as the grader's registry
    coverage test when a check module changes. It lists under area_tests_not_run
    what --area would run and the light set did not, and the plain output ends
    with them. --no-docker leaves Docker tests out of the core light set and
    lists their files there too. --no-tests runs none of the light set's tests
    and lists them there, to run on another machine.
    It collects tests to find their fixture dependencies. --dry-run prints the
    plan and runs
    nothing. --e2e is the area run plus the end-to-end test of stack/e2e, in
    the core's checkout only.
    Every scanner requires Docker and runs from its pinned image with mb's
    configuration. A project's stack.yml
    can turn checks off; one that does not read exits 2 with its problem.

    With conventions.yml, --json reports rules_changed, rules_off and exceptions
    under conventions. Missing CODEOWNERS coverage for /conventions.yml or
    /standards/ warns. Changing conventions or generated guidance rechecks all
    naming and SQL files. Only --all refuses unused exceptions, after all rule
    checks finish. Exceptions stay unjudged when a check that could match them
    is off, did not run or could not run.

    Unfixed CRITICAL exceptions require a reviewed core trivyignore.yaml change:
    CVE, package scope, statement, created_at and an unexpired expired_at within
    90 days. Project ignores cannot replace this policy.

    Project files must be regular files inside the project; an internal link to
    a regular file is allowed. project.input_type names a directory, invalid link
    or special file before any manifest is read. Move the blocking input aside
    and create a regular project file at the affected path.

    Each dbt model folder the change touches needs a README.md that describes
    it: model_folder.no_readme warns when one is missing, and
    model_folder.readme_unusable when it is a link, not UTF-8, over 32 KiB or
    in a folder whose name the catalog cannot show.
    Both are warnings and never fail the check.

    A mart or intermediate model's description that says only what one row is
    gets the warning model_description.only_grain. `mb quality --local` lists
    every section of the template a description lacks.

    The design kit's file checks of reports, blocks and pages (kit.literal.*,
    kit.role.property, kit.compose.*, and kit.file.encoding for a file that is
    not UTF-8) refuse, and so do the palette rules input at 3:1 on surface and
    lighter dark grounds; each refusal names the token, colour or fix that
    passes (mb help kit). These warn and never fail the check: ink under 7:1,
    a missing or stale look or kit block (mb fmt writes it) and
    kit.variant.stale. mb upgrade to project format 2 fixes what it can of
    these and lists the rest.

    A sync's unmask (syncs.yml) names only declared policy tags that one of
    its columns carries; a column whose tag is deny or unfit for it needs that
    tag under unmask. Refusals: sync.unmask_undeclared, sync.unmask_unused and
    sync.field_denied.

    access/anonymous.yml requires viewer, data and policy files byte for byte
    from the installed sample template or mb init, an empty secrets.yml,
    no search provider and the default DuckDB warehouse.
    The required anonymous_access check runs
    on every change and cannot be disabled. mb build checks before baking the
    file into the api image. ALLOW_ANONYMOUS_ACCESS=1 is the second lock; startup
    also requires a nonempty catalog with a template label on every dataset.
    Refusals: anonymous_role_not_viewer, anonymous_needs_sample_data,
    anonymous_paid_key and anonymous_not_sample_project.
    The demo must start from a fresh volume: converting a real project in place
    can retain old rows. These checks do not prove the contents of an existing volume.

    The check prevents mistakes, not an owner deliberately opening their own data.
    The lock only names installed templates; their sample marker, version, bytes and
    hub packages come from the installed mb. No secret files are allowed, apart from
    the empty directory marker written by mb init. Generated outputs excluded from
    images are ignored; the shipped dbt package lock is compared. Startup refuses
    MB_SEARCH_PROVIDER and requires every catalog label to name a shipped sample
    template. It cannot inspect warehouse rows.
    An owner can deliberately bypass the build check with a stock Dockerfile's
    ANONYMOUS_ACCESS build argument, a volume mounted over
    /project/access/anonymous.yml on a closed image, a compose override mounting
    another volume, a changed mb or a custom Dockerfile. Every bypass also needs
    ALLOW_ANONYMOUS_ACCESS=1. Always start the demo from a fresh volume.

    Offline sync coverage uses the protected base. mb verify (planned) binds
    this gate to GitHub's base-branch code-owner review.

    --all prepares test images alongside checks that do not read their tags.
    Source-addressed tags are shared through MB_TEST_JOBS_IMAGE,
    MB_TEST_API_IMAGE and MB_TEST_EVAL_IMAGE. Pinned tags must already exist
    with matching input labels. Standalone tests build under a shared file lock.
    Failed preparation lists blocked suites in --json under not_run and still
    runs checks that need no test image.

    Each check has a 1,800 second deadline. MB_CHECK_DEADLINE_SECONDS can lower
    it; values above 1800 are refused. A deadline kills the process group and
    fails with check.deadline. Suite worker counts use MB_TEST_WORKERS_<SUITE>.
    --json includes duration_ms (wall time), budget (slots), critical_path
    (the last check to finish), and started_ms (start offset) for each check.
    Without --jobs it adds budget_basis: the CPUs and host and engine memory
    the budget was chosen from, and limited_by, the one that set it. A suite
    gets the smaller of its default workers and half the slots, with --jobs
    too; MB_TEST_WORKERS_<SUITE> overrides that. A suite too long for one
    deadline runs as one check per area, such as "pytest apps/cli: check";
    most_workers caps a shard that runs one file at a time. Run one shard with
    mb check --only "pytest apps/cli: check".
    MB_CHECK_CPUS caps the available CPUs at a positive integer for nested runs.
    A check that starts containers, such as an e2e group, carries
    container_cpus: the CPU limits of the services its compose files keep up,
    plus worker_container_cpus for each worker when each worker starts its own.
    One budget covers workers, containers and image builds: the costs of the
    running checks stay within the slots. With --all, a check with an entry in
    docs/build/check-cpu.json costs its busy CPUs. Otherwise a check costs its
    workers, and one with a single worker, such as an e2e group, a fifth of
    its container_cpus. --json reports cost_slots.
    Failed checks retain findings in full, including Semgrep file, line, rule
    and what (message), and test_failed entries naming tests even at a deadline.

    In the core, --all compares docs/build/check-durations.json;
    no ledger file means no comparison. Projects do not compare durations.
    The ledger must be a JSON object with positive finite seconds, or the
    command refuses before planning with check.duration_ledger_invalid.
    --all warns above 1.5 times an entry, once per missing check name, and for
    entries absent from the full --all --e2e plan, including in dry runs.
    It also warns, with check.cpu_ledger_low, when the machine used far more CPU
    during the run than docs/build/check-cpu.json counts for its checks, or its
    average load passed 1.5 times its CPUs. Other work on the machine counts too.
    Warnings never affect the exit status. --json includes duration_warnings
    with measured_seconds, expected_seconds and a suggestion; a
    check.cpu_ledger_low entry has used_cpus, recorded_cpus, average_load and
    missing (checks without an entry) instead of seconds.
    To update from a quiet Mac run, save mb check --all --json output to
    .metrics_book/state/check-result.json. Map checks[].name to duration_ms / 1000:

    \b
    uv run python - <<'PY'
    import json
    from pathlib import Path
    ledger = Path("docs/build/check-durations.json")
    entries = json.loads(Path(".metrics_book/state/check-result.json").read_text())
    expected = json.loads(ledger.read_text())
    expected.update({c["name"]: c["duration_ms"] / 1000 for c in entries["checks"]
                 if c.get("code") != "check.deadline"
                 and c.get("cache", {}).get("status") != "hit"})
    ledger.write_text(json.dumps(expected, indent=2, sort_keys=True) + "\\n")
    PY

    In the core, --all admits checks using docs/build/check-cpu.json, a mapping
    of check names to [busy CPUs, workers measured]. A busy figure is
    machine_cpu_ms / duration_ms: the CPU the whole machine used while the check
    ran, image builds included, so it holds only for a check that ran alone on a
    machine with nothing else to do. Beside other checks, a check gets less CPU
    than it wants, and recording that admits too many next time. Save
    mb check --only NAME --no-cache --json from a quiet Linux machine whose
    Docker daemon runs there too, then update the ledger from it. The script
    skips a check that failed, one that overlapped another and one --only added
    for NAME. Measure test_images on a commit whose images are not built yet:

    \b
    uv run python - <<'PY'
    import json
    from pathlib import Path
    ledger = Path("docs/build/check-cpu.json")
    entries = json.loads(Path(".metrics_book/state/check-result.json").read_text())
    expected = json.loads(ledger.read_text()) if ledger.is_file() else {}
    added = entries.get("added_for_dependencies", [])
    ran = [c for c in entries["checks"]
           if c.get("cache", {}).get("status") != "hit"]
    def end(c):
        return c["started_ms"] + c["duration_ms"]
    expected.update({c["name"]: [c["machine_cpu_ms"] / c["duration_ms"], c["workers"]]
                     for c in ran
                     if c["passed"] and c["name"] not in added
                     and c["cpu_ms"] is not None and c["machine_cpu_ms"] is not None
                     and all(o is c or o["started_ms"] >= end(c)
                             or c["started_ms"] >= end(o) for o in ran)})
    ledger.write_text(json.dumps(expected, indent=2, sort_keys=True) + "\\n")
    PY

    Each run writes a separate progress-<YYYYMMDDTHHMMSSZ>-<pid>.jsonl file
    under .metrics_book/state/check/; the newest file is the latest run.
    MB_CHECK_STATE_DIR selects another progress directory. An unwritable
    directory refuses with filesystem.error; no fallback directory is used.
    A check appends a line with status "started" when it starts, and its
    result (status passed, failed or stopped, exit_code, duration_seconds,
    findings) the moment it ends. A last line with status "finished" marks a
    completed run, including failures. A stopped run has no finished line: a
    check with a started line and no result was still running. Each test
    suite's junit lands beside the file as <run_id>-<index>.xml when it ends.
    With --json, stderr names the progress file first and then each check's
    start and end, in seconds since the run began. A test check (pytest,
    Vitest) carries test_counts from its junit: total, passed, failed,
    errors and skipped; its end line and result line show them, and the
    run's test_counts adds them up (not in a project's output). Without
    --json, a terminal shows the running checks on one redrawn line, and
    other output gets a plain start line on stderr. Every run ends with one
    table of every check: status, test counts and seconds; on stdout, or on
    stderr beside --json. At start, the run keeps
    the 10 newest progress files and unfinished files owned by live processes.
    PIDs in file names and run_id are zero-padded to 10 digits.
    --dry-run leaves progress files alone.
    A stopped check gets TERM, then KILL 10 seconds later, so its test suite
    can write its junit. A stopped check that failed records its result
    before its Docker cleanup, with no wait for late creation. A check
    past its deadline waits up to 30 seconds more for late Docker creation
    before its cleanup.

    In the core, --all replays a check whose inputs are byte-identical to a
    green run of it, from a store in the user's cache folder (MB_CHECK_CACHE_DIR
    names another). The key holds the check's argv, deadline and environment,
    every file of the checkout by content, the commit, the process environment,
    the tool versions, the test images' ids, the UTC date and the checkout's
    path; any change to any file reruns every check, because the areas read each
    other. Only a clean pass is kept: exit 0 and, for a test suite, counts with
    nothing failed, errored or skipped; a run whose files changed while it ran
    keeps nothing. Never replayed: the image stage, scanners, checks that feed
    the conventions review, and a check named with --only, which runs and
    refreshes its entry. The light set, --area, projects, MB_TEST_ROTATION=all
    and --no-cache neither read nor keep results. A store that cannot be used
    turns the cache off and every check runs. --json gives each check a cache
    object (status hit, miss or bypass, code, key, for a hit from_run, for a
    miss changed_inputs and whether it was stored) and the run a result_cache
    summary; --dry-run --json shows the decision for each planned check. A
    replayed check has duration_ms 0 and no CPU figures. Codes: check.cache_hit,
    check.cache_miss, check.cache_bypass, check.cache_unavailable and the
    reasons: check.cache_off, check.cache_release, check.cache_mode,
    check.cache_stage, check.cache_scanner, check.cache_evidence and
    check.cache_requested.

    Example: mb check --jobs 4 --json
    """
    started = time.perf_counter()
    if only:
        conflicts = [
            flag
            for flag, enabled in (
                ("--area", area),
                ("--staged", staged),
                ("--no-docker", no_docker),
                ("--no-tests", no_tests),
            )
            if enabled
        ]
        if conflicts:
            raise refuse(
                codes.USAGE_CONFLICT,
                "--only cannot be combined with " + ", ".join(conflicts),
                field="--only",
                suggestion="Remove " + ", ".join(conflicts) + " to use --only",
                exit_code=2,
            )
        everything = True
    deadline_seconds = check_deadline()
    budget = None
    # Refuse a bad MB_CHECK_CPUS before planning, with or without --jobs.
    inherited_cpus()
    if jobs is None:
        budget = default_budget()
        jobs = str(budget.slots)
    try:
        parsed_jobs: int | None = int(jobs)
    except ValueError:
        parsed_jobs = None
    if parsed_jobs is None or parsed_jobs < 1:
        raise refuse(
            codes.USAGE,
            "--jobs must be a positive integer",
            field="--jobs",
            value=jobs if parsed_jobs is None else parsed_jobs,
            suggestion="Use --jobs 4, or --jobs 1 to run serially",
            exit_code=2,
        )
    if staged and everything:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--staged and --all cannot be combined",
            field="--staged",
            suggestion="use one of them",
            exit_code=2,
        )
    caller = Path.cwd()
    root = enter_repository_root()
    project = (root / "stack.yml").is_file()
    expected_durations = (
        load_duration_ledger(root) if everything and not project else None
    )
    expected_cpus = load_cpu_ledger(root) if everything and not project else None
    require_project_files(root)
    try:
        load_syncs(root)
    except (ProjectError, OSError) as error:
        raise as_refusal(error) from None
    if project:
        try:
            stack = parse_stack(
                (root / "stack.yml").read_text(newline=""),
                allow_missing_search=(root / "access/anonymous.yml").exists(),
            )
        except ProjectError as error:
            raise project_unusable(error) from None
        if (root / "access/anonymous.yml").exists():
            require_sample_project(root)
        check_stored_names(Project(root, stack))
        check_review_owner(root)
        if not (root / "access/anonymous.yml").exists():
            try:
                findings = project_folder_findings(Project(root, stack))
            except ManifestNameError as error:
                raise RefusalError([error.refusal], str(error)) from None
            except SecretsError:
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "Project secret declarations or encrypted folders are invalid.",
                    field="secrets.yml",
                    suggestion=(
                        "Run mb check's project_files check for names-only details."
                    ),
                ) from None
            if findings:
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "Encrypted folders contain names outside their container scopes.",
                    field="secrets",
                    value=len(findings),
                    suggestion=(
                        "Declare the name in secrets.yml for this container "
                        "or delete it from the encrypted file."
                    ),
                )
    try:
        if everything:
            paths = all_files(root)
        elif staged:
            paths = staged_files(root)
        else:
            paths = changed_files(root)
    except ChangesError as error:
        raise refuse(
            codes.REPOSITORY_NOT_FOUND, str(error), field="repository", exit_code=2
        ) from error

    # Required project checks also run when only a sibling or no file changed.
    paths = list(
        dict.fromkeys(
            [
                *paths,
                *(
                    path
                    for path in all_files(root)
                    if path.as_posix().endswith("access/anonymous.yml")
                ),
                *(
                    home / "access/anonymous.yml"
                    for home in (caller, *caller.parents)
                    if home.is_relative_to(root)
                    and (home / "stack.yml").is_file()
                    and (home / "access/anonymous.yml").exists()
                ),
            ]
        )
    )
    mode = "all" if everything else "area" if area or end_to_end or project else "light"
    left_out_by_design = (
        [
            {
                "name": name,
                "code": codes.CHECK_RELEASE_ONLY,
                "reason": "runs on release runs only (Martin, 23 November 2026)",
                "suggestion": "Set MB_TEST_ROTATION=all to run it, as a release does",
            }
            for name in sorted(release_only_left_out())
        ]
        if everything and not project
        else []
    )
    # A full run keeps every security test; a release runs the rest too
    # (checks/full_run.py). --only names what to run whole.
    lean = everything and not project and not only and not release_rotation()
    narrowed: list[str] = []
    release_details: dict[str, object] = (
        {"left_out_by_design": left_out_by_design} if everything and not project else {}
    )
    if lean:
        release_details["security_only"] = narrowed
    if no_docker and mode != "light":
        raise refuse(
            codes.USAGE,
            "--no-docker requires the core light set",
            field="--no-docker",
            value="true",
            exit_code=2,
            suggestion="Run mb check --no-docker in the core checkout",
        )
    if no_tests and mode != "light":
        raise refuse(
            codes.USAGE,
            "--no-tests requires the core light set",
            field="--no-tests",
            value="true",
            exit_code=2,
            suggestion="Run mb check --no-tests in the core checkout",
        )
    selected = select_tests(paths) if mode == "light" else []
    untested = list(dict.fromkeys(each.path for each in selected)) if no_tests else []
    if no_tests:
        selected = []
    try:
        loaded = load_conventions(root)
    except RefusalError:
        # The required conventions check reports invalid input with other checks.
        loaded = None
    convention_details = (
        {}
        if loaded is None
        else {
            "conventions": {
                "rules_changed": sum(
                    rule.kind != "off_only"
                    and getattr(loaded.conventions, rule.attribute) != rule.default
                    for rule in RULES
                ),
                "rules_off": len(loaded.off),
                "exceptions": len(loaded.exceptions),
            }
        }
    )
    review = owner_warnings(root) if project else []
    evidence: dict[str, list[dict[str, object]] | None] = {}
    widened = {
        "sqlfmt",
        "sqlfluff_lint",
        "dbt_rules",
        "semantic_rules",
        "staging_contracts",
    }
    all_paths = (
        all_files(root)
        if not everything
        and any(
            path.as_posix() in {"conventions.yml", GENERATED, "templates.lock.yml"}
            for path in paths
        )
        else paths
    )
    with planning():
        try:
            checks = checks_for(paths, all=everything)
            if all_paths is not paths:
                seen = {check.name for check in checks}
                checks += [
                    check
                    for check in checks_for(all_paths, all=everything)
                    if check.name in widened and check.name not in seen
                ]
            planned = [
                invocation
                for check in checks
                if mode != "light" or check.name not in AREA_TESTS
                for invocation in invocations(
                    check, all_paths if check.name in widened else paths
                )
            ]
            left_out = [
                invocation.name
                for check in checks
                if mode == "light" and check.name in AREA_TESTS
                for invocation in invocations(check, paths)
            ]
        except ProjectError as error:
            raise project_unusable(error) from error
    light, unrun = light_invocations(selected) if mode == "light" else ([], [])
    planned += light
    if no_docker:
        try:
            planned, docker_files = without_docker(planned)
        except ProjectError as error:
            raise project_unusable(error) from error
        left_out += docker_files
    left_out += [
        test.as_posix()
        for test in (*unrun, *untested)
        if test.as_posix() not in left_out
    ]
    tests = [
        {
            "path": each.id,
            "reason": each.reason,
            **({"source": each.source.as_posix()} if each.source else {}),
        }
        for each in selected
        if each.path not in unrun
    ]
    # A project's output is what it was before the light set: rule 16.
    light_details = (
        {}
        if project
        else {"mode": mode, "tests": tests, "area_tests_not_run": left_out}
    )
    triggered = {}
    if protected_base is not None:
        planned = [
            replace(
                item, argv=with_option(item.argv, "--protected-base", protected_base)
            )
            if item.name in ("sync_definitions", "app_files")
            else item
            for item in planned
        ]
    if lean:
        planned, narrowed[:], unsecured = security_only(root, planned)
        left_out_by_design += release_entries(unsecured)
    end_to_end = end_to_end or any(name.startswith("e2e ") for name in only or [])
    e2e_expected: dict[str, float] = {}
    if end_to_end:
        if not (root / END_TO_END).is_dir():
            raise refuse(
                codes.E2E_UNAVAILABLE,
                f"--e2e runs {END_TO_END}, which only the Metrics Book core's "
                "checkout has",
                field="--e2e",
                exit_code=2,
            )
        triggered = proof_decisions(
            changed_files(root), release=os.environ.get("MB_E2E_UPGRADES") == "full"
        )
        for name in only or []:
            proof = name.removeprefix("e2e ") + ".py"
            if proof in triggered:
                triggered[proof]["ran"] = True
                triggered[proof]["selected_by"] = "--only"
        grouped, e2e_expected = e2e_checks(root, triggered, parsed_jobs)
        if lean:
            keep = full_run_groups(
                runpy.run_path(str(root / END_TO_END / "e2e_selection.py"))
            )
            left_out_by_design += release_entries(
                each.name for each in grouped if each.name[4:] not in keep
            )
            grouped = [each for each in grouped if each.name[4:] in keep]
        planned.extend(grouped)
    scheduling_seconds = {**e2e_expected, **(expected_durations or {})} or None
    if everything and loaded:
        rule_checks = {name for rule in RULE_BY_ID.values() for name in rule.checks}
        planned = [
            observe(each, evidence) if each.name in rule_checks else each
            for each in planned
        ]
    planned = [
        replace(
            suite_invocation(each, parsed_jobs),
            deadline_seconds=deadline_seconds,
        )
        for each in planned
    ]
    # A check waits only for what is planned: one nothing changed for, or that
    # checks.off turns off, is not waited for.
    planned = with_soft_dependencies(planned)
    image_preparation = (
        TEST_IMAGE_CHECK
        if everything and (root / "stack/agent_evals/Dockerfile").is_file()
        else None
    )
    # A release still plans what this run leaves out by design.
    full_plan_names = {each.name for each in planned} | {
        str(each["name"]) for each in left_out_by_design
    }
    if (root / END_TO_END).is_dir():
        full_e2e_checks, _ = e2e_checks(root, {}, parsed_jobs)
        full_plan_names.update(each.name for each in full_e2e_checks)
    if image_preparation:
        full_plan_names.add(image_preparation.name)
        stage, *planned = test_image_plan(planned)
        planned.insert(0, replace(stage, deadline_seconds=deadline_seconds))
    only_details: dict[str, object] = {}
    if only:
        by_name = {each.name: each for each in planned}
        release_only = release_only_left_out()
        # A suite name such as "pytest apps/cli" selects every shard of it.
        expanded: dict[str, list[str]] = {}
        requested = list(only)
        only = []
        for name in requested:
            shards = sorted(each for each in by_name if each.startswith(f"{name}: "))
            if name not in by_name and shards:
                expanded[name] = shards
                only.extend(shards)
            else:
                only.append(name)
        for name in only:
            if name in release_only:
                raise refuse(
                    codes.CHECK_RELEASE_ONLY,
                    f"{name} runs on release runs only",
                    field="--only",
                    value=name,
                    suggestion=f"MB_TEST_ROTATION=all mb check --only {name}",
                )
            if name not in by_name:
                closest = get_close_matches(
                    name, sorted(by_name.keys() | release_only), n=5
                )
                raise refuse(
                    codes.CHECK_UNKNOWN_NAME,
                    "--only takes names from mb check --all --dry-run --json",
                    field="--only",
                    value=name,
                    suggestion=(
                        "Use "
                        + " ".join(f"--only {shlex.quote(each)}" for each in closest)
                        if closest
                        else "List names with mb check --all --dry-run --json"
                    ),
                )
        kept = set(only)
        pending = list(kept)
        while pending:
            invocation = by_name.get(pending.pop())
            if invocation:
                dependencies = invocation.after - kept
                kept.update(dependencies)
                pending.extend(dependencies)
        planned = [each for each in planned if each.name in kept]
        only_details = {"added_for_dependencies": sorted(kept - set(only))}
        if expanded:
            only_details["expanded_suites"] = expanded
    planned = with_run_groups(planned)
    # A check whose inputs match a green run is replayed, not run (result_cache.py).
    cache = plan_cache(
        root,
        with_test_image_tags(root, planned) if image_preparation else planned,
        unplanned=global_bypass(
            no_cache=no_cache,
            project=project,
            everything=everything,
            release=release_rotation(),
        ),
        conventions_evidence=frozenset(
            name for rule in RULE_BY_ID.values() for name in rule.checks
        )
        if everything and loaded
        else frozenset(),
        requested=frozenset(only or []),
        stage=TEST_IMAGE_CHECK.name,
        read_only=dry_run,
    )
    warnings = (
        duration_warnings([], expected_durations, full_plan_names)
        if expected_durations is not None
        else []
    )
    if not json_output:
        for omitted in left_out_by_design:
            typer.echo(
                f"{omitted['name']}: {omitted['reason']}; {omitted['suggestion']}"
            )
    if dry_run:
        shown = planned
        if not json_output:
            for warning in warnings:
                typer.echo(
                    f"warning: {warning['message']}; {warning['suggestion']}", err=True
                )
        emit(
            "check",
            Result(
                details={
                    "dry_run": True,
                    "budget": parsed_jobs,
                    **({"budget_basis": asdict(budget)} if budget is not None else {}),
                    **light_details,
                    **convention_details,
                    **release_details,
                    **only_details,
                    "triggered": triggered,
                    **(
                        {"result_cache": cache.summary()}
                        if everything and not project
                        else {}
                    ),
                    **(
                        {"duration_warnings": warnings}
                        if expected_durations is not None
                        else {}
                    ),
                    "planned": [
                        {
                            "name": each.name,
                            "area": each.area,
                            "argv": list(each.argv),
                            "weight": each.weight,
                            "deadline_seconds": each.deadline_seconds,
                            "expected_seconds": (scheduling_seconds or {}).get(
                                each.name
                            ),
                            "after": sorted(each.after),
                            "resources": sorted(each.resources),
                            "container_cpus": each.container_cpus,
                            "worker_container_cpus": each.worker_container_cpus,
                            "most_workers": each.most_workers,
                            **(
                                {"cache": cache.decisions[each.name].describe()}
                                if each.name in cache.decisions
                                else {}
                            ),
                        }
                        for each in shown
                    ],
                }
            ),
            json_output=json_output,
            text="\n".join(
                [
                    *([] if project else [f"mode: {mode}"]),
                    *(f"test: {each['path']} ({each['reason']})" for each in tests),
                    *(f"{each.name}: {' '.join(each.argv)}" for each in shown),
                    *([left_out_line(left_out)] if left_out else []),
                ]
            ),
        )
    if project and (root / "transform/dbt_project.yml").is_file():
        try:
            validate_lock(root)
        except (ProjectError, RefusalError) as error:
            refusal = as_refusal(error)
            result = CheckResult(
                "sync_definitions",
                "syncs",
                False,
                round((time.perf_counter() - started) * 1000),
                "",
                1,
                findings=tuple(asdict(item) for item in refusal.refusals),
            )
            if not json_output:
                typer.echo(format_result(result))
            report(
                "check",
                [result],
                json_output=json_output,
                results_key="checks",
                code=codes.CHECK_RUN,
                nothing_to_do="No checks apply to this change.",
            )
    if image_preparation:
        planned = with_test_image_tags(root, planned)
    order = {each.name: index for index, each in enumerate(planned)}
    planned, replayed = cache.split(planned)
    require_node_dependencies(planned, root)
    folder = Path(
        os.environ.get("MB_CHECK_STATE_DIR", root / ".metrics_book/state/check")
    )
    if not folder.is_absolute():
        raise OSError("MB_CHECK_STATE_DIR must name an absolute directory")
    folder.mkdir(parents=True, exist_ok=True)
    while True:
        run_id = progress_run_id(datetime.now(UTC), os.getpid())
        progress = folder / f"progress-{run_id}.jsonl"
        try:
            progress.touch(exist_ok=False)
        except FileExistsError:
            # An embedded CLI may run twice in the same process and UTC second.
            time.sleep(0.01)
        else:
            break
    for stale in sorted(progress.parent.glob("progress-*.jsonl"), reverse=True)[10:]:
        if not progress_in_use(stale):
            prefix = stale.stem.removeprefix("progress-")
            for pattern in (f"{prefix}-*.xml", f".{prefix}-*.xml.*.tmp"):
                for junit in stale.parent.glob(pattern):
                    junit.unlink(missing_ok=True)
            stale.unlink(missing_ok=True)
    if json_output:
        typer.echo(f"progress: {progress}", err=True)
    for each in replayed:
        append_progress(
            progress,
            run_id,
            {
                **result_entry(each, result_check(each, codes.CHECK_RUN)),
                "status": "passed",
                "exit_code": 0,
                "duration_seconds": 0,
            },
        )
        if json_output:
            typer.echo(f"[{0:8.1f}s] cached {each.name}", err=True)
        else:
            typer.echo(format_result(each, prefix=True))
    with (
        sample_load() as load,
        borrowed(
            (name for each in planned for name in each.services), root
        ) as services,
    ):
        finished: list[CheckResult] = []
        used_before = machine_cpu_ms()
        try:
            results = run_planned(
                planned,
                runner,
                root,
                json_output=json_output,
                jobs=parsed_jobs,
                prefix_output=True,
                run_started=started,
                reap_created=not no_docker,
                progress=progress,
                run_id=run_id,
                expected_seconds=scheduling_seconds,
                expected_cpus=expected_cpus,
                collected=finished,
            )
        except BaseException:
            # A stopped run keeps what already passed, so its rerun does not
            # repeat it; SIGTERM and SIGHUP arrive here as an interrupt.
            cache.finish(planned, finished, run_id, root)
            raise
    used_after = machine_cpu_ms()
    used_ms = (
        None if used_before is None or used_after is None else used_after - used_before
    )
    completed_names = {each.name for each in results}
    not_run = [each.name for each in planned if each.name not in completed_names]
    results = sorted(
        [*replayed, *cache.finish(planned, results, run_id, root)],
        key=lambda each: order.get(each.name, len(order)),
    )
    duration_ms = round((time.perf_counter() - started) * 1000)
    warnings = (
        duration_warnings(results, expected_durations, full_plan_names)
        if expected_durations is not None
        else []
    )
    if expected_cpus is not None:
        warnings += cpu_ledger_warnings(
            results,
            expected_cpus,
            used_ms,
            duration_ms,
            load=load,
            cpus=os.cpu_count() or 1,
        )
    if everything and loaded:
        review += unused_exceptions(loaded, evidence, results)
    if review:
        failed = any(
            finding["code"] == codes.CONVENTIONS_EXCEPTION_UNUSED for finding in review
        )
        result = CheckResult(
            "conventions_review",
            "conventions",
            not failed,
            0,
            "",
            int(failed),
            findings=tuple(review),
        )
        results.append(result)
        if not json_output:
            typer.echo(format_result(result))
            for finding in review:
                prefix = "warning: " if finding.get("severity") == "warning" else ""
                typer.echo(
                    f"{prefix}{finding['what']}; {finding['suggestion']}", err=True
                )
    if not json_output:
        for warning in warnings:
            typer.echo(
                f"warning: {warning['message']}; {warning['suggestion']}", err=True
            )
    # The closing table goes where the run's log goes, stderr beside --json,
    # before the line naming what the light set left out, which stays last.
    with suppress(BrokenPipeError):
        typer.echo("\n" + summary_table(results, not_run, duration_ms), err=json_output)
    if left_out and not json_output:
        typer.echo(left_out_line(left_out))
    append_progress(
        progress,
        run_id,
        {
            "status": "finished",
            **progress_status(
                next(
                    (
                        each.container_cpu_reason
                        for each in results
                        if each.container_cpu_reason
                    ),
                    None,
                )
            ),
            "passed": all(each.passed for each in results),
            "exit_code": 0 if all(each.passed for each in results) else 1,
        },
    )
    busy_cpus = round(
        sum((each.cpu_ms or 0) + (each.container_cpu_ms or 0) for each in results)
        / max(1, duration_ms),
        2,
    )
    if not json_output and budget is not None:
        typer.echo(
            f"budget: {budget.cpus} CPUs ({budget.cpu_source}), "
            f"busy {busy_cpus} CPUs, load max {max(load)}",
            err=True,
        )
    totals = total_tests(results)
    report(
        "check",
        results,
        json_output=json_output,
        results_key="checks",
        code=codes.CHECK_RUN,
        nothing_to_do="No checks apply to this change.",
        details={
            **light_details,
            **convention_details,
            **release_details,
            **only_details,
            **(
                {"duration_warnings": warnings}
                if expected_durations is not None
                else {}
            ),
            "full_test_rotation": os.environ.get("MB_TEST_ROTATION") == "all",
            **({"result_cache": cache.summary()} if everything and not project else {}),
            "triggered": triggered,
            "not_run": not_run,
            "budget": parsed_jobs,
            **({"budget_basis": asdict(budget)} if budget is not None else {}),
            "duration_ms": duration_ms,
            "load": load,
            "busy_cpus": busy_cpus,
            # What the machine used, image builds included; a project's output
            # keeps its keys (rule 16).
            **(
                {}
                if project
                else {
                    "machine_busy_cpus": None
                    if used_ms is None
                    else round(used_ms / max(1, duration_ms), 2)
                }
            ),
            "services": services.services,
            # A project's output keeps its keys (rule 16).
            **(
                {}
                if project
                else {"test_counts": asdict(totals) if totals is not None else None}
            ),
        },
    )


def left_out_line(names: list[str]) -> str:
    return f"Not run in the light set: {', '.join(names)}. mb check --area runs them."
