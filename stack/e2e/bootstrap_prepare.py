"""Startup-manifest proof needs a publish, without unrelated preview rendering."""

from pathlib import Path


def prepare(root: Path) -> None:
    config = root / "stack.yml"
    config.write_text(config.read_text() + "\nreports:\n  previews: false\n")
