"""Select bounded model and test SQL for the dedicated catalog publication."""

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass

from metrics_book_runner.catalog.dbt import LEADING_COMMENT, Artifact, DbtTest
from metrics_book_runner.catalog.graph import Graph, dbt_model_id, raw_table_id
from metrics_book_runner.catalog.model_authority import (
    physical_compilation,
    scope_fits_column,
)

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


@dataclass(frozen=True)
class TestSql:
    """A dbt test's SQL as catalog_dbt_test_sql holds it."""

    raw_code: str | None
    compiled_code: str | None
    datasets: tuple[str, ...]
    public_demo: bool
    compiled_reviewed: bool


def test_sql_publication(
    manifest: Artifact,
    tests: Iterable[DbtTest],
    graph: Graph,
    scopes: Mapping[str, tuple[str, ...]],
    physical_scopes: Mapping[str, tuple[str, ...]],
    dialect: str,
    redact: Callable[[str], str],
    *,
    enabled: bool,
    public_demo: bool,
    private_compiled: bool,
) -> dict[str, TestSql]:
    """Each test's SQL that may be published, by test id, under the union of
    the scopes of its tested model and of every node it depends on: a
    project model's scope (scopes in the public demo, physical_scopes
    otherwise) or the datasets of a visible source not marked PII. A test
    with any other dependency, or a dependency without a scope, has none. Outside the
    public demo the test must also pass physical_compilation, which in
    practice leaves generic tests out, and its compiled SQL is published
    only with private_compiled and the test's publish_compiled_sql meta."""
    if not enabled and not public_demo:
        return {}
    project = manifest["metadata"]["project_name"]
    models = {
        key: dbt_model_id(node["name"])
        for key, node in manifest["nodes"].items()
        if node["resource_type"] == "model" and node["package_name"] == project
    }
    sources: dict[str, tuple[str, ...]] = {}
    for key, source in manifest["sources"].items():
        node = graph.nodes.get(raw_table_id(source["schema"], source["identifier"]))
        if (
            node is not None
            and node.attrs.get("hidden") is not True
            and node.attrs.get("pii") is not True
            and node.datasets
        ):
            sources[key] = tuple(node.datasets)

    def scope_of(
        test: DbtTest,
        dependencies: Iterable[object],
        selected: Mapping[str, tuple[str, ...]],
    ) -> tuple[str, ...] | None:
        parts = [selected.get(test.model_id)]
        for dependency in dependencies:
            if not isinstance(dependency, str):
                return None
            parts.append(
                selected.get(models[dependency])
                if dependency in models
                else sources.get(dependency)
            )
        if any(part is None for part in parts):
            return None
        scope = tuple(sorted({dataset for part in parts for dataset in part or ()}))
        return scope if scope_fits_column(scope) else None

    publication = {}
    for test in tests:
        node = manifest["nodes"][test.id]
        dependencies = node["depends_on"]["nodes"]
        scope = scope_of(test, dependencies, scopes if public_demo else physical_scopes)
        if scope is None:
            continue
        proved = scope_of(
            test, dependencies, physical_scopes
        ) is not None and physical_compilation(
            manifest, _without_description(node), dialect
        )
        if not public_demo and not proved:
            continue
        raw = _eligible_code(node.get("raw_code"), redact)
        compiled = _eligible_code(node.get("compiled_code"), redact)
        reviewed = (
            private_compiled
            and _compiled_sql_reviewed(node)
            and raw is not None
            and compiled is not None
            and proved
        )
        if not public_demo and not reviewed:
            compiled = None
        if raw is not None or compiled is not None:
            publication[test.id] = TestSql(raw, compiled, scope, public_demo, reviewed)
    return publication


def _without_description(node: Artifact) -> Artifact:
    """The node as physical_compilation proves it: a singular test's leading
    Jinja comment, its description, renders to nothing, so the proof reads
    the SQL after it. Any other Jinja still fails the proof."""
    raw = node.get("raw_code")
    if node.get("test_metadata") is not None or not isinstance(raw, str):
        return node
    comment = LEADING_COMMENT.match(raw)
    return node if comment is None else {**node, "raw_code": raw[comment.end() :]}


def _compiled_sql_reviewed(node: Artifact) -> bool:
    """Whether the test's meta sets publish_compiled_sql: true. dbt keeps a
    test's meta under config, and a model's at the top as well."""
    return any(
        isinstance(meta, Mapping) and meta.get("publish_compiled_sql") is True
        for meta in (node.get("meta"), node["config"].get("meta"))
    )
