"""Checked template object names, filtered by the files left after removal."""

import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import TypedDict

import yaml

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import parse_yaml
from metrics_book.project.warehouse_drops import (
    DropEntry,
    DropsError,
    load_drops,
    model_files,
    write_drops,
)
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.lock import (
    LOCK_FILE,
    read_drop_records,
    read_lock,
    sha256,
    write_lock,
)
from metrics_book.templates.paths import project_path

OBJECTS = "warehouse_objects.json"
ECOMMERCE_MODELS = "transform/models/templates/ecommerce/"


class ObjectNames(TypedDict):
    schemas: list[str]
    relations: list[dict[str, str]]


def checked_objects(template: Template) -> dict[str, ObjectNames]:
    result: dict[str, ObjectNames] = {}
    model_config: dict[str, dict[str, object]] = {}
    for properties in sorted(
        source
        for relative, source in template.files().items()
        if relative.startswith("transform/") and source.suffix in (".yml", ".yaml")
    ):
        document = yaml.safe_load(properties.read_text())
        for model in document.get("models", []):
            model_config[model["name"]] = model.get("config", {})
    for relative, source in template.files().items():
        parts = relative.split("/")
        if (
            len(parts) == 2
            and relative.startswith("records/")
            and source.suffix == ".yml"
        ):
            # A published record type's table outlives the type: removing it
            # names raw_records.<type> for a reviewed drop.
            if (yaml.safe_load(source.read_text()) or {}).get("publish") is True:
                result[relative] = {
                    "schemas": [],
                    "relations": [{"schema": "raw_records", "name": source.stem}],
                }
        elif (
            relative.startswith("pipelines/")
            and relative.endswith("/__init__.py")
            and len(parts) == 3
        ):
            result[relative] = {
                "schemas": [f"raw_{parts[1]}", f"raw_{parts[1]}_staging"],
                "relations": [],
            }
        elif relative.startswith("transform/models/") and source.suffix == ".sql":
            layer = next(
                (part for part in parts if part in ("staging", "intermediate")), None
            )
            if layer:
                text = source.read_text()
                if re.search(r"\b(alias|schema)\s*=", text):
                    raise TemplateError(
                        f"{relative}: naming config needs "
                        "an explicit checked object name"
                    )
                result[relative] = {
                    "schemas": [],
                    "relations": [
                        {
                            "schema": layer,
                            "name": str(
                                model_config.get(source.stem, {}).get(
                                    "alias", source.stem
                                )
                            ),
                        }
                    ],
                }
    return result


def _locked_object_path(template_id: str, path: str, removed: set[str]) -> str | None:
    if path in removed:
        return path
    if template_id == "ecommerce" and path.startswith(ECOMMERCE_MODELS):
        group, _, name = path.removeprefix(ECOMMERCE_MODELS).partition("/")
        if group in {"base_packages", "high_level_packages"}:
            # A project can remove a still-flat install after upgrading mb.
            # Only its lock can authorize using the former path.
            former = ECOMMERCE_MODELS + name
            if former in removed:
                return former
    return None


def removal_entry(
    root: Path,
    template: Template,
    removed: set[str],
    remaining_locked: set[str],
    *,
    sample_only: bool = False,
) -> DropEntry | None:
    path = template.root / OBJECTS
    objects = (
        json.loads(path.read_text())
        if path.is_file()
        else {
            relative: value
            for relative, value in checked_objects(template).items()
            if relative.startswith("pipelines/")
        }
    )
    models = any(value["relations"] for value in objects.values())
    resolved = (
        {
            path: relation
            for relation, paths in model_files(root).items()
            for path in paths
        }
        if models
        else {}
    )
    if models:
        config_path = project_path(root, "transform/dbt_project.yml")
        config = parse_yaml(config_path.name, config_path.read_text())
        macro_paths = config.get("macro-paths", ["macros"])
        if not isinstance(macro_paths, list) or not all(
            isinstance(path, str) for path in macro_paths
        ):
            raise DropsError(
                "macro-paths",
                "invalid paths",
                "Use a list of project macro paths.",
                file="transform/dbt_project.yml",
            )
        for folder in macro_paths:
            directory = project_path(root, "transform/" + folder)
            for candidate in directory.rglob("*.sql"):
                path = project_path(root, candidate.relative_to(root).as_posix())
                if re.search(r"\bmacro\s+generate_alias_name\b", path.read_text()):
                    raise DropsError(
                        "relations",
                        "generate_alias_name",
                        "Remove the alias override or use --keep-data and "
                        "review exact names by hand.",
                        file=path.relative_to(root).as_posix(),
                    )
        macro = project_path(root, "transform/macros/generate_schema_name.sql")
        if (
            not macro.is_file()
            or macro.read_bytes()
            != (ASSETS / "project/generate_schema_name.sql").read_bytes()
        ):
            raise refuse(
                codes.TEMPLATE_REFUSED,
                "Template relation names are not exact with this schema macro.",
                field=macro.relative_to(root).as_posix(),
                value=sha256(macro.read_bytes()) if macro.is_file() else "missing",
                suggestion=f"mb templates remove {template.id}"
                + (" --sample-only" if sample_only else "")
                + " --keep-data",
            )
    schemas: set[str] = set()
    relations: set[tuple[str, str]] = set()
    # Models about to be removed no longer protect their names.
    remaining = set(model_files(root, excluded=removed))
    for indexed_path, value in objects.items():
        relative = _locked_object_path(template.id, indexed_path, removed)
        if (
            relative is None
            or relative in remaining_locked
            or indexed_path in remaining_locked
        ):
            continue
        for schema in value["schemas"]:
            initializer = root / relative
            if (
                not initializer.is_file()
                or initializer.relative_to(root).as_posix() in removed
            ):
                schemas.add(schema)
        for relation in value["relations"]:
            target = resolved.get(relative, (relation["schema"], relation["name"]))
            if target not in remaining:
                relations.add(target)
    if not schemas and not relations:
        return None
    return DropEntry(
        f"{template.id}-{'sample-' if sample_only else ''}"
        f"{datetime.now(UTC):%Y%m%dT%H%M%SZ}-"
        f"{removal_suffix(root, template.id, sample_only=sample_only)}",
        f"mb templates remove {template.id}"
        + (" --sample-only" if sample_only else ""),
        tuple(sorted(schemas)),
        tuple(sorted(relations)),
    )


def pending_removal(
    entries: tuple[DropEntry, ...],
    template_id: str,
    suffix: str,
    *,
    sample_only: bool,
    recorded: set[str],
) -> DropEntry | None:
    prefix = f"{template_id}-{'sample-' if sample_only else ''}"
    pattern = re.escape(prefix) + r"[0-9]{8}T[0-9]{6}Z-" + re.escape(suffix)
    reason = f"mb templates remove {template_id}" + (
        " --sample-only" if sample_only else ""
    )
    return next(
        (
            entry
            for entry in entries
            if re.fullmatch(pattern, entry.id)
            and entry.reason == reason
            and entry.id not in recorded
        ),
        None,
    )


def removal_suffix(root: Path, template_id: str, *, sample_only: bool) -> str:
    return sha256(
        (root / LOCK_FILE).read_bytes()
        + template_id.encode()
        + str(sample_only).encode()
    )[:8]


def entry_digest(entry: DropEntry) -> str:
    return sha256(json.dumps([entry.reason, entry.schemas, entry.relations]).encode())


def cancel_drops(
    root: Path, template_id: str, *, keep_sample: bool = False
) -> tuple[bool, tuple[str, ...]]:
    """Whether the list changed, and the entries a person must decide on.

    Only an entry whose exact id the lock records as written by a removal, with the
    content recorded there, is cancelled, and only when its objects come back:
    keep_sample means they stay out. An edited entry stays, as does one that names
    this template's removal but that the lock never recorded.
    """
    records = read_drop_records(root)
    recorded = records.pop(template_id, {})
    entries = load_drops(root)
    reasons = (
        f"mb templates remove {template_id}",
        f"mb templates remove {template_id} --sample-only",
    )
    cancelled = {
        entry.id for entry in entries if recorded.get(entry.id) == entry_digest(entry)
    }
    kept = tuple(
        entry.id
        for entry in entries
        if entry.id not in cancelled
        and (entry.id in recorded or entry.reason in reasons)
    )
    if keep_sample:
        return False, kept
    retained = tuple(entry for entry in entries if entry.id not in cancelled)
    edited = {
        entry.id: recorded[entry.id] for entry in retained if entry.id in recorded
    }
    if recorded:
        write_lock(
            root, read_lock(root), records | ({template_id: edited} if edited else {})
        )
    if not cancelled:
        return False, kept
    if retained:
        write_drops(root, retained)
    else:
        project_path(root, "warehouse_drops.yml").unlink()
    return True, kept
