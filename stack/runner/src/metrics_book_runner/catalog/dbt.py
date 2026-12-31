"""The catalog's transform layer: dbt's models and columns, and where each
column comes from.

`generate_artifacts` reuses a verified current build or compiles against what
is served, then writes manifest.json and catalog.json. `read_dbt` turns them
into nodes and edges. Column lineage reads each model's compiled SQL twice
(metrics_book/column_lineage.py, shared with the CLI).
"""

import json
import os
import re
import textwrap
from collections import Counter
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from sqlglot import exp
from sqlglot.optimizer.normalize_identifiers import normalize_identifiers

from metrics_book.column_lineage import (
    ColumnEdge,
    CompiledModel,
    KeptTraces,
    UnresolvedColumn,
    column_edges,
)
from metrics_book.dbt_dotenv import NO_DOTENV
from metrics_book.dbt_profile import write_profile
from metrics_book.project.column_tags import SQL_LEFT_OUT
from metrics_book.project.labels import meta_labels
from metrics_book.project.profile_settings import (
    column_profile,
    model_setting_problems,
    tested_profile_roles,
)
from metrics_book.semantic_rules.links import METRIC_LINK
from metrics_book_runner.artifacts import (
    ArtifactError,
    ArtifactTargetMismatchError,
    fields,
    parse_json,
    read_file,
    read_json,
    read_run_manifest,
)
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Layer,
    Node,
    dbt_column_id,
    dbt_model_id,
    raw_column_id,
    raw_table_id,
)
from metrics_book_runner.context import JobContext
from metrics_book_runner.dbt_parse import KEPT_PARSE
from metrics_book_runner.dbt_select import EVALUATOR_PACKAGE
from metrics_book_runner.jobs.transform import DBT, TARGET_NAME, attached_model
from metrics_book_runner.warehouses import manifest_mart_nodes, model_layer

DOCS_STEP = "dbt docs generate"
# dbt's selector for the tests a YAML file declares, such as not_null.
GENERIC_TESTS = "test_type:generic"
# mb check builds dbt_project_evaluator on its own; it is no part of what the
# catalog reads. Compiling one of its rules queries the project's exceptions
# seed (its filter_exceptions macro), which a generation built without the seed
# does not hold, so the catalog leaves the package out, as mb check's own
# `docs generate` does (metrics_book.dbt_rules.modes).
MANIFEST = "manifest.json"
# sqlglot's name for a type nobody declared; its columns still trace.
UNKNOWN_TYPE = "unknown"
CATALOG = "catalog.json"

Artifact = Mapping[str, Any]


def private_metadata(item: Artifact) -> bool:
    """Whether a manifest node, column or source keeps its data back: a pii
    or hidden flag, a sensitivity above internal, or meta that is not a
    mapping. The one definition of private that previews, profiles and test
    details read."""
    for metadata in (item.get("meta"), item.get("config", {}).get("meta")):
        if metadata is None:
            continue
        if (
            not isinstance(metadata, dict)
            or any(metadata.get(flag, False) is not False for flag in ("pii", "hidden"))
            or metadata.get("sensitivity", "internal") not in ("public", "internal")
        ):
            return True
    return False


def hidden_metadata(item: Artifact) -> bool:
    """Whether a manifest column's meta sets hidden, as private_metadata
    reads the flag."""
    return any(
        isinstance(metadata, dict) and metadata.get("hidden", False) is not False
        for metadata in (item.get("meta"), item.get("config", {}).get("meta"))
    )


@dataclass(frozen=True)
class DbtTest:
    """A dbt test attached to exactly one model, as catalog_dbt_test holds it."""

    id: str
    model_id: str
    column_name: str | None
    test_name: str
    namespace: str | None
    kind: Literal["generic", "singular"]
    severity: str
    arguments: Mapping[str, Any]
    # The column the generic test's macro reads: its column_name kwarg, which
    # arguments leaves out. A test declared under the model with
    # `arguments: {column_name: ...}` has it with no top-level column_name.
    column_argument: str | None = None
    # A relationships test's target as the manifest resolved it: the project
    # model its `to` ref() reached through depends_on, by name, and the
    # catalog column of it `field` names (_relationship_target). None for
    # any other test and for a target the manifest did not resolve.
    target_model: str | None = None
    target_column: str | None = None
    # What the test checks, in the author's words (_test_description), before
    # redaction and the column's length limit, which the store applies.
    description: str | None = None
    # True when description is the text of a singular test's leading SQL
    # comment, not its yml description. That text is the test's SQL, so it is
    # kept only where the SQL may be published (drop_unpublished_comments).
    description_from_comment: bool = False


@dataclass(frozen=True)
class DbtRead:
    graph: Graph
    # Model columns whose parents could not all be named; they have no edge.
    unresolved: list[UnresolvedColumn]
    tests: list[DbtTest] = field(default_factory=list)
    # Settings left out because their value cannot be used. They say how a model
    # is shown, so they are reported and never fail a run.
    ignored: tuple[str, ...] = ()

    @property
    def unresolved_counts(self) -> dict[str, int]:
        return dict(Counter(column.model for column in self.unresolved))


def generate_artifacts(
    context: JobContext,
    out_dir: Path,
    *,
    run_id: str | None = None,
    failed: bool = False,
) -> None:
    """Has dbt write manifest.json and catalog.json into out_dir, as a step of
    kind `lineage`.

    dbt reads warehouse metadata with `dbt_catalog_environment` and builds no
    models. A matching current build supplies compiled SQL; other provenance
    compiles anew, without the generic tests when this run built a selection:
    its build compiled and ran the ones it selected. So does a build with a
    microbatch model, whose SQL dbt leaves out. Each model whose SQL the build did
    leave keeps that SQL: compiled again, it finds the table it just wrote and may
    take another branch. The profile is transform's
    prod target and holds no password.
    With `run_id`, dbt reads that run's own build, published or not; without
    it, the served generation. `failed` describes this run's build though it is
    never served (policy_tag_lineage.record_failed_build), and only with the SQL
    that build ran: compiled again, a model finds the table it just wrote and may
    take another branch.
    """
    environment = {
        "DBT_SEND_ANONYMOUS_USAGE_STATS": "false",
        **context.warehouse.dbt_catalog_environment(run_id=run_id),
        **NO_DOTENV,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    # A run reads its own build, and never a stand-in for it.
    target = (
        context.warehouse.dbt_catalog_target(out_dir)
        if run_id is None
        else context.warehouse.dbt_target()
    )
    write_profile(out_dir, target, TARGET_NAME)
    argv = [
        str(DBT),
        "docs",
        "generate",
        "--project-dir",
        str(context.project.root / "transform"),
        "--profiles-dir",
        str(out_dir),
        "--target-path",
        str(out_dir),
        "--log-path",
        str(out_dir / "logs"),
        "--exclude",
        f"package:{EVALUATOR_PACKAGE}",
    ]
    # A partial build compiled only what it selected, so its manifest lacks
    # the compiled SQL of every model it skipped: docs generate compiles them.
    built = context.connection.execute(
        "select r.git_sha, s.detail ? 'selection' from run r "
        "join run_step s on s.run_id = r.id where r.id = %s and r.trigger <> 'bench' "
        "and s.kind = 'dbt_build' and s.name = 'dbt build' and s.status = any(%s) "
        "order by s.id desc limit 1",
        (context.run_id, ["failed", "passed"] if failed else ["passed"]),
    ).fetchone()
    partial = built is not None and built[1]
    if partial and not (context.project.root / "access/anonymous.yml").is_file():
        # Most of a project's nodes, and only the public demo publishes their
        # SQL (model_sql.py). They stay in the manifest, uncompiled.
        argv.append(GENERIC_TESTS)
    ran: dict[str, str | None] = {}
    if (
        built is not None
        and built[0] == context.git_sha
        and not (failed and partial)
        and environment.get("MB_RUN_ID") == context.run_id
    ):
        try:
            manifest = read_run_manifest(
                context,
                context.run_id,
                current=True,
                failed=failed,
                target=TARGET_NAME,
            )
        except ArtifactTargetMismatchError:
            manifest = None
        if manifest is not None:
            metadata = manifest["metadata"]
            assert isinstance(metadata, dict)
            same = (
                metadata.get("adapter_type") == context.warehouse.dbt_target()["type"]
            )
            left = _model_sql(manifest)
            if same and not failed and (partial or None in left.values()):
                ran = left
            elif same:
                if failed:
                    # dbt leaves the key out of a model it skipped. One it
                    # wrote must have its SQL: read_dbt refuses it without.
                    nodes = manifest["nodes"]
                    assert isinstance(nodes, dict)
                    written = {
                        id
                        for (id,) in context.connection.execute(
                            "select name from run_step where run_id = %s "
                            "and kind = 'dbt_model' and status = 'passed'",
                            (context.run_id,),
                        ).fetchall()
                    }
                    for id, node in nodes.items():
                        if id not in written:
                            node.setdefault("compiled_code", None)
                # Only the worker's digest-bound bundle supplies compiled SQL.
                # Existing or step-written manifests are never reused.
                with (out_dir / MANIFEST).open("x") as output:
                    json.dump(manifest, output, allow_nan=False)
                argv.append("--no-compile")
    if failed and "--no-compile" not in argv:
        raise ArtifactError("the SQL the failed build ran is unavailable")
    context.warehouse.refuse_unsafe_build_file()
    if run_id is not None:
        # What dbt parsed before this run built anything (dbt_parse.py).
        KEPT_PARSE.seed(context, out_dir)
    context.run_step(DOCS_STEP, "lineage", argv, environment)
    if ran:
        _put_back(out_dir, ran)


def _model_sql(manifest: Mapping[str, object]) -> dict[str, str | None]:
    """The SQL a build ran for each model it left it for, by unique id. None for a
    microbatch model: dbt compiles one SQL for each batch, and keeps none of them."""
    nodes = manifest["nodes"]
    assert isinstance(nodes, dict)
    models = {id: n for id, n in nodes.items() if n["resource_type"] == "model"}
    return {
        id: node.get("compiled_code")
        for id, node in models.items()
        if isinstance(node.get("compiled_code"), str)
        or node["config"].get("incremental_strategy") == "microbatch"
    }


def _put_back(out_dir: Path, ran: Mapping[str, str | None]) -> None:
    """Gives each model of the manifest dbt just wrote the SQL its build ran, and marks
    each one whose SQL is not known."""
    manifest = read_json(out_dir / MANIFEST)
    nodes = fields(manifest, {"nodes": dict})["nodes"]
    for id, sql in ran.items():
        if id not in nodes:
            continue
        if sql is None:
            nodes[id][SQL_LEFT_OUT] = True
        else:
            nodes[id]["compiled_code"] = sql
    whole = out_dir / f"{MANIFEST}.ran"
    with whole.open("x") as output:
        json.dump(manifest, output, allow_nan=False)
    os.replace(whole, out_dir / MANIFEST)


def read_artifacts(out_dir: Path) -> tuple[Artifact, Artifact]:
    """The manifest and the catalog generate_artifacts wrote into out_dir."""
    return _parsed(_written(out_dir))


def keep_artifacts(context: JobContext, out_dir: Path) -> tuple[Artifact, Artifact]:
    """read_artifacts for this run's own build, kept in the worker's memory for
    the catalog job. Bytes, not objects: what one job changes in its copy never
    reaches the other."""
    written = _written(out_dir)
    artifacts = _parsed(written)
    context.docs_artifacts = written
    return artifacts


def take_artifacts(context: JobContext) -> tuple[Artifact, Artifact] | None:
    """What keep_artifacts kept, once. None when nothing was kept, or when
    another run's build is served: it describes this run's build only."""
    kept, context.docs_artifacts = context.docs_artifacts, None
    if kept is None or context.warehouse.current_run() != context.run_id:
        return None
    return _parsed(kept)


def _written(out_dir: Path) -> tuple[bytes, bytes]:
    return read_file(out_dir / MANIFEST), read_file(out_dir / CATALOG)


def _parsed(written: tuple[bytes, bytes]) -> tuple[Artifact, Artifact]:
    manifest, catalog = written
    return parse_json(manifest), parse_json(catalog)


def mart_relations(manifest: Mapping[str, object]) -> dict[str, str]:
    """Each mart of the root project by dbt model name: the relation publish
    serves it as in the marts schema, its alias (manifest_mart_nodes). A
    project sets an alias where a model's name is over a relation-name limit,
    so an AML `table_name` and a compiled plan name the alias, while the
    catalog, `mb check` and the lineage record name the model."""
    nodes = manifest.get("nodes")
    if not isinstance(nodes, Mapping):
        raise ArtifactError("manifest nodes are incomplete")
    relations: dict[str, str] = {}
    for unique_id, relation in manifest_mart_nodes(manifest).items():
        name = nodes[unique_id].get("name")
        if not isinstance(name, str) or not name:
            raise ArtifactError("model name is incomplete")
        relations[name] = relation
    return relations


# A trace serves the chain's later jobs, and in the worker its later runs, while
# the model's SQL and all it reads are the same. No child process can write it,
# and every process, `mbr run` included, starts empty.
KEPT_TRACES = KeptTraces()


def read_dbt(
    manifest: Artifact,
    catalog: Artifact,
    raw_tables: Graph,
    dialect: str,
    kept: KeptTraces | None = None,
) -> DbtRead:
    """The project's dbt models and columns added to the raw tables read_sources
    found, with the edges between them.

    The models read are those of the manifest's root project, the package named
    in `metadata.project_name`. The models of any other package (a hub or git
    package such as dbt_utils, or a local one) are not the project's, and are
    left out.

    `raw_tables` is read_sources's graph; the result holds its nodes and edges
    as well, since a model's edge to a raw table needs both ends in one graph.
    `dialect` is the warehouse's `sql_dialect`. A source dbt names that no
    raw table matches (nothing has loaded it) gets no edge, and the columns
    that read it are unresolved. `kept` holds the column traces of earlier
    calls (KeptTraces).
    """
    fields(manifest, {"metadata": dict, "nodes": dict, "sources": dict})
    fields(manifest["metadata"], {"project_name": str})
    fields(catalog, {"nodes": dict})
    for node in manifest["nodes"].values():
        fields(node, {"resource_type": str, "package_name": str})
        if (
            node["resource_type"] == "model"
            and node["package_name"] == manifest["metadata"]["project_name"]
        ):
            fields(
                node,
                {
                    "name": str,
                    "unique_id": str,
                    "original_file_path": str,
                    "config": dict,
                    "meta": dict,
                    "fqn": list,
                    "description": (str, type(None)),
                    "relation_name": (str, type(None)),
                    "compiled_code": (str, type(None)),
                    "columns": dict,
                    "depends_on": dict,
                },
            )
            fields(node["config"], {"materialized": str})
            if any(type(name) is not str for name in node["fqn"]):
                raise ArtifactError("dbt fqn must name folders")
            fields(node["depends_on"], {"nodes": list})
            if any(type(name) is not str for name in node["depends_on"]["nodes"]):
                raise ArtifactError("dbt dependencies must name nodes")
            for column in node["columns"].values():
                fields(
                    column,
                    {
                        "name": str,
                        "data_type": (str, type(None)),
                        "meta": dict,
                        "description": (str, type(None)),
                    },
                )
    for source in manifest["sources"].values():
        fields(source, {"schema": str, "identifier": str, "relation_name": str})
    for node in catalog["nodes"].values():
        fields(node, {"columns": dict})
        for column in node["columns"].values():
            fields(column, {"name": str, "type": str, "index": int})
    graph = Graph(raw_tables.nodes.values(), raw_tables.edges)
    _mark_private_raw_columns(graph, manifest["sources"])
    _label_raw_tables(graph, manifest["sources"])
    project = manifest["metadata"]["project_name"]
    models = sorted(
        (
            node
            for node in manifest["nodes"].values()
            if node["resource_type"] == "model" and node["package_name"] == project
        ),
        key=lambda node: node["name"],
    )
    columns = {node["unique_id"]: _columns(node, catalog) for node in models}
    profile_roles = tested_profile_roles(
        manifest, {node["unique_id"] for node in models}
    )
    primary_keys = _primary_keys(manifest, models)
    ignored: list[str] = []
    for node in models:
        model_id = node["unique_id"]
        _add_model(
            graph,
            node,
            columns[model_id],
            profile_roles.get(model_id, {}),
            primary_keys.get(model_id),
            ignored,
        )
    _add_depends_on(graph, models, manifest)
    read = _add_column_lineage(
        graph, models, columns, manifest["sources"], dialect, kept, catalog["nodes"]
    )
    return replace(
        read, tests=_tests(manifest, models, columns), ignored=tuple(ignored)
    )


def _label_raw_tables(graph: Graph, sources: Artifact) -> None:
    """Each raw table a dbt source names gets the labels of the source and the
    table (docs/decisions/labels.md), matched case-folded like the columns."""
    raw_tables = {
        node_id.casefold(): node_id
        for node_id, node in graph.nodes.items()
        if node.kind == "raw_table"
    }
    for source in sources.values():
        labels = meta_labels(source)
        found = raw_tables.get(
            raw_table_id(source["schema"], source["identifier"]).casefold()
        )
        if found is None or not labels:
            continue
        node = graph.nodes[found]
        carried = node.attrs.get("labels", ())
        merged = [*(carried if isinstance(carried, list | tuple) else ()), *labels]
        graph.nodes[found] = replace(
            node, attrs={**node.attrs, "labels": list(dict.fromkeys(merged))}
        )


def _mark_private_raw_columns(graph: Graph, sources: Artifact) -> None:
    """Each raw column a source declares private, in its own meta or its
    source's, gets pii, and one whose meta or source's meta sets hidden gets
    hidden too, as _add_model marks a model column. dlt and dbt may spell a
    table or column in other capitals, so ids match case-folded."""
    raw_columns = {
        node_id.casefold(): node_id
        for node_id, node in graph.nodes.items()
        if node.kind == "raw_column"
    }
    for source in sources.values():
        schema, table = source["schema"], source["identifier"]
        marks: dict[str, dict[str, bool]] = {}
        if private_metadata(source):
            prefix = raw_column_id(schema, table, "").casefold()
            hidden = hidden_metadata(source)
            for folded, node_id in raw_columns.items():
                if folded.startswith(prefix):
                    marks.setdefault(node_id, {})["pii"] = True
                    if hidden:
                        marks[node_id]["hidden"] = True
        declared = source.get("columns")
        for key, column in (declared if isinstance(declared, Mapping) else {}).items():
            spelled = column.get("name") if isinstance(column, Mapping) else None
            found = raw_columns.get(
                raw_column_id(
                    schema, table, spelled if isinstance(spelled, str) else str(key)
                ).casefold()
            )
            if found is None:
                continue
            if not isinstance(column, Mapping) or private_metadata(column):
                marks.setdefault(found, {})["pii"] = True
            if isinstance(column, Mapping) and hidden_metadata(column):
                marks.setdefault(found, {})["hidden"] = True
        for node_id, attrs in marks.items():
            node = graph.nodes[node_id]
            graph.nodes[node_id] = replace(node, attrs={**node.attrs, **attrs})


def _add_depends_on(graph: Graph, models: list[Artifact], manifest: Artifact) -> None:
    """An edge to each model and raw table a model reads. A seed changes with a
    commit and is never behind, so it is a known input with no edge. A model that
    says it reads nothing may still read a table by name, so its inputs are not
    known."""
    sources, nodes = manifest["sources"], manifest["nodes"]
    by_unique_id = {node["unique_id"]: node for node in models}
    for node in models:
        child = dbt_model_id(node["name"])
        missing = not node["depends_on"]["nodes"]
        for upstream in sorted(node["depends_on"]["nodes"]):
            if nodes.get(upstream, {}).get("resource_type") == "seed":
                continue
            if upstream in by_unique_id:
                parent = dbt_model_id(by_unique_id[upstream]["name"])
            elif upstream in sources:
                source = sources[upstream]
                parent = raw_table_id(source["schema"], source["identifier"])
            else:
                parent = None
            if parent is not None and parent in graph.nodes:
                graph.add_edge(Edge(child, parent, "table", "depends_on"))
            else:
                missing = True
        if missing:
            model = graph.nodes[child]
            graph.nodes[child] = replace(
                model, attrs={**model.attrs, "freshness_inputs_incomplete": True}
            )


def _add_column_lineage(
    graph: Graph,
    models: list[Artifact],
    columns: Mapping[str, list[tuple[str, str | None]]],
    sources: Artifact,
    dialect: str,
    kept: KeptTraces | None,
    in_warehouse: Collection[str],
) -> DbtRead:
    # The columns of each relation sqlglot may read, and the node of each, by
    # (relation name, column as the dialect compares it). A relation that is
    # not here has no node in the catalog.
    schema: dict[str, dict[str, str]] = {}
    column_nodes: dict[tuple[str, str], str] = {}
    for node in models:
        relation = node["relation_name"]
        if relation is None:
            continue
        schema[relation] = {
            name: kind or UNKNOWN_TYPE for name, kind in columns[node["unique_id"]]
        }
        for name, _ in columns[node["unique_id"]]:
            column_nodes[relation, _spelled(name, dialect)] = dbt_column_id(
                node["name"], name
            )
    for source in sources.values():
        dataset, table = source["schema"], source["identifier"]
        if raw_table_id(dataset, table) not in graph.nodes:
            continue
        prefix = raw_column_id(dataset, table, "")
        raw_columns = [
            column
            for id, column in graph.nodes.items()
            if column.kind == "raw_column" and id.startswith(prefix)
        ]
        schema[source["relation_name"]] = {
            column.name: str(column.attrs["dlt_type"]) for column in raw_columns
        }
        for column in raw_columns:
            column_nodes[source["relation_name"], _spelled(column.name, dialect)] = (
                raw_column_id(dataset, table, column.name)
            )

    compiled = [
        CompiledModel(
            node["name"],
            node["relation_name"],
            node["compiled_code"],
            [name for name, _ in columns[node["unique_id"]]],
        )
        for node in models
        if node["relation_name"] is not None
    ]
    # Of a model it holds the warehouse tells the columns in order, with their types.
    in_order = [
        node["relation_name"]
        for node in models
        if node["relation_name"] is not None and node["unique_id"] in in_warehouse
    ]
    trace = column_edges(compiled, schema, dialect, kept, in_order)
    unresolved = list(trace.unresolved)
    by_column: dict[tuple[str, str], list[ColumnEdge]] = {}
    for edge in trace.edges:
        by_column.setdefault((edge.model, edge.column), []).append(edge)
    for (model_name, column_name), parents in by_column.items():
        keys = [
            (parent.parent_relation, _spelled(parent.parent_column, dialect))
            for parent in parents
        ]
        unknown = sorted(
            {
                relation
                for relation, name in keys
                if (relation, name) not in column_nodes
            }
        )
        if unknown:
            reason = f"it reads {', '.join(unknown)}, which the catalog has no node for"
            unresolved.append(UnresolvedColumn(model_name, column_name, reason))
            continue
        for parent, key in zip(parents, keys, strict=True):
            graph.add_edge(
                Edge(
                    dbt_column_id(model_name, column_name),
                    column_nodes[key],
                    "column",
                    parent.edge_type,
                )
            )
    return DbtRead(graph, unresolved)


def _columns(model: Artifact, catalog: Artifact) -> list[tuple[str, str | None]]:
    """A model's (column, type) pairs: what the warehouse reports, in column
    order; for a model it does not hold, the columns its contract declares, with
    no type for one that declares none."""
    found = catalog["nodes"].get(model["unique_id"])
    if found is not None:
        ordered = sorted(found["columns"].values(), key=lambda column: column["index"])
        return [(column["name"], column["type"]) for column in ordered]
    return [
        (column["name"], column["data_type"]) for column in model["columns"].values()
    ]


# A ref() as dbt writes it into a test's arguments: ref('x'), ref("x") or
# ref('package', 'x'), then keyword arguments such as v=2, with or without the
# {{ }} around it.
REF = re.compile(
    r"""\s*(?:\{\{\s*)?ref\(\s*(?:(['"])[^'"]+\1\s*,\s*)?(['"])([^'"]+)\2"""
    r"""(?:\s*,\s*[A-Za-z_]\w*\s*=\s*[^,()]+?)*\s*\)\s*(?:\}\})?\s*"""
)
# A source('a', 'b'), the same way.
SOURCE = re.compile(
    r"""\s*(?:\{\{\s*)?source\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)"""
    r"""\s*(?:\}\})?\s*"""
)


def _model_names(value: Any, sources: Mapping[tuple[str, str], str]) -> Any:
    """value with each string that is a whole ref() turned into the model's
    name, and each whole source() into its raw table's id. A source() the
    manifest does not name stays as it is, and the api leaves its test out."""
    if isinstance(value, str):
        ref = REF.fullmatch(value)
        if ref is not None:
            return ref.group(3)
        source = SOURCE.fullmatch(value)
        if source is not None:
            return sources.get((source.group(2), source.group(4)), value)
        return value
    if isinstance(value, list):
        return [_model_names(item, sources) for item in value]
    if isinstance(value, dict):
        return {key: _model_names(item, sources) for key, item in value.items()}
    return value


def _source_tables(manifest: Artifact) -> dict[tuple[str, str], str]:
    """Each source's raw table id by its source name and table name."""
    tables: dict[tuple[str, str], str] = {}
    for source in manifest["sources"].values():
        names = (source.get("source_name"), source.get("name"))
        if all(isinstance(name, str) for name in names):
            tables[(names[0], names[1])] = raw_table_id(
                source["schema"], source["identifier"]
            )
    return tables


def _tests(
    manifest: Artifact,
    models: list[Artifact],
    columns: Mapping[str, list[tuple[str, str | None]]],
) -> list[DbtTest]:
    """The tests attached to exactly one of the project's models, in the order
    of their ids. Tests of sources or of several models, and unit tests, are
    left out (docs/specs/2026-11-27-dbt-tests-in-the-catalog.md)."""
    by_unique_id = {node["unique_id"]: node for node in models}
    sources = _source_tables(manifest)
    tests: list[DbtTest] = []
    for unique_id, test in sorted(manifest["nodes"].items()):
        if test["resource_type"] != "test":
            continue
        model = attached_model(test, by_unique_id)
        if model is None:
            continue
        fields(test, {"name": str, "config": dict})
        fields(test["config"], {"severity": str})
        metadata = test.get("test_metadata")
        kind: Literal["generic", "singular"]
        if metadata is None:
            kind = "singular"
            name, namespace, column, arguments = test["name"], None, None, {}
            column_argument = None
        else:
            kind = "generic"
            fields(
                metadata,
                {"name": str, "namespace": (str, type(None)), "kwargs": dict},
            )
            fields(test, {"column_name": (str, type(None))})
            name, column = metadata["name"], test["column_name"]
            spelled = metadata["kwargs"].get("column_name")
            column_argument = spelled if isinstance(spelled, str) else None
            # dbt's own generic tests name no namespace, or dbt.
            namespace = metadata["namespace"]
            if namespace == "dbt":
                namespace = None
            arguments = _model_names(
                {
                    key: value
                    for key, value in metadata["kwargs"].items()
                    if key not in ("model", "column_name")
                },
                sources,
            )
        description, from_comment = _test_description(test)
        tests.append(
            DbtTest(
                id=unique_id,
                model_id=dbt_model_id(by_unique_id[model]["name"]),
                column_name=column,
                test_name=name,
                namespace=namespace,
                kind=kind,
                severity=test["config"]["severity"].lower(),
                arguments=arguments,
                column_argument=column_argument,
                description=description,
                description_from_comment=from_comment,
                **_relationship_target(manifest, test, by_unique_id, columns)
                if kind == "generic" and name == "relationships" and namespace is None
                else {},
            )
        )
    return tests


# A Jinja comment that opens a singular test's SQL, {# ... #} or {#- ... -#}.
# Jinja ends a comment at its first #}.
LEADING_COMMENT = re.compile(r"\s*\{#-?(.*?)-?#\}", re.DOTALL)


def _test_description(test: Artifact) -> tuple[str | None, bool]:
    """The test's description, and whether it is a comment's: its yml
    description; else, for a singular test, the text of the Jinja comment its
    SQL opens with, without its common indentation. None when neither holds
    any text. A NUL or a lone surrogate, which Postgres text cannot hold, is
    dropped."""
    description = test.get("description")
    text = _stored_text(description).strip() if isinstance(description, str) else ""
    raw = test.get("raw_code")
    if not text and test.get("test_metadata") is None and isinstance(raw, str):
        comment = LEADING_COMMENT.match(raw)
        if comment is not None:
            text = textwrap.dedent(_stored_text(comment.group(1))).strip()
            return text or None, bool(text)
    return text or None, False


def drop_unpublished_comments(
    tests: Sequence[DbtTest], *, publishes_sql: bool
) -> list[DbtTest]:
    """The tests, each one's comment-derived description dropped unless the
    project publishes SQL: the comment is part of the test's SQL, so it goes
    where the SQL goes. A yml description stays."""
    if publishes_sql:
        return list(tests)
    return [
        replace(test, description=None, description_from_comment=False)
        if test.description_from_comment
        else test
        for test in tests
    ]


def _stored_text(text: str) -> str:
    return text.replace("\x00", "").encode("utf-8", "ignore").decode()


# The package of a ref('package', 'x'), which REF matches without keeping it.
REF_PACKAGE = re.compile(r"""\s*(?:\{\{\s*)?ref\(\s*(['"])([^'"]+)\1\s*,\s*['"]""")


def _relationship_target(
    manifest: Artifact,
    test: Artifact,
    models: Mapping[str, Artifact],
    columns: Mapping[str, list[tuple[str, str | None]]],
) -> dict[str, str]:
    """The target of a relationships test as the manifest resolved it: its
    `to` is a ref() that reached exactly one node of its depends_on by that
    name, a model of the root project, and `field` names exactly one
    catalog column of it, case-folded. Arguments drop a ref's package, so a
    foreign ref or a literal `to` can name a local model of the same name;
    neither gets a target, nor does a source. Empty when unresolved."""
    kwargs = test["test_metadata"]["kwargs"]
    to, field_name = kwargs.get("to"), kwargs.get("field")
    depends_on = test.get("depends_on")
    if not isinstance(to, str) or not isinstance(field_name, str):
        return {}
    ref = REF.fullmatch(to)
    if ref is None or not isinstance(depends_on, Mapping):
        return {}
    package = REF_PACKAGE.match(to)
    if package is not None and package.group(2) != manifest["metadata"].get(
        "project_name"
    ):
        return {}
    dependencies = depends_on.get("nodes")
    if not isinstance(dependencies, list):
        return {}
    named = [
        key
        for key in dependencies
        if not isinstance(key, str)
        or key not in manifest["nodes"]
        or manifest["nodes"][key].get("name") == ref.group(3)
    ]
    # A dependency the manifest does not hold might be the one named.
    if len(named) != 1 or named[0] not in models:
        return {}
    found = [
        column
        for column, _ in columns.get(named[0], [])
        if column.casefold() == field_name.casefold()
    ]
    if len(found) != 1:
        return {}
    return {"target_model": models[named[0]]["name"], "target_column": found[0]}


# A full stop in the words of a link ends nothing: half a link holds words that no
# reader can take out again.
_LINK = re.sub(r"\?P<\w+>", "?:", METRIC_LINK.pattern)
_GRAIN = re.compile(
    rf"\s*(one row (?:per|for each|for every)\b(?:{_LINK}|[^.!?\n])*[.!?]?)", re.I
)
_GRAIN_LIMIT = 240
_ACCESS = {"public", "protected", "private"}


def _short_grain(text: str) -> str:
    """One line of at most 240 characters, as the API's first sentence is, that ends
    before a link the limit would cut."""
    line = " ".join(text.split("\n", 1)[0].split())
    end = _GRAIN_LIMIT
    for link in METRIC_LINK.finditer(line):
        if link.start() < _GRAIN_LIMIT < link.end():
            end = link.start()
    return line[:end].rstrip()


def _primary_keys(manifest: Artifact, models: list[Artifact]) -> dict[str, list[str]]:
    """Each model's primary key, by unique_id (G6): the columns of a dbt
    primary_key constraint; else the one column with both a unique and a
    not_null test; else the columns of one dbt_utils
    unique_combination_of_columns test. A model with none is left out."""
    by_unique_id = {node["unique_id"]: node for node in models}
    unique: dict[str, set[str]] = {}
    not_null: dict[str, set[str]] = {}
    combinations: dict[str, list[list[str]]] = {}
    for test in manifest["nodes"].values():
        if test.get("resource_type") != "test":
            continue
        metadata = test.get("test_metadata")
        model = attached_model(test, by_unique_id)
        if model is None or not isinstance(metadata, dict):
            continue
        name, namespace = metadata.get("name"), metadata.get("namespace")
        arguments = metadata.get("kwargs")
        arguments = arguments if isinstance(arguments, dict) else {}
        column = test.get("column_name") or arguments.get("column_name")
        if namespace in (None, "dbt") and isinstance(column, str):
            if name == "unique":
                unique.setdefault(model, set()).add(column)
            elif name == "not_null":
                not_null.setdefault(model, set()).add(column)
        elif namespace == "dbt_utils" and name == "unique_combination_of_columns":
            columns = arguments.get("combination_of_columns")
            if (
                isinstance(columns, list)
                and columns
                and all(isinstance(item, str) for item in columns)
            ):
                combinations.setdefault(model, []).append(columns)
    keys: dict[str, list[str]] = {}
    for unique_id, node in by_unique_id.items():
        constrained = _constrained_key(node)
        candidates = sorted(
            unique.get(unique_id, set()) & not_null.get(unique_id, set())
        )
        distinct = {tuple(columns) for columns in combinations.get(unique_id, [])}
        if constrained:
            keys[unique_id] = constrained
        elif len(candidates) == 1:
            keys[unique_id] = candidates
        elif len(distinct) == 1:
            keys[unique_id] = list(next(iter(distinct)))
    return keys


def _constrained_key(model: Artifact) -> list[str]:
    """The columns of a model's primary_key constraint: the model-level one,
    else the columns that declare one themselves, in declared order."""
    for constraint in model.get("constraints") or []:
        if isinstance(constraint, dict) and constraint.get("type") == "primary_key":
            columns = constraint.get("columns")
            if isinstance(columns, list) and all(
                isinstance(column, str) for column in columns
            ):
                return list(columns)
    return [
        name
        for name, column in model["columns"].items()
        if any(
            isinstance(constraint, dict) and constraint.get("type") == "primary_key"
            for constraint in column.get("constraints") or []
        )
    ]


def _manifest_facts(
    model: Artifact, primary_key: list[str] | None = None
) -> dict[str, object]:
    """What the dbt manifest says about a model's contract with its readers.

    The grain is the description's first sentence when it opens with "One row
    per ..." (docs/standards/sql.md); otherwise `meta.grain`, else null. The
    primary key is _primary_keys's, else null.
    """
    access = model.get("access")
    contract = model.get("contract")
    version = model.get("version")
    deprecation = model.get("deprecation_date")
    grain = _GRAIN.match(model.get("description") or "")
    declared = model["meta"].get("grain")
    return {
        "access": access if access in _ACCESS else None,
        "contract_enforced": isinstance(contract, dict)
        and contract.get("enforced") is True,
        "version": None if version is None else str(version),
        "deprecation_date": deprecation if isinstance(deprecation, str) else None,
        "grain": (
            _short_grain(grain.group(1))
            if grain
            else _short_grain(declared)
            if isinstance(declared, str) and declared.strip()
            else None
        ),
        "primary_key": primary_key or None,
    }


def _add_model(
    graph: Graph,
    model: Artifact,
    columns: list[tuple[str, str | None]],
    profile_roles: dict[str, str],
    primary_key: list[str] | None,
    ignored: list[str],
) -> None:
    attrs: dict[str, object] = {
        "materialization": model["config"]["materialized"],
        "unique_id": model["unique_id"],
        "path": model["original_file_path"],
        "manifest": _manifest_facts(model, primary_key),
    }
    if model["meta"].get("pii") is True:
        attrs["pii"] = True
    attrs["labels"] = meta_labels(model)
    profile = model["meta"].get("metrics_book", {})
    if isinstance(profile, dict):
        refused = model_setting_problems(profile)
        ignored.extend(
            f"model {model['name']}: meta.metrics_book.{problem.key} {problem.rule}"
            for problem in refused
        )
        unusable = {problem.key for problem in refused}
        for key in ("profile_every_hours", "profile_on_publish"):
            if key in profile and key not in unusable:
                attrs[key] = profile[key]
    model_node = dbt_model_id(model["name"])
    graph.add_node(
        Node(
            model_node,
            "dbt_model",
            _layer(model["fqn"]),
            model["name"],
            description=model["description"] or None,
            attrs=attrs,
        )
    )
    for name, data_type in columns:
        declared = model["columns"].get(name)
        column_attrs: dict[str, object] = {"data_type": data_type}
        if declared is not None and declared["meta"].get("pii") is True:
            column_attrs["pii"] = True
        profiled = column_profile(
            declared, profile_roles.get(name), model_pii="pii" in attrs
        )
        ignored.extend(
            f"model {model['name']}, column {name}: "
            f"meta.metrics_book.{problem.key} {problem.rule}"
            for problem in profiled.problems
        )
        if profiled.categories is not None:
            column_attrs["profile_categories"] = list(profiled.categories)
        if profiled.role is not None:
            column_attrs["profile_role"] = profiled.role
        column_node = dbt_column_id(model["name"], name)
        graph.add_node(
            Node(
                column_node,
                "dbt_column",
                graph.nodes[model_node].layer,
                name,
                description=(declared["description"] or None) if declared else None,
                attrs=column_attrs,
            )
        )
        graph.add_edge(Edge(column_node, model_node, "column", "contains"))


def _layer(fqn: list[str]) -> Layer:
    """The layer of the folder a model sits in: fqn is the package, the folders,
    then the model."""
    layer = model_layer(fqn)
    return (
        "mart"
        if layer == "marts"
        else "staging"
        if layer == "staging"
        else "intermediate"
    )


def _spelled(name: str, dialect: str) -> str:
    """A column name as the dialect compares it, so that a name sqlglot gives
    back matches the one dbt reported."""
    return normalize_identifiers(exp.to_identifier(name), dialect).name
