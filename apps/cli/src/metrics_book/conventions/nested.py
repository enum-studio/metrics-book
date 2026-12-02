import os
from pathlib import Path

from metrics_book.checks.changes import ChangesError, all_files
from metrics_book.checks.registry import per_selection
from metrics_book.output import codes
from metrics_book.output.refusal import refuse


def find_nested(root: Path) -> Path | None:
    """A conventions.yml below the project root, in any letter case, that Git
    tracks or would add."""
    try:
        paths = all_files(root)
    except ChangesError as error:
        raise refuse(
            codes.REPOSITORY_NOT_FOUND,
            str(error),
            field="repository",
            suggestion="Run inside a Git project.",
        ) from error
    return next(
        (
            root / path
            for path in paths
            # all_files also lists staged deletions, relative to the repository
            # top; only a file present under this root can be refused.
            if path.parent != Path(".")
            and path.name.casefold() == "conventions.yml"
            and os.path.lexists(root / path)
        ),
        None,
    )


# Choosing checks asks once per path; the refusal itself calls find_nested.
nested_source = per_selection(find_nested)
