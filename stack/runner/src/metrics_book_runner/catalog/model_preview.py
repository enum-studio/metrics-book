"""Collect only reviewed model fields while the catalog holds the build lock."""

import json
from collections import defaultdict
from collections.abc import Collection, Mapping
from dataclasses import dataclass

from metrics_book.project.package_hooks import (
    locked_revisions,
    unlisted_package_hooks,
)
from metrics_book.templates.library import library_root
from metrics_book_runner.catalog.dbt import Artifact, private_metadata
from metrics_book_runner.catalog.graph import (
    Graph,
    Node,
    dataset_id,
    dbt_column_id,
    dbt_model_id,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.catalog.model_authority import (
    compiled_reads_declared,
    model_dataset_scope,
    scope_fits_column,
)
from metrics_book_runner.catalog.policy_tags import (
    LINEAGE_UNTAGGED,
    UNFIT,
    policy_tag_id,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.cloud_sql import definition_digest
from metrics_book_runner.warehouses.model_preview import (
    BINDING_BYTES,
    COLUMNS,
    DESCRIPTOR_BYTES,
    NAME,
    ModelPreviewRelation,
    PreviewRows,
)
from metrics_book_runner.warehouses.run_schemas import replay_publications


@dataclass(frozen=True)
class ModelPreview:
    relation: ModelPreviewRelation
    datasets: tuple[str, ...]
    rows: PreviewRows

    @property
    def body(self) -> dict[str, object]:
        return {"columns": list(self.relation.columns), "rows": self.rows}


@dataclass(frozen=True)
class DemoProfileBinding:
    relation: ModelPreviewRelation
    datasets: tuple[str, ...]


def reviewed_preview_scope(
    manifest: Artifact,
    graph: Graph,
    dialect: str,
    packages: Mapping[str, str] | None = None,
    *,
    functions: Collection[str],
) -> dict[str, tuple[str, ...]]:
    """A declared dependency is not proof the SQL read only those relations, so
    each model's compiled SQL is. `packages` names each dbt package's locked
    revision, which decides whether its hooks are known ones. `functions` are
    the warehouse's own, which no proved model may name."""
    hooks = unlisted_package_hooks(manifest, packages or {})
    package_hook = hooks[0].reason() if hooks else ""
    unproved = {
        key
        for key, node in manifest["nodes"].items()
        if node["resource_type"] == "model"
        and not compiled_reads_declared(
            manifest, node, dialect, functions=functions, package_hook=package_hook
        )
    }
    # An unproved node also leaves out every preview that depends on it. The
    # whole manifest stays, so a version left unproved still counts as one of
    # the nodes that share its model's id (shared_model_ids).
    return model_dataset_scope(manifest, graph, unproved=unproved)


def every_model(
    manifest: Artifact, catalog: Artifact, graph: Graph
) -> dict[str, tuple[str, ...]]:
    """The fields a preview shows of each model when the project publishes them
    all: the first COLUMNS its YAML declares that the relation has and that no
    policy tag or private flag keeps out."""
    result: dict[str, tuple[str, ...]] = {}
    package = manifest["metadata"]["project_name"]
    for key, item in manifest["nodes"].items():
        if (
            item["resource_type"] != "model"
            or item["package_name"] != package
            or private_metadata(item)
        ):
            continue
        name = item["name"]
        physical = catalog["nodes"].get(key, {}).get("columns", {}).values()
        # BigQuery lists the fields of a STRUCT as columns too, and one of them can be
        # hidden or tagged where the column around it is not.
        available = {
            column["name"]
            for column in physical
            if "STRUCT<" not in str(column.get("type")).upper()
        }
        fields = [
            column
            for column, declared in item["columns"].items()
            if column in available
            and _public_field(
                graph, field := graph.nodes.get(dbt_column_id(name, column))
            )
            and not _private_untagged(declared, field)
        ]
        if fields:
            result[name] = tuple(fields[:COLUMNS])
    return result


def views_behind(manifest: Artifact, key: str, dialect: str) -> dict[str, str]:
    """What BigQuery has to hold for this model's proof to say something of it: the
    digest of the SQL each view was proven by, the model's own and every one it reads,
    and nothing for each table where that ends. A build of part of the project leaves
    older views in place. DuckDB reads the models of one build, so it needs none."""
    found: dict[str, str] = {}
    if dialect != "bigquery":
        return found
    waiting, seen = [key], {key}
    while waiting:
        item = manifest["nodes"].get(waiting.pop())
        if item is None:
            continue
        made = (item.get("config") or {}).get("materialized")
        name = f"{item.get('schema')}.{item.get('alias')}"
        if made == "view":
            found[name] = definition_digest(
                str(item.get("compiled_code") or ""), dialect
            )
        elif made != "ephemeral":
            found[name] = ""
            continue
        parents = set((item.get("depends_on") or {}).get("nodes") or ()) - seen
        seen |= parents
        waiting += parents
    return found


def configured_models(
    project: Mapping[str, tuple[str, ...]], *, synthetic: bool, raw: bool = False
) -> Mapping[str, tuple[str, ...]]:
    if not synthetic:
        return project
    # Core's shipped example list, never project-controlled dbt meta.
    path = (
        library_root()
        / "ecommerce"
        / ("raw_previews.json" if raw else "model_previews.json")
    )
    if not path.is_file():
        return {}
    document = json.loads(path.read_text())
    return {name: tuple(columns) for name, columns in document.items()}


def model_preview_relations(
    manifest: Artifact,
    catalog: Artifact,
    graph: Graph,
    model_scopes: Mapping[str, tuple[str, ...]],
    configured: Mapping[str, tuple[str, ...]],
    publication_run: str,
    *,
    dialect: str,
    stable_build: bool,
    synthetic: bool,
) -> dict[str, ModelPreviewRelation]:
    result: dict[str, ModelPreviewRelation] = {}
    package = manifest["metadata"]["project_name"]
    for key, item in manifest["nodes"].items():
        name = item["name"]
        if (
            name not in configured
            or item["resource_type"] != "model"
            or item["package_name"] != package
            or item["config"]["materialized"] == "ephemeral"
            or not item["relation_name"]
        ):
            continue
        node_id = dbt_model_id(name)
        node = graph.nodes.get(node_id)
        scopes = model_scopes.get(node_id, ())
        schema = item.get("schema")
        alias = item.get("alias")
        columns = configured[name]
        physical = catalog["nodes"].get(key, {})
        available = {column["name"] for column in physical.get("columns", {}).values()}
        if (
            not _unscoped_datasets(graph, scopes)
            or node is None
            or node.attrs.get("hidden") is True
            or node.attrs.get("pii") is True
            or (
                synthetic and "template:ecommerce" not in item["config"].get("tags", [])
            )
            or not isinstance(alias, str)
            or not isinstance(schema, str)
            or any(column not in available for column in columns)
            or any(
                (field := graph.nodes.get(dbt_column_id(name, column))) is None
                or _withheld(graph, field)
                or column not in item["columns"]
                for column in columns
            )
        ):
            continue
        mart = node.layer == "mart"
        if not mart and not stable_build:
            continue
        try:
            relation = ModelPreviewRelation(
                name,
                "marts" if mart else schema,
                alias,
                columns,
                publication_run,
                mart,
                synthetic,
                views={} if mart else views_behind(manifest, key, dialect),
            )
        except WarehouseError:
            continue
        # A model with some thirty views behind it has no preview.
        if len(json.dumps(relation.descriptor)) <= DESCRIPTOR_BYTES:
            result[node_id] = relation
    return result


SCALAR_DLT_TYPES = frozenset(
    ("bigint", "bool", "date", "decimal", "double", "text", "time", "timestamp", "wei")
)


def _unscoped_datasets(graph: Graph, scopes: tuple[str, ...]) -> bool:
    return scope_fits_column(scopes) and all(
        (authority := graph.nodes.get(dataset_id(scope))) is not None
        and authority.attrs.get("row_scoped") is False
        and authority.attrs.get("hidden") is not True
        for scope in scopes
    )


def raw_preview_relations(
    manifest: Artifact,
    graph: Graph,
    configured: Mapping[str, tuple[str, ...]],
    publication_run: str,
    *,
    synthetic: bool,
) -> dict[str, ModelPreviewRelation]:
    """Bind reviewed fields to a real dlt table and all consuming datasets."""
    result: dict[str, ModelPreviewRelation] = {}
    for name, columns in configured.items():
        schema, separator, table = name.partition(".")
        if not separator or schema == "raw_records" or table.startswith("_dlt_"):
            continue
        node_id = raw_table_id(schema, table)
        node = graph.nodes.get(node_id)
        if (
            node is None
            or node.kind != "raw_table"
            or node.attrs.get("hidden") is True
            or node.attrs.get("pii") is True
            or not _unscoped_datasets(graph, node.datasets)
        ):
            continue
        sources = [
            source
            for source in manifest["sources"].values()
            if source["schema"] == schema and source["identifier"] == table
        ]
        if not sources or any(private_metadata(source) for source in sources):
            continue
        if any(
            column.startswith("_dlt_")
            or (field := graph.nodes.get(raw_column_id(schema, table, column))) is None
            or field.attrs.get("dlt_type") not in SCALAR_DLT_TYPES
            or _withheld(graph, field)
            or not any(column in source.get("columns", {}) for source in sources)
            or any(
                _private_untagged(source.get("columns", {}).get(column, {}), field)
                for source in sources
            )
            for column in columns
        ):
            continue
        try:
            result[node_id] = ModelPreviewRelation(
                table,
                schema,
                table,
                columns,
                publication_run,
                False,
                synthetic,
                raw=True,
            )
        except WarehouseError:
            continue
    return result


def stable_raw_packages(
    connection: Connection, publication_run: str, packages: list[str]
) -> set[str]:
    latest = connection.execute(
        "select distinct on (s.name) s.name,s.run_id::text,s.status from run_step s "
        "join run r on r.id=s.run_id "
        "where s.kind='dlt_pipeline' and r.trigger<>'bench' and s.name=any(%s) "
        "order by s.name,s.id desc",
        (packages,),
    ).fetchall()
    return {
        name
        for name, run, status in latest
        if run == publication_run and status == "passed"
    }


def _withheld(graph: Graph, field: Node) -> bool:
    """Whether a column's real values stay out of stored previews and profiles.

    A stored result serves every reader, so a tagged column is kept with its
    real values and the API masks it per reader (decision 5 of the policy tags
    spec). It stays out when hidden, when the lineage check flags it, when a
    tag it carries masks with `deny`,
    is declared nowhere or is unfit for its type, and when `pii: true` has no
    `pii` tag to stand for it because the project declares none. A declassify
    that dropped `pii` with a reason stands for the flag, as the API reads it
    (model-column-masking.ts, legacyPii), so that column is kept in the clear.
    """
    tags = field.attrs.get("policy_tags")
    names = (
        [name for name in tags if isinstance(name, str)]
        if isinstance(tags, list)
        else []
    )
    if (
        field.attrs.get("hidden") is True
        or field.attrs.get(UNFIT)
        or field.attrs.get(LINEAGE_UNTAGGED)
    ):
        return True
    if field.attrs.get("pii") is True and not _pii_decided(field):
        return True
    return any(
        (tag := graph.nodes.get(policy_tag_id(name))) is None
        or tag.attrs.get("mask") == "deny"
        for name in names
    )


def _pii_decided(field: Node) -> bool:
    """Whether the `pii` tag stands for a column's pii flag: it carries the
    tag, or dropped it with a declassify."""
    tags = field.attrs.get("policy_tags")
    declassified = field.attrs.get("declassified")
    return (isinstance(tags, list) and "pii" in tags) or (
        isinstance(declassified, dict) and "pii" in declassified
    )


def _private_untagged(item: Artifact, field: Node | None) -> bool:
    """private_metadata, with a pii flag the field's `pii` tag stands for set aside."""
    if field is None or not _pii_decided(field):
        return private_metadata(item)
    cleaned: dict[str, object] = dict(item)
    for key in ("meta", "config"):
        value = cleaned.get(key)
        if key == "meta" and isinstance(value, dict):
            cleaned[key] = {k: v for k, v in value.items() if k != "pii"}
        elif isinstance(value, dict) and isinstance(value.get("meta"), dict):
            cleaned[key] = {
                **value,
                "meta": {k: v for k, v in value["meta"].items() if k != "pii"},
            }
    return private_metadata(cleaned)


def _public_field(graph: Graph, field: Node | None) -> bool:
    return (
        field is not None
        and NAME.fullmatch(field.name) is not None
        and not _withheld(graph, field)
    )


def demo_profile_relations(
    manifest: Artifact,
    catalog: Artifact,
    graph: Graph,
    model_scopes: Mapping[str, tuple[str, ...]],
    publication_run: str,
    *,
    dialect: str,
    stable_build: bool,
    stable_raw: bool,
    marts: Collection[str],
) -> dict[str, DemoProfileBinding]:
    """Bind only physical relations in the checked ecommerce sample graph."""
    result: dict[str, DemoProfileBinding] = {}
    package = manifest["metadata"]["project_name"]
    for key, item in manifest["nodes"].items():
        name = item["name"]
        node = graph.nodes.get(dbt_model_id(name))
        datasets = model_scopes.get(dbt_model_id(name), ())
        if (
            item["resource_type"] != "model"
            or item["package_name"] != package
            or item["config"]["materialized"] == "ephemeral"
            or "template:ecommerce" not in item["config"].get("tags", [])
            or not item["relation_name"]
            or private_metadata(item)
            or node is None
            or node.attrs.get("hidden") is True
            or node.attrs.get("pii") is True
            or not _unscoped_datasets(graph, datasets)
        ):
            continue
        mart = node.layer == "mart"
        alias, schema = item.get("alias"), item.get("schema")
        if (
            not isinstance(alias, str)
            or not isinstance(schema, str)
            or (mart and alias not in marts)
            or (not mart and not (stable_build and stable_raw))
        ):
            continue
        columns = tuple(
            sorted(
                column["name"]
                for column in catalog["nodes"].get(key, {}).get("columns", {}).values()
                if column["name"] in item["columns"]
                and _public_field(
                    graph, graph.nodes.get(dbt_column_id(name, column["name"]))
                )
                and not _private_untagged(
                    item["columns"][column["name"]],
                    graph.nodes.get(dbt_column_id(name, column["name"])),
                )
            )
        )
        try:
            relation = ModelPreviewRelation(
                name,
                "marts" if mart else schema,
                alias,
                columns,
                publication_run,
                mart,
                True,
                full_profile=True,
                views={} if mart else views_behind(manifest, key, dialect),
            )
        except WarehouseError:
            continue
        if len(json.dumps(relation.descriptor)) <= BINDING_BYTES:
            result[node.id] = DemoProfileBinding(relation, datasets)
    if not stable_raw:
        return result

    raw_schema = "raw_sample_ecommerce"
    raw_prefix = raw_table_id(raw_schema, "")
    fields: dict[str, list[str]] = defaultdict(list)
    for edge in graph.edges:
        field = graph.nodes[edge.child_id]
        if (
            edge.edge_type == "contains"
            and edge.parent_id.startswith(raw_prefix)
            and field.kind == "raw_column"
            and _public_field(graph, field)
            and not field.name.startswith("_dlt_")
        ):
            fields[edge.parent_id].append(field.name)
    for node in graph.nodes.values():
        if (
            node.kind != "raw_table"
            or not node.id.startswith(raw_prefix)
            or node.attrs.get("hidden") is True
            or node.attrs.get("pii") is True
            or not _unscoped_datasets(graph, node.datasets)
        ):
            continue
        sources = [
            source
            for source in manifest["sources"].values()
            if source["schema"] == raw_schema
            and source["identifier"] == node.name
            and source["source_name"] == "sample_ecommerce"
        ]
        if not sources or any(private_metadata(source) for source in sources):
            continue
        declared = {
            column for source in sources for column in source.get("columns", {})
        }
        columns = tuple(
            sorted(
                column
                for column in fields[node.id]
                if column in declared
                and not any(
                    _private_untagged(
                        source.get("columns", {}).get(column, {}),
                        graph.nodes.get(raw_column_id(raw_schema, node.name, column)),
                    )
                    for source in sources
                )
            )
        )
        try:
            relation = ModelPreviewRelation(
                node.name,
                raw_schema,
                node.name,
                columns,
                publication_run,
                False,
                True,
                raw=True,
                full_profile=True,
            )
        except WarehouseError:
            continue
        result[node.id] = DemoProfileBinding(relation, node.datasets)
    return result


def collect_demo_profile_bindings(
    context: JobContext,
    manifest: Artifact,
    catalog: Artifact,
    graph: Graph,
    model_scopes: Mapping[str, tuple[str, ...]],
) -> dict[str, DemoProfileBinding]:
    current = context.warehouse.current_run()
    if current is None:
        return {}
    history = replay_publications(context.connection)
    if not history or history[0].run_id != current:
        return {}
    source = context.connection.execute(
        "select git_sha from run where id=%s and trigger<>'bench'", (current,)
    ).fetchone()
    if source != (context.git_sha,):
        return {}
    return demo_profile_relations(
        manifest,
        catalog,
        graph,
        model_scopes,
        current,
        dialect=context.warehouse.sql_dialect,
        stable_build=stable_model_build(context.connection, current),
        stable_raw=bool(
            stable_raw_packages(context.connection, current, ["sample_ecommerce"])
        ),
        marts=history[0].marts,
    )


# How many of the slowest samples a run's step names.
SLOWEST = 5


def collect_model_previews(
    context: JobContext,
    manifest: Artifact,
    catalog: Artifact,
    graph: Graph,
    model_scopes: Mapping[str, tuple[str, ...]],
    *,
    synthetic: bool,
    detail: dict[str, object],
) -> dict[str, ModelPreview]:
    """The samples to store. detail receives what reading them measured, for the
    run's step: counts, milliseconds and model names, never a row or its SQL."""
    milliseconds: dict[str, int] = {}
    detail["models"] = 0
    configured = configured_models(
        context.project.stack.model_previews, synthetic=synthetic
    )
    if context.project.stack.publish_model_previews and not synthetic:
        # A model the project lists keeps the fields it lists.
        configured = {**every_model(manifest, catalog, graph), **configured}
    configured_raw = configured_models(
        context.project.stack.raw_previews, synthetic=synthetic, raw=True
    )
    if not configured and not configured_raw:
        return {}
    try:
        if configured and not synthetic:
            functions = context.warehouse.defined_functions()
            if functions is None:
                # No model is proven then, so none has a preview.
                detail["functions"] = "unknown"
            model_scopes = (
                {}
                if functions is None
                else reviewed_preview_scope(
                    manifest,
                    graph,
                    context.warehouse.sql_dialect,
                    locked_revisions(context.project.root),
                    functions=functions,
                )
            )
        history = replay_publications(context.connection)
        current = context.warehouse.current_run()
        if not current or not history or history[0].run_id != current:
            return {}
        source = context.connection.execute(
            "select git_sha from run where id=%s and trigger<>'bench'", (current,)
        ).fetchone()
        if source != (context.git_sha,):
            return {}
        stable_build = stable_model_build(context.connection, current)
        if synthetic and stable_build:
            # Synthetic staging views can read the mutable sample source.
            stable_build = bool(
                stable_raw_packages(context.connection, current, ["sample_ecommerce"])
            )
        relations = model_preview_relations(
            manifest,
            catalog,
            graph,
            model_scopes,
            configured,
            current,
            dialect=context.warehouse.sql_dialect,
            stable_build=stable_build,
            synthetic=synthetic,
        )
        marts = set(history[0].marts)
        relations = {
            key: relation
            for key, relation in relations.items()
            if not relation.mart or relation.alias in marts
        }
        raw_relations = raw_preview_relations(
            manifest, graph, configured_raw, current, synthetic=synthetic
        )
        if raw_relations:
            stable = stable_raw_packages(
                context.connection,
                current,
                sorted(
                    {
                        relation.schema.removeprefix("raw_")
                        for relation in raw_relations.values()
                    }
                ),
            )
            raw_relations = {
                key: relation
                for key, relation in raw_relations.items()
                if relation.schema.removeprefix("raw_") in stable
            }
        relations.update(raw_relations)
        if not relations:
            return {}
        detail["models"] = len(relations)
        rows = context.warehouse.read_model_previews(relations, milliseconds)
        detail["without_sample"] = len(relations) - len(rows)
        if context.warehouse.current_run() != current:
            detail["superseded"] = True
            return {}
    except (WarehouseError, TimeoutError, OSError) as error:
        # A preview refusal is ancillary and must not abort publication. Its
        # class alone is recorded: a message could quote a value.
        detail["cause"] = type(error).__name__
        return {}
    finally:
        detail["read"] = len(milliseconds)
        detail["slowest"] = [
            {"model": id, "ms": milliseconds[id]}
            for id in sorted(milliseconds, key=lambda id: (-milliseconds[id], id))[
                :SLOWEST
            ]
        ]
    return {
        key: ModelPreview(
            relations[key],
            graph.nodes[key].datasets if key in raw_relations else model_scopes[key],
            sample,
        )
        for key, sample in rows.items()
    }


def stable_model_build(connection: Connection, publication_run: str) -> bool:
    # A failed or unpublished build can already have changed upstream views.
    latest = connection.execute(
        "select s.run_id::text,s.status from run_step s "
        "join run r on r.id=s.run_id "
        "where s.kind='dbt_build' and s.name='dbt build' and r.trigger<>'bench' "
        "order by s.id desc limit 1"
    ).fetchone()
    return latest == (publication_run, "passed")
