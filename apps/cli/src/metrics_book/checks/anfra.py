"""The anfra check: its compiler over the semantic layer, and every report's queries.

It runs when an AML file or a file of a semantic root's reports changes, since a
renamed metric breaks a report that no one touched (metrics_book.anfra_check).
"""

from pathlib import Path

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.semantic_roots import APPS_FOLDER, GOLDEN_FOLDER, semantic_root_of

AML_SUFFIX = ".aml"


def is_anfra_input(path: Path) -> bool:
    """AML anywhere, or a file in the reports of a semantic root."""
    if path.suffix == AML_SUFFIX:
        return True
    root = semantic_root_of(path)
    return root is not None and (
        path.is_relative_to(root / APPS_FOLDER)
        or path.is_relative_to(root / GOLDEN_FOLDER)
    )


register(
    Check(
        "anfra_validate",
        "semantic",
        words("{python} -m metrics_book.anfra_check --dialect {sql_dialect} {files}"),
        is_anfra_input,
        needs_docker=True,
    )
)


register(
    Check(
        "anfra_config",
        "semantic",
        words("{python} -m metrics_book.anfra_check --config-only {files}"),
        lambda path: (
            path.name == "config.yml"
            and path.parent.name == ".anfra"
            and semantic_root_of(path) is not None
        ),
        required=True,
    )
)
