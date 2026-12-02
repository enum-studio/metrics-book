"""Every resource of a project that carries labels, and every label in a wrong place.

One reader for `mb check`, `mb labels` and the runner's catalog, so a label is
found in the same place by each. A resource is addressed by its kind and name,
`kind:name`, as the catalog ids are (docs/decisions/labels.md):

- `dbt_model`, `seed`, `snapshot`: `config: {meta: {labels: [...]}}` or
  `meta: {labels: [...]}` in transform/ YAML.
- `dbt_source` (`<source>` or `<source>.<table>`): the same keys on a source.
- `dataset`, `model`, `dimension`, `measure`, `metric`: `@tag('label:<name>')`.
- `report`, `report_folder`: `labels:` on an app or folder in `_meta.yaml`.
- `page`, `alert`, `action`, `record_type`, `term`: a top-level `labels:` key.
- `sync`: `labels:` on the sync's entry in syncs.yml.
- `pipeline`: `"labels"` in pipelines/<name>/catalog.json.
"""

import json
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from metrics_book.definition_digest import definition_excluded
from metrics_book.project import (
    APPS,
    META_FILE,
    TERMS,
    ProjectError,
    _frontmatter,
    parse_yaml,
)
from metrics_book.project.labels import PREFIX
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import read_repo

DBT_FOLDER = "transform"
DBT_SKIPPED = {"target", "dbt_packages", "logs", "node_modules"}
DBT_NOT_PROPERTIES = {"dbt_project.yml", "packages.yml", "package-lock.yml"}
DBT_KINDS = {"models": "dbt_model", "seeds": "seed", "snapshots": "snapshot"}
TOP_LEVEL = {
    "pages": "page",
    "alerts": "alert",
    "actions": "action",
    "records": "record_type",
}
KINDS = (
    "dbt_model",
    "dbt_source",
    "seed",
    "snapshot",
    "dataset",
    "model",
    "dimension",
    "measure",
    "metric",
    "report",
    "report_folder",
    "page",
    "pipeline",
    "sync",
    "alert",
    "action",
    "record_type",
    "term",
)


@dataclass(frozen=True)
class LabelUse:
    """One resource's labels as written: `labels` may hold anything a file holds,
    so the check can name a malformed value."""

    kind: str
    name: str
    file: str
    field: str
    labels: tuple[object, ...]
    line: int = 0

    @property
    def resource(self) -> str:
        return f"{self.kind}:{self.name}"


@dataclass(frozen=True)
class Misplaced:
    file: str
    field: str
    line: int
    suggestion: str


@dataclass
class Uses:
    uses: list[LabelUse] = field(default_factory=list)
    misplaced: list[Misplaced] = field(default_factory=list)
    # Files that cannot be read here; the check that owns them refuses them.
    unreadable: list[str] = field(default_factory=list)


def label_uses(root: Path) -> Uses:
    """Every labelled resource under root, and every label key in a wrong place.

    Resources without labels are listed too, with no labels, so `mb labels apply`
    can find any resource it may label."""
    found = Uses()
    _dbt(root, found)
    _dbt_project(root, found)
    _aml(root, found)
    _reports(root, found)
    _top_level(root, found)
    _terms(root, found)
    _syncs(root, found)
    _pipelines(root, found)
    return found


def _labels(value: object) -> tuple[object, ...]:
    if value is None:
        return ()
    return tuple(value) if isinstance(value, list) else (value,)


def _files(root: Path, folder: str, suffixes: tuple[str, ...]) -> Iterator[Path]:
    base = root / folder
    if not base.is_dir() or base.is_symlink():
        return
    for path in sorted(base.rglob("*")):
        relative = path.relative_to(root)
        if (
            path.suffix in suffixes
            and path.is_file()
            and not path.is_symlink()
            and not DBT_SKIPPED & set(relative.parts)
            and not any(part.startswith(".") for part in relative.parts)
            and not definition_excluded(relative.as_posix())
        ):
            yield path


def _read(root: Path, path: Path, found: Uses, *, dbt: bool = False) -> Any:
    """The file as the core reads it; dbt's YAML as dbt reads it, merge keys
    included."""
    relative = path.relative_to(root).as_posix()
    try:
        text = path.read_text(newline="")
        return yaml.safe_load(text) if dbt else parse_yaml(relative, text)
    except (ProjectError, yaml.YAMLError, OSError, UnicodeError, RecursionError):
        found.unreadable.append(relative)
        return None


def _meta_labels(node: dict[str, Any]) -> tuple[object, ...] | None:
    """A dbt node's labels from config.meta or meta; None when it has neither."""
    config = node.get("config")
    meta = config.get("meta") if isinstance(config, dict) else None
    labels: list[object] = []
    seen = False
    for where in (meta, node.get("meta")):
        if isinstance(where, dict) and "labels" in where:
            seen = True
            labels.extend(
                label for label in _labels(where["labels"]) if label not in labels
            )
    return tuple(labels) if seen else None


def _dbt_misplaced(
    node: dict[str, Any], relative: str, where: str, found: Uses, *, column: bool
) -> None:
    if "labels" in node:
        found.misplaced.append(
            Misplaced(
                relative,
                f"{where}.labels",
                0,
                "Move labels under config: {meta: {labels: [...]}} on the model, "
                "source, seed or snapshot.",
            )
        )
    if column and _meta_labels(node) is not None:
        found.misplaced.append(
            Misplaced(
                relative,
                f"{where}.meta.labels",
                0,
                "Labels go on the whole model or source, not a column: move them "
                "to its config: {meta: {labels: [...]}}.",
            )
        )


def _dbt(root: Path, found: Uses) -> None:
    for path in _files(root, DBT_FOLDER, (".yml", ".yaml")):
        if path.name in DBT_NOT_PROPERTIES:
            continue
        document = _read(root, path, found, dbt=True)
        if not isinstance(document, dict):
            continue
        relative = path.relative_to(root).as_posix()
        for key, kind in DBT_KINDS.items():
            entries = document.get(key)
            if not isinstance(entries, list):
                continue
            for index, entry in enumerate(entries):
                if not isinstance(entry, dict) or not isinstance(
                    entry.get("name"), str
                ):
                    continue
                where = f"{key}[{index}]"
                _dbt_misplaced(entry, relative, where, found, column=False)
                found.uses.append(
                    LabelUse(
                        kind,
                        entry["name"],
                        relative,
                        f"{where}.config.meta.labels",
                        _meta_labels(entry) or (),
                    )
                )
                for c, column in enumerate(entry.get("columns") or []):
                    if isinstance(column, dict):
                        _dbt_misplaced(
                            column,
                            relative,
                            f"{where}.columns[{c}]",
                            found,
                            column=True,
                        )
        sources = document.get("sources")
        for index, source in enumerate(sources if isinstance(sources, list) else []):
            if not isinstance(source, dict) or not isinstance(source.get("name"), str):
                continue
            where = f"sources[{index}]"
            _dbt_misplaced(source, relative, where, found, column=False)
            found.uses.append(
                LabelUse(
                    "dbt_source",
                    source["name"],
                    relative,
                    f"{where}.config.meta.labels",
                    _meta_labels(source) or (),
                )
            )
            for t, table in enumerate(source.get("tables") or []):
                if not isinstance(table, dict) or not isinstance(
                    table.get("name"), str
                ):
                    continue
                inner = f"{where}.tables[{t}]"
                _dbt_misplaced(table, relative, inner, found, column=False)
                found.uses.append(
                    LabelUse(
                        "dbt_source",
                        f"{source['name']}.{table['name']}",
                        relative,
                        f"{inner}.config.meta.labels",
                        _meta_labels(table) or (),
                    )
                )
                for c, column in enumerate(table.get("columns") or []):
                    if isinstance(column, dict):
                        _dbt_misplaced(
                            column,
                            relative,
                            f"{inner}.columns[{c}]",
                            found,
                            column=True,
                        )


def _dbt_project(root: Path, found: Uses) -> None:
    """Labels in dbt_project.yml's `+meta` reach the catalog as a node's meta,
    where no resource declares them, so they are refused. A SQL config() is not
    a slot either (docs/decisions/labels.md); it is not read here."""
    path = root / DBT_FOLDER / "dbt_project.yml"
    if not path.is_file() or path.is_symlink():
        return
    document = _read(root, path, found, dbt=True)
    relative = path.relative_to(root).as_posix()

    def walk(node: object, where: str) -> None:
        if not isinstance(node, dict):
            return
        for key, value in node.items():
            here = f"{where}.{key}" if where else str(key)
            if key in ("+meta", "meta") and isinstance(value, dict):
                if "labels" in value:
                    found.misplaced.append(
                        Misplaced(
                            relative,
                            f"{here}.labels",
                            0,
                            "dbt_project.yml cannot carry labels: put them on each "
                            "model, source, seed or snapshot, with "
                            "mb labels apply <label> <resource>.",
                        )
                    )
            else:
                walk(value, here)

    if isinstance(document, dict):
        for section in ("models", "seeds", "snapshots", "sources"):
            walk(document.get(section), section)


def aml_labels(tags: tuple[str, ...]) -> tuple[str, ...]:
    """Every label: tag's name as written, malformed ones included."""
    return tuple(tag.removeprefix(PREFIX) for tag in tags if tag.startswith(PREFIX))


def _aml(root: Path, found: Uses) -> None:
    semantic = root / SEMANTIC_FOLDER
    if not semantic.is_dir():
        return
    try:
        blocks = read_repo(semantic)
    # read_repo raises whatever its parser does on a malformed AML file, and
    # semantic_rules owns that refusal; here the folder only counts as unreadable.
    except Exception:
        found.unreadable.append(SEMANTIC_FOLDER)
        return
    for block in blocks:
        relative = block.path.relative_to(root).as_posix()
        found.uses.append(
            LabelUse(
                block.kind,
                block.name,
                relative,
                f"{block.kind} {block.name}",
                aml_labels(block.tags),
                block.start_line,
            )
        )
        for item in block.fields:
            found.uses.append(
                LabelUse(
                    item.kind,
                    f"{block.name}.{item.name}",
                    relative,
                    f"{item.kind} {block.name}.{item.name}",
                    aml_labels(item.tags),
                    item.start_line,
                )
            )


def _reports(root: Path, found: Uses) -> None:
    for path in (
        sorted((root / APPS).rglob(META_FILE)) if (root / APPS).is_dir() else ()
    ):
        document = _read(root, path, found)
        if not isinstance(document, dict):
            continue
        relative = path.relative_to(root).as_posix()
        folder = path.parent.relative_to(root / APPS).as_posix()
        prefix = "" if folder == "." else f"{folder}/"
        for key, kind in (("folders", "report_folder"), ("apps", "report")):
            entries = document.get(key)
            if not isinstance(entries, dict):
                continue
            for name, entry in entries.items():
                if not isinstance(entry, dict):
                    continue
                found.uses.append(
                    LabelUse(
                        kind,
                        f"{prefix}{name}".removesuffix("/"),
                        relative,
                        f"{key}.{name}.labels",
                        _labels(entry.get("labels")),
                    )
                )


def _top_level(root: Path, found: Uses) -> None:
    for folder, kind in TOP_LEVEL.items():
        for path in _files(root, folder, (".yml",)):
            document = _read(root, path, found)
            if not isinstance(document, dict):
                continue
            relative = path.relative_to(root).as_posix()
            name = path.relative_to(root / folder).with_suffix("").as_posix()
            found.uses.append(
                LabelUse(
                    kind, name, relative, "labels", _labels(document.get("labels"))
                )
            )


def _terms(root: Path, found: Uses) -> None:
    for path in _files(root, TERMS, (".md",)):
        relative = path.relative_to(root).as_posix()
        try:
            document = _frontmatter(relative, path.read_text())
        except (ProjectError, OSError, UnicodeDecodeError):
            found.unreadable.append(relative)
            continue
        if isinstance(document, dict):
            found.uses.append(
                LabelUse(
                    "term",
                    path.stem,
                    relative,
                    "labels",
                    _labels(document.get("labels")),
                )
            )


def _syncs(root: Path, found: Uses) -> None:
    path = root / "syncs.yml"
    if not path.is_file() or path.is_symlink():
        return
    document = _read(root, path, found)
    entries = document.get("syncs") if isinstance(document, dict) else None
    for index, entry in enumerate(entries if isinstance(entries, list) else []):
        if isinstance(entry, dict) and isinstance(entry.get("name"), str):
            found.uses.append(
                LabelUse(
                    "sync",
                    entry["name"],
                    "syncs.yml",
                    f"syncs[{index}].labels",
                    _labels(entry.get("labels")),
                )
            )


def _pipelines(root: Path, found: Uses) -> None:
    folder = root / "pipelines"
    if not folder.is_dir() or folder.is_symlink():
        return
    for package in sorted(folder.iterdir()):
        if not (package / "__init__.py").is_file() or package.is_symlink():
            continue
        relative = f"pipelines/{package.name}/catalog.json"
        labels: tuple[object, ...] = ()
        path = root / relative
        if path.is_file() and not path.is_symlink():
            try:
                document = json.loads(path.read_text())
            except (OSError, ValueError, UnicodeDecodeError):
                found.unreadable.append(relative)
                continue
            if isinstance(document, dict):
                labels = _labels(document.get("labels"))
        found.uses.append(
            LabelUse("pipeline", package.name, relative, "labels", labels)
        )
