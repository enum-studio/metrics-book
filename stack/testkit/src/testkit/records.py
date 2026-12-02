"""Example-only declarations and models for the record publication proofs."""

import shutil
from pathlib import Path

from testkit import cache

CUSTOMER_NOTES = cache.CHECKOUT / "stack/testkit/fixtures/customer_notes"


def install_customer_notes(root: Path) -> None:
    shutil.copytree(CUSTOMER_NOTES, root, dirs_exist_ok=True)


def remove_customer_notes(root: Path, *, models_only: bool = False) -> None:
    """Remove unchanged fixture files, keeping publication when models_only."""
    root = root.resolve(strict=True)
    fixture = CUSTOMER_NOTES / "transform/models" if models_only else CUSTOMER_NOTES
    targets: list[Path] = []
    for source in fixture.rglob("*"):
        if source.is_file():
            target = root / source.relative_to(CUSTOMER_NOTES)
            if target.resolve(strict=True) != target or not target.is_file():
                raise ValueError(f"Expected a regular fixture file: {target}")
            if target.read_bytes() != source.read_bytes():
                raise ValueError(f"Customer note fixture was modified: {target}")
            targets.append(target)
    for target in targets:
        target.unlink()
