"""The external-marts path is gone, not kept beside the lake (DuckLake spec, D13).

On `duckdb` a mart is a DuckLake table. Nothing outside the record of that
decision and the migration that rewrites old projects may still name the old
path's pieces.
"""

import subprocess
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[4]

# Spelled in pieces so this file is not itself a match.
OLD_PATH = (
    "external" + "_root",
    "MB_RUN" + "_MARTS_DIR",
    "carry" + "_marts",
    "'external'" + " if target.type",
)

# Where the old path may still be named, and why.
ALLOWED = (
    # Decisions and the spec record what was removed and why.
    "docs/decisions/",
    "docs/specs/2026-12-09-ducklake-marts.md",
    # The format 4 migration rewrites the old expression, and its tests hold
    # the old text it is given.
    "apps/cli/src/metrics_book/upgrade/format_4.py",
    "apps/cli/tests/upgrade/",
    # The probe that measured the old path against the lake before the change.
    "stack/probe/",
)


def test_nothing_names_the_external_marts_path() -> None:
    found = subprocess.run(
        [
            "git",
            "grep",
            "-n",
            "-F",
            *(word for term in OLD_PATH for word in ("-e", term)),
            "--",
            ".",
            *(f":(exclude){path}" for path in ALLOWED),
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        check=False,
    )
    assert found.returncode in (0, 1), found.stderr
    assert found.stdout == "", (
        "The external-marts path was removed (DuckLake spec, D13); a mart is a "
        "lake table. Read it through metrics_book.lake instead:\n" + found.stdout
    )
