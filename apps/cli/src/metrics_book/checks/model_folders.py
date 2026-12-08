"""The model folder READMEs: a warning for each dbt model folder the change
touched that has no README.md (metrics_book.model_folder_readmes)."""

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


register(
    Check(
        "model_folder_readmes",
        "sql",
        words("{python} -m metrics_book.model_folder_readmes {files}"),
        is_model_folder_input,
    )
)
