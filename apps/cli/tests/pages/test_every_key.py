"""Every key a page file may write is one the api can load.

`mb check` accepts what page.schema.json and the page rules allow, `mb build`
passes it on, and the api reads it by a schema of its own. A key that schema
lacks stops the api from starting. So the pages under every_key/ use each
documented key once, on the example project: this file holds them to the rules
and to the whole schema, and what they compile to is the file the api's own test
loads (apps/api/src/access/page-catalog.test.ts).

After a change to those pages or to what mb build writes:
`uv run --frozen python apps/cli/tests/pages/test_every_key.py`
"""

import json
import shutil
from collections.abc import Iterator
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import yaml
from jsonschema import Draft202012Validator

from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.pages import block_catalog
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages

CORE = Path(__file__).parents[4]
PAGES = Path(__file__).parent / "every_key"
COMPILED = CORE / "apps/api/test/every-page-key.json"
SCHEMA = json.loads(
    (CORE / "apps/cli/src/metrics_book/schemas/page.schema.json").read_text()
)
# Where a schema offers one of several forms.
FORMS = ("oneOf", "anyOf", "allOf")


def every_key_project(root: Path) -> Path:
    """The example project with the pages that use every key."""
    shutil.copytree(
        CORE / "examples/ecommerce",
        root,
        ignore=shutil.ignore_patterns(".metrics_book", "target", "node_modules"),
    )
    shutil.copytree(PAGES, root, dirs_exist_ok=True)
    return root


def compiled(root: Path) -> str:
    """What mb build writes of those pages, for the api's test to load."""
    pages = json.loads(page_catalog_json(root))["pages"]
    mine = [page for page in pages if page["path"].startswith("every_key/")]
    return json.dumps(mine, indent=2, ensure_ascii=False) + "\n"


def resolved(schema: dict[str, Any], at: str) -> tuple[dict[str, Any], str]:
    while "$ref" in schema:
        at = schema["$ref"]
        found: Any = SCHEMA
        for part in at.removeprefix("#/").split("/"):
            found = found[int(part)] if isinstance(found, list) else found[part]
        schema = found
    return schema, at


def documented(schema: dict[str, Any], at: str = "#") -> Iterator[tuple[str, str]]:
    """Each key the schema names, with the form it belongs to."""
    schema, at = resolved(schema, at)
    for key, value in schema.get("properties", {}).items():
        yield at, key
        # The pointer a `$ref` names, so one schema is one form however reached.
        yield from documented(value, f"{at}/properties/{key}")
    if isinstance(schema.get("items"), dict):
        yield from documented(schema["items"], f"{at}/items")
    for form in FORMS:
        for index, each in enumerate(schema.get(form, ())):
            yield from documented(each, f"{at}/{form}/{index}")


def written(
    schema: dict[str, Any], value: Any, at: str = "#"
) -> Iterator[tuple[str, str]]:
    """Each key of the schema this document writes, in the form it takes."""
    schema, at = resolved(schema, at)
    if isinstance(value, dict):
        for key, each in schema.get("properties", {}).items():
            if key in value:
                yield at, key
                yield from written(each, value[key], f"{at}/properties/{key}")
    if isinstance(value, list) and isinstance(schema.get("items"), dict):
        for each in value:
            yield from written(schema["items"], each, f"{at}/items")
    for form in FORMS:
        for index, each in enumerate(schema.get(form, ())):
            if Draft202012Validator({**each, "$defs": block_catalog()}).is_valid(value):
                yield from written(each, value, f"{at}/{form}/{index}")


def test_the_pages_use_every_documented_key_and_pass_the_page_rules(
    tmp_path: Path,
) -> None:
    root = every_key_project(tmp_path / "project")
    used = {
        key
        for path in (root / "pages").rglob("*.yml")
        for key in written(SCHEMA, yaml.safe_load(path.read_text()))
    }
    # A new key goes on a page under every_key/, or the api is never asked.
    assert sorted(set(documented(SCHEMA)) - used) == []
    assert list(check_pages(root / "semantic", read_repo(root / "semantic"))) == []


def test_the_api_is_tested_on_what_these_pages_compile_to_now(tmp_path: Path) -> None:
    current = compiled(every_key_project(tmp_path / "project"))
    assert current == COMPILED.read_text(), f"Run {__doc__.split('`')[-2]}"


if __name__ == "__main__":
    with TemporaryDirectory() as folder:
        COMPILED.write_text(compiled(every_key_project(Path(folder) / "project")))
