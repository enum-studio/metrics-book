from os.path import lexists
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.conventions import GENERATED
from metrics_book.conventions.nested import nested_source
from metrics_book.output.refusal import RefusalError


def applies_to(path: Path) -> bool:
    root = project_root(path.absolute())
    if root is None:
        return False
    if lexists(root / GENERATED) or any(
        entry.name.casefold() == "conventions.yml" for entry in root.iterdir()
    ):
        return True
    try:
        return nested_source(root) is not None
    except RefusalError:
        # Outside Git nothing is tracked, so there is no nested source to refuse.
        # Choosing checks must not fail there; the check itself still refuses.
        return False


register(
    Check(
        "conventions",
        "conventions",
        words("{python} -m metrics_book.conventions -- {files}"),
        applies_to,
        required=True,
    )
)
