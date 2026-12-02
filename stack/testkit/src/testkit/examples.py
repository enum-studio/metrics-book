"""The core's example project, as Git sees it."""

import shutil
from pathlib import Path

from metrics_book.checks.changes import all_files
from testkit.cache import CHECKOUT

EXAMPLE = Path("examples/ecommerce")


def example(destination: Path) -> Path:
    """A copy of examples/ecommerce at destination, without a repository.

    Only the files Git tracks or would track are copied, so build output and
    local state in the checkout's example never reach a test. destination must
    be missing or empty. Copying is cheap, so nothing is cached.
    """
    if destination.exists() and any(destination.iterdir()):
        raise FileExistsError(f"{destination} is not empty")
    for name in all_files(CHECKOUT, within=(EXAMPLE,)):
        # A file deleted from the checkout but still in Git's index is listed.
        if not (CHECKOUT / name).is_file():
            continue
        target = destination / name.relative_to(EXAMPLE)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(CHECKOUT / name, target)
    return destination
