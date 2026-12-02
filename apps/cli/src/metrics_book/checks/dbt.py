"""The dbt rules: what `docs/standards/sql.md` asks for that no dbt package checks.

`mb check` runs the rules over the project as `dbt parse` reads it, which needs no
warehouse rows. `--all` adds the two that build one: the column rules over what a
build made, and dbt-project-evaluator. They run from mb's own environment, in a
project too (metrics_book.dbt_rules).
"""

from pathlib import Path

from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dbt_rules.projects import dbt_project_of

DBT_SUFFIXES = frozenset({".sql", ".yml", ".yaml"})
RULES = "{python} -m metrics_book.dbt_rules"


def is_dbt_input(path: Path) -> bool:
    """A file of a dbt project, which a model's rules can change with, unless the
    project is a test's fixture."""
    return (
        path.suffix in DBT_SUFFIXES
        and dbt_project_of(path) is not None
        and not is_test_fixture(path)
    )


# A check that runs dbt parse waits for domains_groups, so dbt error on an
# undefined group never comes first (docs/decisions/access.md).
PARSES = frozenset({"domains_groups"})

# Order checks sharing dbt_packages; the directory lock guards other processes.
register(
    Check(
        "dbt_rules",
        "sql",
        words(f"{RULES} {{files}}"),
        is_dbt_input,
        resources=frozenset({"dbt-packages"}),
        after=PARSES,
    )
)
register(
    Check(
        "staging_contracts",
        "sql",
        words("{python} -m metrics_book.dbt_rules.contracts {files}"),
        is_dbt_input,
        resources=frozenset({"dbt-packages"}),
        after=PARSES,
    )
)
register(
    Check(
        "dbt_catalog",
        "sql",
        words(f"{RULES} --catalog {{files}}"),
        is_dbt_input,
        needs_all=True,
        resources=frozenset({"dbt-packages"}),
        after=PARSES,
    )
)
register(
    Check(
        "dbt_project_evaluator",
        "sql",
        words(f"{RULES} --evaluator {{files}}"),
        is_dbt_input,
        needs_all=True,
        resources=frozenset({"dbt-packages"}),
        after=PARSES,
    )
)

register(
    Check(
        "dbt_dialect",
        "sql",
        words(f"{RULES}.dialect --dialect {{sql_dialect}} {{files}}"),
        is_dbt_input,
        resources=frozenset({"dbt-packages"}),
        after=PARSES,
    )
)
