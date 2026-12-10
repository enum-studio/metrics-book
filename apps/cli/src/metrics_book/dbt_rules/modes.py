"""What each mode of the rules runs a dbt project through."""

import json
from pathlib import Path

from metrics_book import lake
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.evaluator import EVALUATOR_PACKAGE, evaluator_failures
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dbt_rules.rules import (
    Document,
    Failure,
    catalog_failures,
    file_layout_failures,
    layout_failures,
    manifest_failures,
)
from metrics_book.marts import MartUnreadableError, lake_layouts


def parse_failures(
    project: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """The manifest rules, from `dbt parse`: no warehouse rows."""
    with dev_harness(project) as harness:
        harness.dbt("parse")
        return manifest_failures(
            _read(harness.target / "manifest.json"),
            project,
            conventions=conventions,
            default_style=default_style,
            house_style=house_style,
            excepted_models=excepted_models,
            exceptions=exceptions,
        )


def catalog_failures_after_build(
    project: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """The column rules over what a build of the project made."""
    leave_out = ("--exclude", f"package:{EVALUATOR_PACKAGE}")
    with dev_harness(project) as harness:
        harness.load_sample_rows()
        harness.dbt("parse")
        parsed = _read(harness.target / "manifest.json")
        harness.create_empty_sources(parsed)
        if has_seeds(parsed):
            harness.dbt("seed", *leave_out)
        harness.dbt("run", *leave_out)
        harness.dbt("docs", "generate", "--no-compile", *leave_out)
        manifest = _read(harness.target / "manifest.json")
        found = catalog_failures(
            manifest,
            _read(harness.target / "catalog.json"),
            project,
            conventions=conventions,
            default_style=default_style,
            house_style=house_style,
            excepted_models=excepted_models,
            exceptions=exceptions,
        )
        # The marts the run wrote, read before the harness throws them away,
        # after the maintenance the runner does before it publishes them.
        try:
            lake.maintain(harness.lake)
            layouts = lake_layouts(harness.lake)
        except MartUnreadableError as unreadable:
            found.append(
                Failure(
                    str(project),
                    unreadable.name,
                    f"was built as a file DuckDB cannot read ({unreadable.kind}); "
                    "run dbt again and check the model's materialization",
                )
            )
            layouts = []
        found.extend(
            layout_failures(
                manifest,
                {layout.name: layout for layout in layouts},
                project,
                conventions=conventions,
                default_style=default_style,
                exceptions=exceptions,
            )
        )
        found.extend(
            file_layout_failures(
                manifest,
                {layout.name: layout for layout in layouts},
                project,
                conventions=conventions,
                default_style=default_style,
                exceptions=exceptions,
            )
        )
        return sorted(found, key=lambda failure: (failure.file, failure.subject))


def has_seeds(manifest: Document) -> bool:
    """Whether the project, the evaluator package left out, declares a seed."""
    return any(
        node.get("resource_type") == "seed"
        and node.get("package_name") != EVALUATOR_PACKAGE
        for node in manifest.get("nodes", {}).values()
    )


def evaluator_findings(
    project: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    with dev_harness(project) as harness:
        found = evaluator_failures(
            harness,
            project,
            conventions=conventions,
            default_style=default_style,
            house_style=house_style,
            excepted_models=excepted_models,
        )
        return found


def _read(path: Path) -> Document:
    document: Document = json.loads(path.read_text())
    return document
