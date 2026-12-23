"""The reports an api may offer, with their declared audiences and data use."""

import json
import re
from collections.abc import Callable
from pathlib import Path

import yaml

from metrics_book.anfra_check.reports import declarations
from metrics_book.project.labels import names
from metrics_book.semantic_roots import APPS_FOLDER, META_FILE, REPORT_SUFFIX
from metrics_book.semantic_rules.aml import (
    AmlReadError,
    files_under,
    metric_references,
    read_repo,
)
from metrics_book.semantic_rules.apps import (
    ReportHead,
    nearest_meta,
    valid_report_image,
)
from metrics_book.semantic_rules.terms import read_document, yaml_problem


def report_catalog(
    project_root: Path, *, read_text: Callable[[Path], str] = Path.read_text
) -> list[dict[str, object]]:
    """Read report labels, audiences and literal query declarations."""
    apps = project_root / "semantic" / APPS_FOLDER
    files = files_under(apps, missing_ok=True)
    html_files = [path for path in files if path.suffix == REPORT_SUFFIX]
    metas = [path for path in files if path.name == META_FILE]
    metadata_by_path = {}
    folders = {}
    for meta in metas:
        try:
            document = read_document(meta, read_text(meta)).value
        except (OSError, yaml.YAMLError) as error:
            if isinstance(error, yaml.YAMLError):
                line, message = yaml_problem(error)
                raise AmlReadError(f"{meta}:{line}: {message}") from error
            raise AmlReadError(f"{meta}: {error}") from error
        metadata_by_path[meta] = document
        for key, value in document.get("folders", {}).items():
            folders[(meta.parent / key).relative_to(apps).as_posix()] = value
    semantic = project_root / "semantic"
    metric_names = (
        {
            block.name: {field.name for field in block.fields if field.kind == "metric"}
            for block in read_repo(semantic, read_text=read_text)
            if block.kind == "dataset"
        }
        if semantic.is_dir()
        else {}
    )

    def action(name: str) -> dict[str, object]:
        """A declared action as the host asks a person about it.

        An action that calls a connection or an app is always asked about: it
        sends the script's values outside the project.
        """
        if re.fullmatch(r"[a-z][a-z0-9_]*", name) is None:
            raise AmlReadError(f"{name!r} is not an action's name")
        definition = project_root / "actions" / f"{name}.yml"
        try:
            document = read_document(definition, read_text(definition)).value
        except (OSError, yaml.YAMLError) as error:
            raise AmlReadError(f"{definition}: {error}") from error
        return {
            "name": name,
            "label": document["label"],
            "confirm": document.get("confirm", False)
            or bool(
                {"app", "connection", "connections"} & document.get("target", {}).keys()
            ),
        }

    reports = []
    for path in html_files:
        meta_path = nearest_meta(path, apps, metas)
        if meta_path is None:
            raise AmlReadError(f"{path}: has no nearest {META_FILE}")
        metadata = metadata_by_path[meta_path]
        key = path.relative_to(meta_path.parent).as_posix()
        if key not in metadata["apps"]:
            raise AmlReadError(
                f"{path}: is not listed in {meta_path}; add {key} to its apps mapping"
            )
        entry = metadata["apps"][key]
        html = read_text(path)
        found, problems = declarations(html)
        if problems:
            problem = problems[0]
            raise AmlReadError(f"{path}:{problem.line}: {problem.message}")
        datasets = sorted({declaration.dataset for declaration in found})
        metrics = sorted(
            {
                f"{declaration.dataset}.{name}"
                for declaration in found
                for name in metric_references(
                    declaration.text, metric_names.get(declaration.dataset, set())
                )
            }
        )
        head = ReportHead(html).values
        if (image := head.get("og:image")) is not None and not valid_report_image(
            image
        ):
            raise AmlReadError(f"{path}: og:image must be an absolute HTTPS URL")
        folder_path = path.parent.relative_to(apps).as_posix()
        folder = folders.get(folder_path, {})
        # A folder's labels apply to every report under it, then the report's.
        parts = folder_path.split("/") if folder_path != "." else []
        labels = [
            label
            for depth in range(1, len(parts) + 1)
            for label in names(folders.get("/".join(parts[:depth]), {}).get("labels"))
        ] + names(entry.get("labels"))
        reports.append(
            {
                "path": path.relative_to(apps).as_posix(),
                "label": entry.get("name", path.stem),
                "description": head.get("description", ""),
                "icon": entry.get("icon"),
                "tags": entry.get("tags", []),
                "labels": list(dict.fromkeys(labels)),
                "endorsed": entry.get("endorsed", False),
                "order": entry.get("order"),
                "og_image": head.get("og:image"),
                "audience": entry["audience"],
                "owner": entry["owner"],
                "template": entry.get("template"),
                "datasets": datasets,
                "metrics": metrics,
                # What its script may do through the host; absent when nothing.
                **(
                    {"actions": [action(name) for name in entry["actions"]]}
                    if "actions" in entry
                    else {}
                ),
                **{
                    key: entry[key]
                    for key in ("records", "link", "links")
                    if key in entry
                },
                "folder": {
                    "path": folder_path,
                    "label": folder.get("name", path.parent.name),
                    "order": folder.get("order", 0),
                },
            }
        )
    return sorted(reports, key=lambda report: str(report["path"]))


def report_catalog_json(project_root: Path) -> str:
    """The report catalog text, ASCII-safe for a Docker build argument."""
    return json.dumps(
        {"reports": report_catalog(project_root)},
        ensure_ascii=True,
        separators=(",", ":"),
    )
