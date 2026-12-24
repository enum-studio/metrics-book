"""Authoritative public documents, embedded at package build time."""

from importlib.resources import files
from importlib.resources.abc import Traversable
from pathlib import Path

OPENAPI = "remote/openapi.json"
CHANGELOG = "assets/changelog.md"
APP_STARTER = "assets/app_starter"
# Each file by name, so a wheel built where the example ran takes no .env,
# dist/ or node_modules/ with it. mb apps new copies these.
APP_STARTER_FILES = (
    ".gitignore",
    "README.md",
    "package.json",
    "project/CODEOWNERS",
    "project/actions/app_starter_receive_order.yml",
    "project/actions/app_starter_send_order.yml",
    "project/apps/app_starter.yml",
    "src/app.test.ts",
    "src/app.ts",
    "src/catalog.ts",
    "src/config.ts",
    "src/demo.ts",
    "src/dev.ts",
    "src/guests.ts",
    "src/index.html",
    "src/money.ts",
    "src/node.ts",
    "src/orders.ts",
    "src/page-checked.ts",
    "src/page-dom.ts",
    "src/page-draft.ts",
    "src/page-list.ts",
    "src/page-order.ts",
    "src/page.ts",
    "src/pretend-supplier.test.ts",
    "src/pretend-supplier.ts",
    "src/send.ts",
    "src/server.ts",
    "src/store.ts",
    "src/style.css",
    "src/supplier.test.ts",
    "src/supplier.ts",
    "tsconfig.json",
)
PUBLIC_DOCUMENTS = {
    OPENAPI: "apps/api/openapi.json",
    CHANGELOG: "apps/docs/src/content/docs/changelog.md",
    **{
        f"{APP_STARTER}/{name}": f"examples/app-starter/{name}"
        for name in APP_STARTER_FILES
    },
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
