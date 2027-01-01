"""Serving from another warehouse is gone, not kept beside DuckDB
(build-in-cloud spec, D10 and D15).

DuckDB serves every project. Nothing outside the record of that decision and the
migration that rewrites old projects may still name what served from a cloud
warehouse, the Postgres warehouse or the deployment target that needed it.
"""

import subprocess
from pathlib import Path

import pytest

REPOSITORY = Path(__file__).resolve().parents[4]

# Spelled in pieces so this file is not itself a match.
CLOUD_SERVING = (
    "warehouse" + "_gateway",
    "warehouse" + "_relay",
    "reader" + "_service_account",
    "extra" + "_outbound_hosts",
    "_MB" + "_SERVED_RUN",
    "MARTS__" + "STAGED__",
    "WAREHOUSE_BIGQUERY" + "_READER_CREDENTIALS_JSON",
    "WAREHOUSE_SNOWFLAKE" + "_READER_PRIVATE_KEY",
)
# The module and its extra, the roles and database, their secrets and
# provisioning, the traits, and the target with its baked data source.
POSTGRES_WAREHOUSE = (
    "warehouses/" + "postgres.py",
    "warehouses." + "postgres",
    "dbt-" + "postgres",
    "warehouse" + "_reader",
    "warehouse" + "_publisher",
    "warehouse" + "_publication",
    "warehouse" + "_diagnostics",
    "warehouse" + "_benchmark",
    "benchmark" + "_owner",
    "publication" + "_control",
    "04" + "_publication",
    "sync" + "_postgres",
    "WAREHOUSE" + "_DATABASE_URL",
    "WAREHOUSE_EXPORT" + "_READER_DATABASE_URL",
    "sync" + "_reader_role",
    "rail" + "way",
    "builds" + "_in_stack",
    "image" + "_data_source",
    "write-" + "data-source",
)

# Where the old names may still stand, and why.
ALLOWED = (
    # Decisions, specs, the record of cut tests, the changelog, the site's news
    # and the upgrade guide say what went and why.
    "docs/decisions/",
    "docs/specs/",
    "docs/build/test-cuts.md",
    "apps/docs/src/content/docs/changelog.md",
    "apps/docs/src/content/docs/guides/upgrading.md",
    "apps/site/src/content/news/",
    # The format 5 migration removes the old names, and its tests hold the old
    # text it is given.
    "apps/cli/src/metrics_book/upgrade/format_5.py",
    "apps/cli/src/metrics_book/upgrade/stack_file.py",
    "apps/cli/tests/upgrade/",
    # A Postgres volume made before format 5, and the proof that its logins stay out.
    "stack/runner/tests/jobs/fixtures/phase_8_volume/",
    "stack/runner/tests/jobs/backup_security_test.py",
)
# Text that only happens to hold the name.
SAMPLES = {
    "dbt-" + "postgres": (
        # A guide to dbt itself, where a reader installs dbt for their own warehouse.
        "apps/site/src/content/blog/dbt-core-fusion-sqlmesh.mdx",
    ),
    "warehouse" + "_reader": (
        # Errors anfra once gave, which redaction must still cover.
        "apps/api/src/semantic/engine-errors_security_test.ts",
        "apps/api/src/services/query-caller-sql_security_test.ts",
        # An invented secret name.
        "apps/cli/src/metrics_book/secrets/screen_hint_cases.json",
    ),
}


@pytest.mark.parametrize("term", [*CLOUD_SERVING, *POSTGRES_WAREHOUSE])
def test_nothing_names_serving_from_another_warehouse(term: str) -> None:
    found = subprocess.run(
        [
            "git",
            "grep",
            "-n",
            "-i",
            "-F",
            "-e",
            term,
            "--",
            ".",
            *(f":(exclude){path}" for path in (*ALLOWED, *SAMPLES.get(term, ()))),
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        check=False,
    )
    assert found.returncode in (0, 1), found.stderr
    assert found.stdout == "", (
        "Serving from another warehouse was removed (build-in-cloud spec, D10 and "
        "D15): DuckDB serves every project:\n" + found.stdout
    )
