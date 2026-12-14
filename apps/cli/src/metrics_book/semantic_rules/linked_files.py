"""A refusal for an AML file that is a symlink.

The project image copies `semantic/` as it is and reads each AML file without
following links (metrics_book.semantic_source), so a linked file passed every
other rule here and then failed the image build.
"""

from collections.abc import Iterator
from pathlib import Path

from metrics_book.output import codes
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_source import served_files

RULE = (
    "Every AML file under semantic/ is a regular file: the project image follows "
    "no link, so it serves nothing from outside the folder"
)


def linked_files(root: Path) -> Iterator[Problem]:
    """One refusal for each symlinked AML file anfra would serve."""
    for path, name in served_files(root):
        if not path.is_symlink():
            continue
        target = str(path.readlink())
        broken = "" if path.exists() else ", which is not there"
        yield Problem(
            path,
            1,
            f"semantic/{name} is a symlink to {target}{broken}; the project image "
            "does not build with it",
            codes.SEMANTIC_FILE_LINKED,
            "file",
            target,
            RULE,
            f"Replace the link with a regular file: delete semantic/{name} and write "
            "its AML there, or move the linked file to that path",
        )
