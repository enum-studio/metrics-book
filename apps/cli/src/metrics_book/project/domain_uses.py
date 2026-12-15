"""Where a project writes a domain: AML tags on datasets and metrics, a dbt `group`
on a model, seed or snapshot, and `meta: {domain: ...}` on a source
(docs/specs/2026-11-29-access-by-domain.md, decision 2).

This reads files and never runs dbt, so `mb check` can refuse an undeclared
domain before dbt parse refuses an undefined group. A model's own domain is what
the files say; the manifest, which `project.model_domains` reads, adds what
travels downstream.

A term names a domain too, for the folder the catalog lists it in: `domain:` in
its file, or the tag on its dimension. `term_uses` reads those apart from the
rest, because they never decide access.

A `meta: {domain: ...}` anywhere but a source or its tables is a `misplaced`
use: a model takes its domain from `group` alone. A domain that is not a string
is kept as its JSON, which no declared name matches, so it is refused.
"""

import re
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.domains import tag_domains
from metrics_book.project.model_domains import domain_value
from metrics_book.semantic_roots import TERM_SUFFIX, TERMS_FOLDER
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.rules import is_term
from metrics_book.templates.generated import GENERATED

SEMANTIC = "semantic"
DBT_FOLDER = "transform"
SKIPPED = {"dbt_packages", "target", "node_modules", ".git"}
TREES = ("models", "seeds", "snapshots", "sources")
CONFIG_GROUP = re.compile(r"""config\s*\([^)]*?\bgroup\s*=\s*['"]([^'"]+)['"]""", re.S)
MISPLACED = "misplaced"


@dataclass(frozen=True)
class Use:
    kind: str  # dataset, metric, dbt, source, misplaced or term
    name: str
    domain: str
    file: str
    field: str


def aml_blocks(root: Path) -> tuple[AmlBlock, ...]:
    """The project's AML blocks; raises AmlReadError for a file that cannot be read."""
    folder = root / SEMANTIC
    return read_repo(folder) if folder.is_dir() else ()


def aml_uses(root: Path, blocks: tuple[AmlBlock, ...]) -> list[Use]:
    found: list[Use] = []
    for block in blocks:
        relative = block.path.relative_to(root).as_posix()
        if block.kind == "dataset":
            found.extend(
                Use("dataset", block.name, domain, relative, "tags")
                for domain in tag_domains(block.tags)
            )
        for each in block.fields:
            if each.kind == "metric":
                found.extend(
                    Use("metric", f"{each.owner}.{each.name}", domain, relative, "tags")
                    for domain in tag_domains(each.tags)
                )
    return found


def term_uses(root: Path, blocks: tuple[AmlBlock, ...]) -> list[Use]:
    """The domain each term file and each term-tagged dimension names. A file that
    does not read and a symlinked folder are passed over, one at a time: the
    semantic check refuses them, and every other term still counts."""
    found = [
        Use(
            "term",
            f"{each.owner}.{each.name}",
            domain,
            block.path.relative_to(root).as_posix(),
            "tags",
        )
        for block in blocks
        for each in block.fields
        if is_term(each)
        for domain in tag_domains(each.tags)
    ]
    folder = root / TERMS_FOLDER
    for path in sorted(folder.rglob(f"*{TERM_SUFFIX}")):
        if GENERATED & set(path.relative_to(folder).parts):
            continue
        try:
            text = path.read_text(errors="replace")
        except OSError:
            continue
        head = text.split("\n---\n", 1)[0]
        relative = path.relative_to(root).as_posix()
        entry = _load(relative, head.removeprefix("---\n"))
        domain = entry.get("domain") if isinstance(entry, dict) else None
        if isinstance(domain, str):
            found.append(Use("term", path.stem, domain, relative, "domain"))
    return found


def dataset_domains(blocks: tuple[AmlBlock, ...]) -> dict[str, list[str]]:
    """Each dataset's `domain:` tag values, as written."""
    return {
        block.name: tag_domains(block.tags)
        for block in blocks
        if block.kind == "dataset"
    }


def dataset_marts(
    blocks: tuple[AmlBlock, ...],
) -> dict[str, list[tuple[str, str | None]]]:
    """The AML models each dataset exposes, each as (name, `table_name`). The
    `table_name` is None for a query model, which names no table, and for a model
    name no block declares: neither resolves, so the exposure check fails closed."""
    tables = {block.name: block.table_name for block in blocks if block.kind == "model"}
    return {
        block.name: [(model, tables.get(model)) for model in block.models]
        for block in blocks
        if block.kind == "dataset"
    }


def metric_datasets(blocks: tuple[AmlBlock, ...]) -> dict[str, list[str]]:
    """The datasets that serve each metric, by `<owner>.<name>`: the dataset that
    declares it, or each dataset whose models include the declaring model."""
    datasets = [block for block in blocks if block.kind == "dataset"]
    return {
        f"{each.owner}.{each.name}": [
            dataset.name
            for dataset in datasets
            if dataset.name == each.owner or each.owner in dataset.models
        ]
        for block in blocks
        for each in block.fields
        if each.kind == "metric"
    }


def _walk_project(
    node: object, trail: tuple[str, ...], tree: str
) -> Iterator[tuple[str, str, str]]:
    """(kind, where, domain) for each `+group` or `+meta: {domain}` under one of
    dbt_project.yml's trees. A `meta` domain counts only under `sources:`."""
    if not isinstance(node, dict):
        return
    where = ".".join(trail) or "."
    for key, value in node.items():
        if key in ("+group", "group") and tree != "sources":
            if (domain := domain_value(value)) is not None:
                yield "dbt", where, domain
        elif key in ("+meta", "meta") and isinstance(value, dict):
            if (domain := domain_value(value.get("domain"))) is not None:
                yield ("source" if tree == "sources" else MISPLACED), where, domain
        elif isinstance(key, str):
            yield from _walk_project(value, (*trail, key), tree)


def _entry_domains(node: dict[str, Any]) -> Iterator[str]:
    raw = node.get("config")
    config: dict[str, Any] = raw if isinstance(raw, dict) else {}
    for meta in (node.get("meta"), config.get("meta")):
        if isinstance(meta, dict) and (found := domain_value(meta.get("domain"))):
            yield found


def _walk_properties(document: object) -> Iterator[tuple[str, str, str]]:
    """(kind, name, domain) for each entry of a properties file that names one: a
    model, seed or snapshot's `group`, a source's or its table's `meta: {domain}`,
    and a `meta: {domain}` anywhere else as misplaced."""
    if not isinstance(document, dict):
        return
    for section, entries in document.items():
        for entry in entries if isinstance(entries, list) else []:
            if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
                continue
            name = entry["name"]
            if section == "sources":
                yield from (("source", name, each) for each in _entry_domains(entry))
                for table in entry.get("tables") or []:
                    if isinstance(table, dict) and isinstance(table.get("name"), str):
                        yield from (
                            ("source", f"{name}.{table['name']}", each)
                            for each in _entry_domains(table)
                        )
                continue
            raw = entry.get("config")
            config: dict[str, Any] = raw if isinstance(raw, dict) else {}
            for group in (entry.get("group"), config.get("group")):
                if (domain := domain_value(group)) is not None:
                    yield "dbt", name, domain
            yield from ((MISPLACED, name, each) for each in _entry_domains(entry))
            for column in entry.get("columns") or []:
                if isinstance(column, dict) and isinstance(column.get("name"), str):
                    yield from (
                        (MISPLACED, f"{name}.{column['name']}", each)
                        for each in _entry_domains(column)
                    )


def _load(relative: str, text: str) -> object:
    """A dbt YAML file through the strict loader, with its alias limits, or None
    when it does not read: dbt parse refuses that file itself."""
    try:
        return parse_yaml(relative, text)
    except ProjectError:
        return None


def dbt_uses(root: Path) -> list[Use]:
    """Each domain the dbt project's files name, without running dbt."""
    folder = root / DBT_FOLDER
    if not folder.is_dir():
        return []
    found: list[Use] = []
    for path in sorted(folder.rglob("*")):
        relative = path.relative_to(root)
        if SKIPPED & set(relative.parts) or not path.is_file():
            continue
        if path.suffix not in {".yml", ".sql"}:
            continue
        text = path.read_text(errors="replace")
        where = relative.as_posix()
        if path.suffix == ".sql":
            found.extend(
                Use("dbt", path.stem, domain, where, "config(group)")
                for domain in CONFIG_GROUP.findall(text)
            )
        elif path.name == "dbt_project.yml":
            document = _load(where, text)
            for tree in TREES:
                section = document.get(tree) if isinstance(document, dict) else None
                found.extend(
                    Use(kind, name, domain, where, f"{tree}.{name}")
                    for kind, name, domain in _walk_project(section, (), tree)
                )
        elif path.name not in ("packages.yml", "dependencies.yml", "_groups.yml"):
            found.extend(
                Use(kind, name, domain, where, name)
                for kind, name, domain in _walk_properties(_load(where, text))
            )
    return found


def domain_uses(root: Path, blocks: tuple[AmlBlock, ...]) -> list[Use]:
    return [*aml_uses(root, blocks), *dbt_uses(root)]
