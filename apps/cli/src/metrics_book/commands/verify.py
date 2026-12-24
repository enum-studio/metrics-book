import hashlib
import os
import stat
from dataclasses import replace
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.verify import readonly_client
from metrics_book.verify.app_permissions import permission_changes, permission_lines
from metrics_book.verify.baseline import call, read, unreadable
from metrics_book.verify.checks import baseline_details, verify
from metrics_book.verify.pr_body import expected_changes
from metrics_book.verify.review import review_check


@refusing(
    "verify",
    (
        *codes.REMOTE_CODES,
        codes.USAGE,
        codes.VERIFY_SHA_MISMATCH,
        codes.VERIFY_DOCTOR,
        codes.VERIFY_HOST_CRASH_DUMPS,
        codes.VERIFY_BUDGET,
        codes.VERIFY_METRIC_UNANSWERED,
        codes.VERIFY_NUMBER_MOVED,
        codes.VERIFY_BASELINE_UNREADABLE,
        codes.VERIFY_NOT_FIRST_DEPLOY,
        codes.VERIFY_PR_BODY_UNREADABLE,
        codes.SYNC_REVIEW_UNVERIFIED,
        codes.PROJECT_UNUSABLE,
    ),
)
def command(
    sha: Annotated[
        str,
        typer.Option(
            help="Merged git SHA to verify; with --permissions-from, the later commit."
        ),
    ],
    baseline: Annotated[
        Path | None, typer.Option(help="Private baseline captured before merge.")
    ] = None,
    pr_body: Annotated[
        Path | None, typer.Option(help="Pull request body with expected_changes.")
    ] = None,
    first_deploy: Annotated[
        bool, typer.Option(help="Prove this deployment has no previous evidence.")
    ] = False,
    without_host_inventory: Annotated[
        bool,
        typer.Option(help="Allow unmeasured host inventory; keep measured failures."),
    ] = False,
    permissions_from: Annotated[
        str | None,
        typer.Option(
            metavar="COMMIT",
            help="Only list app permission changes from this local commit to --sha; "
            "no deployment or credential.",
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Check a deployment with MB_API_KEY using GET requests only.

    Enabled syncs also require current API review evidence for this SHA.
    GitHub.com classic protection is supported; unsupported or unverifiable
    review refuses. This command cannot refresh evidence or queue exports.

    Capture a baseline before merge. Save the PR body with gh pr view N --json
    body -q .body > pr.md. The reviewer checks the result's sha and
    pr_body_sha256 against the merge and saved PR body. This does not bind
    the local file to the SHA. Use none or - metric_name: reason in its
    single expected_changes section. Report failures for a person to resolve.

    In the project's folder it also lists which roles gain or lose a permission
    of an app between the baseline's commit and --sha, as apps/ gives them,
    such as "buyer gains: Create and change purchase orders", with what the
    permission covers and unmasks. It lists the permissions that change and,
    before and after, each other key of an app's file, such as origin or
    attributes. It names the policy files that changed and evaluates none, so a
    change to a policy alone shows as a changed file, not as a role's gain.
    --json carries it as app_permissions, with compared false and a reason
    where it could not look, and complete false where an app's file did not
    read. The list passes and fails nothing.

    For a pull request, before the merge, --permissions-from gives the same list
    between two local commits from git alone, with no deployment, network or
    credential, and none of the deployment checks. BASE_SHA is what git
    merge-base origin/main HEAD prints and HEAD_SHA what git rev-parse HEAD
    prints. Uncommitted changes are not listed.

    Example: mb verify --sha SHA --baseline baseline.json --pr-body pr.md --json

    Example: mb verify --permissions-from BASE_SHA --sha HEAD_SHA --json
    """
    if permissions_from is not None:
        deployment = (baseline, pr_body, url)
        if first_deploy or without_host_inventory or any(map(bool, deployment)):
            raise refuse(
                codes.USAGE,
                "--permissions-from reads two local commits and no deployment.",
                field="--permissions-from",
                suggestion="Give it with --sha alone, and --json if wanted.",
                exit_code=2,
            )
        _list_permissions(permissions_from, sha, json_output)
    if (first_deploy and (baseline is not None or pr_body is not None)) or (
        not first_deploy and (baseline is None or pr_body is None)
    ):
        raise refuse(
            codes.USAGE,
            "Choose --baseline and --pr-body together, or --first-deploy.",
            field="--first-deploy",
            suggestion="Supply exactly one verification form.",
            exit_code=2,
        )
    context: dict[str, object] = {"baseline_age_months": None, "baseline_git_sha": None}
    try:
        client, principal = readonly_client(url)
        before = read(baseline) if baseline is not None else None
        context.update(baseline_details(before))
        # Read now, so that no later refusal drops the list.
        permissions = permission_changes(
            None if before is None else before.git_sha, sha
        )
        if before is not None and before.git_sha == sha:
            permissions["rollback"] = True
        context["app_permissions"] = permissions
        if before is not None and before.origin != client.origin:
            raise unreadable(
                "--baseline", str(baseline), "A baseline is for one origin."
            )
        if before is not None and before.principal != principal:
            raise unreadable(
                "principal",
                principal.id,
                "A baseline and its verification use the same account and roles; "
                f"the baseline has {before.principal.id} with "
                f"{','.join(before.principal.roles)}.",
            )
        expected: frozenset[str] = frozenset()
        digest = None
        if pr_body is not None:
            try:
                descriptor = os.open(pr_body, os.O_RDONLY | os.O_NONBLOCK)
                with os.fdopen(descriptor, "rb") as file:
                    if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                        raise ValueError("The PR body must be a regular file.")
                    raw = file.read()
                expected = expected_changes(raw.decode())
            except (OSError, ValueError) as error:
                raise refuse(
                    codes.VERIFY_PR_BODY_UNREADABLE,
                    str(error)
                    if isinstance(error, ValueError)
                    else "Read a PR body with one expected_changes section: none, or "
                    "- metric_name: reason lines, outside code fences.",
                    field="--pr-body",
                    value=str(pr_body),
                    suggestion="Save a readable regular UTF-8 file without a byte "
                    "order mark, using only ## expected_changes followed by a newline "
                    "and none or plain - metric_name: reason lines.",
                ) from None
            digest = hashlib.sha256(raw).hexdigest()
        result = verify(
            client,
            principal,
            sha,
            before,
            expected,
            without_host_inventory,
            lambda message: typer.echo(message, err=True),
        )
        review = call(client, "read_sync_review")
        checked_review = review_check(review, sha)
        result = replace(
            result,
            checks=(*result.checks, checked_review),
            refusals=(
                *result.refusals,
                *((checked_review.refusal(),) if not checked_review.passed else ()),
            ),
            details={**result.details, "review": review},
        )
    except RefusalError as error:
        for key, value in context.items():
            error.details.setdefault(key, value)
        if not json_output:
            _print_context(error.details, failed=True)
        raise
    # Nothing binds the file to the merge: the reviewer compares these two.
    result.details.update(sha=sha, pr_body_sha256=digest)
    result.details["app_permissions"] = permissions
    if not json_output:
        _print_context(result.details, failed=not result.ok)
        skipped_review = result.details.get("review")
        if isinstance(skipped_review, dict) and skipped_review.get("enabled") is False:
            typer.echo(
                "Not compared: review: no sync declarations",
                err=not result.ok,
            )
    summary = "Deployment checks passed."
    if "compared" in result.details:
        compared = result.details["compared"]
        assert isinstance(compared, dict)
        points = compared["points"]
        summary += (
            f" Compared {compared['metrics']} of {compared['metrics_total']} metrics, "
            f"{points} point{'s' if points != 1 else ''}."
        )
    emit(
        "verify",
        result,
        json_output=json_output,
        text=summary + " " + str(result.details),
    )


def _list_permissions(before: str, sha: str, json_output: bool) -> None:
    report = permission_changes(before, sha)
    if not report["compared"]:
        error = refuse(
            codes.USAGE,
            f"App permissions not compared: {report['reason']}.",
            field="--permissions-from",
            value=before,
            suggestion="Give --permissions-from and --sha as full ids of local "
            "commits, as git rev-parse prints them, in the project's folder.",
            exit_code=2,
        )
        error.details["app_permissions"] = report
        raise error
    emit(
        "verify",
        Result(details={"sha": sha, "app_permissions": report}),
        json_output=json_output,
        text="\n".join(permission_lines(report)) or "No app in apps/ at either commit.",
    )


def _print_context(details: dict[str, object], *, failed: bool) -> None:
    typer.echo(
        f"Baseline {details['baseline_git_sha']}: "
        f"{details['baseline_age_months']} calendar months old, "
        f"captured {details.get('baseline_captured_at', 'unavailable')}.",
        err=failed,
    )
    excluded = details.get("not_compared", {})
    assert isinstance(excluded, dict)
    for name, reason in excluded.items():
        typer.echo(f"Not compared: {name}: {reason}", err=failed)
    permissions = details.get("app_permissions")
    if isinstance(permissions, dict):
        for line in permission_lines(permissions):
            typer.echo(line, err=failed)
