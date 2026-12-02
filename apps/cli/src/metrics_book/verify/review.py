from collections.abc import Mapping
from datetime import UTC, datetime

from metrics_book.output import codes
from metrics_book.output.result import Check


def review_check(report: Mapping[str, object], sha: str) -> Check:
    passed = report.get("git_sha") == sha and report.get("enabled") is False
    if report.get("enabled") is True:
        try:
            expiry = report.get("expires_at")
            expires = (
                datetime.fromisoformat(expiry) if isinstance(expiry, str) else None
            )
            passed = (
                report.get("git_sha") == sha
                and report.get("verified") is True
                and expires is not None
                and expires.tzinfo is not None
                and 0 < (expires - datetime.now(UTC)).total_seconds() <= 300
                and all(
                    isinstance(report.get(field), str) and bool(report[field])
                    for field in (
                        "repository",
                        "branch",
                        "definition_digest",
                        "ownership_digest",
                    )
                )
            )
        except ValueError:
            passed = False
    return Check(
        codes.SYNC_REVIEW_UNVERIFIED,
        "deployment_review",
        "verified" if passed else "unverified",
        "Enabled syncs require current protected data-owner review "
        "for the deployed SHA.",
        passed,
        "Ask a project administrator to establish protected ownership and expose "
        "GitHub Administration, contents and pull-request reads to the API verifier.",
    )
