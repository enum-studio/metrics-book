"""A template's metric tree and golden queries, on its dev build: `--all` only,
since the build takes half a minute (metrics_book.template_semantics)."""

from pathlib import Path

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.templates.library import MANIFEST


def is_in_template(path: Path) -> bool:
    root = semantic_root_of(path)
    return root is not None and (root.parent / MANIFEST).is_file()


register(
    Check(
        "template_semantics",
        "semantic",
        words("{python} -m metrics_book.template_semantics {files}"),
        is_in_template,
        needs_all=True,
    )
)
