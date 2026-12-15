"""Two warnings about dbt models the change touched: a model folder without a
README.md (metrics_book.model_folder_readmes), and a description that says only
what one row is (metrics_book.model_descriptions)."""

from pathlib import Path

from metrics_book.checks.files import is_test_fixture
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dbt_rules.projects import dbt_project_of
from metrics_book.project.model_folders import README

SUFFIXES = frozenset({".sql", ".py", ".yml", ".yaml"})


def is_model_folder_input(path: Path) -> bool:
    """A model, its properties or a README.md in a dbt project, unless the
    project is a test's fixture."""
    return (
        (path.suffix in SUFFIXES or path.name == README)
        and dbt_project_of(path) is not None
        and not is_test_fixture(path)
    )


def is_model_properties(path: Path) -> bool:
    """A properties file in a dbt project's models."""
    return path.suffix in {".yml", ".yaml"} and is_model_folder_input(path)


register(
    Check(
        "model_folder_readmes",
        "sql",
        words("{python} -m metrics_book.model_folder_readmes {files}"),
        is_model_folder_input,
    )
)

register(
    Check(
        "model_descriptions",
        "sql",
        words("{python} -m metrics_book.model_descriptions {files}"),
        is_model_properties,
    )
)
