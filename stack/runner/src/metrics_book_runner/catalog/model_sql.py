"""Select bounded model SQL for the dedicated catalog publication."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass

from metrics_book_runner.catalog.dbt import Artifact
from metrics_book_runner.catalog.graph import dbt_model_id

MAX_CODE_BYTES = 65_536


@dataclass(frozen=True)
class ModelSql:
    raw_code: str | None
    compiled_code: str | None
    datasets: tuple[str, ...]
    public_demo: bool
    compiled_reviewed: bool


def _eligible_code(value: object, redact: Callable[[str], str]) -> str | None:
    if not isinstance(value, str) or not value.strip() or "\x00" in value:
        return None
    try:
        if len(value.encode("utf-8")) > MAX_CODE_BYTES:
            return None
    except UnicodeEncodeError:
        return None
    return value if redact(value) == value else None


def model_sql_publication(
    manifest: Artifact,
    scopes: Mapping[str, tuple[str, ...]],
    physical_scopes: Mapping[str, tuple[str, ...]],
    redact: Callable[[str], str],
    *,
    enabled: bool,
    public_demo: bool,
    private_compiled: bool,
) -> dict[str, ModelSql]:
    if not enabled and not public_demo:
        return {}
    project = manifest["metadata"]["project_name"]
    publication = {}
    for node in manifest["nodes"].values():
        if (
            node["resource_type"] != "model"
            or node["package_name"] != project
            or not node["original_file_path"].endswith(".sql")
        ):
            continue
        model = dbt_model_id(node["name"])
        selected_scopes = scopes if public_demo else physical_scopes
        if model not in selected_scopes:
            continue
        raw = _eligible_code(node.get("raw_code"), redact)
        compiled = _eligible_code(node.get("compiled_code"), redact)
        reviewed = (
            private_compiled
            and node["meta"].get("publish_compiled_sql") is True
            and raw is not None
            and compiled is not None
            and model in physical_scopes
        )
        if not public_demo and not reviewed:
            compiled = None
        if raw is not None or compiled is not None:
            publication[model] = ModelSql(
                raw, compiled, selected_scopes[model], public_demo, reviewed
            )
    return publication
