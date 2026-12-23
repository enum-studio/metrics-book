"""Serving from a cloud warehouse is gone, not kept beside DuckDB
(build-in-cloud spec, D10).

DuckDB serves every project. Nothing outside the record of that decision and the
migration that rewrites old projects may still name the gateway, the relay, the
reader credentials or the staged run that served from another warehouse.
"""

import subprocess
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[4]

# Spelled in pieces so this file is not itself a match.
OLD_PATH = (
    "warehouse" + "_gateway",
    "warehouse" + "_relay",
    "reader" + "_service_account",
    "extra" + "_outbound_hosts",
    "_MB" + "_SERVED_RUN",
    "MARTS__" + "STAGED__",
    "WAREHOUSE_BIGQUERY" + "_READER_CREDENTIALS_JSON",
    "WAREHOUSE_SNOWFLAKE" + "_READER_PRIVATE_KEY",
)

# Where the old names may still stand, and why.
ALLOWED = (
    # Decisions, dated specs and the changelog record what was removed and why.
    "docs/decisions/",
    "docs/specs/",
    "CHANGELOG.md",
    # The format 5 migration removes the old names, and its tests hold the old
    # text it is given.
    "apps/cli/src/metrics_book/upgrade/format_5.py",
    "apps/cli/src/metrics_book/upgrade/stack_file.py",
    "apps/cli/tests/upgrade/",
)

# The guides still describe cloud serving until they are rewritten for this
# release. Empty this tuple then: nothing in it is a permanent exception.
DOCS_NOT_YET_REWRITTEN = ("docs/", "apps/docs/")


def test_nothing_names_serving_from_a_cloud_warehouse() -> None:
    found = subprocess.run(
        [
            "git",
            "grep",
            "-n",
            "-i",
            "-F",
            *(word for term in OLD_PATH for word in ("-e", term)),
            "--",
            ".",
            *(f":(exclude){path}" for path in (*ALLOWED, *DOCS_NOT_YET_REWRITTEN)),
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        check=False,
    )
    assert found.returncode in (0, 1), found.stderr
    assert found.stdout == "", (
        "Serving from a cloud warehouse was removed (build-in-cloud spec, D10): "
        "DuckDB serves every project:\n" + found.stdout
    )
