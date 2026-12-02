"""Authoritative public documents, embedded at package build time."""

from importlib.resources import files
from importlib.resources.abc import Traversable
from pathlib import Path

OPENAPI = "remote/openapi.json"
CHANGELOG = "assets/changelog.md"
PUBLIC_DOCUMENTS = {
    OPENAPI: "apps/api/openapi.json",
    CHANGELOG: "apps/docs/src/content/docs/changelog.md",
}


def checkout_document(package: Path, name: str) -> Path | None:
    """A source checkout reads the original even if an old packaged copy remains."""
    if package.parts[-4:] == ("apps", "cli", "src", "metrics_book"):
        return package.parents[3] / PUBLIC_DOCUMENTS[name]
    return None


def public_document(name: str) -> Traversable:
    original = checkout_document(Path(__file__).resolve().parents[1], name)
    if original is not None:
        return original
    packaged = files("metrics_book").joinpath(name)
    if packaged.is_file():
        return packaged
    raise FileNotFoundError(f"Missing packaged public document: {name}")
