"""The README.md of each folder that holds one of the project's dbt models.

The folders are those of the manifest's root-project models, as the catalog
places them (catalog/dbt.py read_dbt), SQL models only as the API places
only those (apps/api MODEL_PATH): each model's folder and every folder
above it, from the dbt project's root. A README that cannot be used is left
out and counted as a catalog warning, as `mb check` warns about it
(metrics_book.project.model_folders).
"""

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from metrics_book.project.model_folders import (
    FolderReadme,
    folders_of,
    read_folder_readmes,
)
from metrics_book_runner.artifacts import model_path

WARNING = "model_folders"


def read_model_folders(
    transform: Path, manifest: Mapping[str, Any], warnings: dict[str, int]
) -> dict[str, FolderReadme]:
    project = manifest["metadata"]["project_name"]
    files = [
        path
        for node in manifest["nodes"].values()
        if node["resource_type"] == "model" and node["package_name"] == project
        for path in [model_path(node["original_file_path"]).removeprefix("transform/")]
        if path.endswith(".sql")
    ]
    found, unusable = read_folder_readmes(transform, folders_of(files))
    if unusable:
        warnings[WARNING] = warnings.get(WARNING, 0) + len(unusable)
    return found
