"""The bounded job names monitoring accepts without importing project code."""

import re
from collections.abc import Mapping
from pathlib import Path

JOB_NAMES = frozenset(
    (
        "chain",
        "report_previews",
        "page_exports",
        "kit_preview",
        "records_orphans",
        "sync",
        "load",
        "feeds",
        "transform",
        "copy_raw",
        "policy_tag_lineage",
        "publish",
        "prune",
        "rollback",
        "catalog",
        "model_profiles",
        "map_tiles",
        "noop",
        "ops_explain",
        "ops_disk",
        "bench",
        "restore_test",
        "backup",
        "retention",
        "expire_query_results",
        "anonymous_prune",
        "quality_score",
        "serving_tables",
        "records_refresh",
        "usage",
    )
)


def project_jobs(root: Path) -> frozenset[str]:
    """The project's own job names; a leading underscore marks a shared module."""
    return frozenset(
        path.stem
        for path in (root / "jobs").glob("*.py")
        if not path.stem.startswith("_")
    )


def reviewed_job(job: str, environ: Mapping[str, str]) -> str:
    if job in JOB_NAMES:
        return job
    if (root := environ.get("PROJECT_ROOT")) and re.fullmatch(
        r"[a-z][a-z0-9_]{0,127}", job
    ):
        project = project_jobs(Path(root))
        if not (JOB_NAMES & project) - {"restore_test"} and job in project:
            return job
    return "unknown"


def reported_jobs(root: Path) -> frozenset[str]:
    """Every job name mbr can report for the project at root, as it reports it."""
    environ = {"PROJECT_ROOT": str(root)}
    return frozenset(
        reviewed_job(job, environ) for job in JOB_NAMES | project_jobs(root)
    )
