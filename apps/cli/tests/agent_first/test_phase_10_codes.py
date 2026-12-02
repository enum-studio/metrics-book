import pytest

from metrics_book.output import codes


@pytest.mark.parametrize(
    "code",
    (
        "upgrade.version_invalid",
        "upgrade.mb_version_mismatch",
        "upgrade.downgrade",
        "upgrade.dirty_tree",
        "upgrade.format_ahead",
        "upgrade.no_migration",
        "upgrade.migration_failed",
        "upgrade.changelog_missing",
        "upgrade.check_failed",
        "verify.sha_mismatch",
        "verify.doctor",
        "verify.host_crash_dumps",
        "verify.budget",
        "verify.metric_unanswered",
        "verify.number_moved",
        "verify.baseline_unreadable",
        "verify.not_first_deploy",
        "verify.pr_body_unreadable",
        "build.target_requires_postgres",
        "build.target_requires_env",
        "build.core_version_mismatch",
        "build.core_image_unavailable",
        "host_metrics.not_root",
        "host_metrics.not_linux",
        "host_metrics.path_invalid",
        "host_metrics.project_invalid",
        "host_metrics.systemd_failed",
    ),
)
def test_phase_10_code_is_registered_and_excluded_from_brand(code: str) -> None:
    assert code in codes.ALL
    assert code not in codes.BRAND
