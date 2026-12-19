"""The catalog graph in Postgres, replaced whole in one transaction.

A reader sees the graph of the last sync that passed, or the one before it,
never a mix. The connection is jobs_rw's: it may delete and insert nodes,
edges and dbt tests, add and finish a sync record, and name no `synced_at`
(the database sets it).
"""

import json
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal

import psycopg
from psycopg.types.json import Jsonb

from metrics_book.project.labels import TEXT_MAX, Label
from metrics_book.project.model_folders import FolderReadme
from metrics_book.text import cut
from metrics_book_runner.catalog.dbt import DbtTest
from metrics_book_runner.catalog.graph import Graph, Node
from metrics_book_runner.catalog.model_authority import TrustedTest
from metrics_book_runner.catalog.model_preview import DemoProfileBinding, ModelPreview
from metrics_book_runner.catalog.model_sql import ModelSql, TestSql
from metrics_book_runner.records import Connection


class StoreError(Exception):
    pass


@dataclass(frozen=True)
class Embedding:
    model: str
    hash: str
    vector: tuple[float, ...]


@dataclass(frozen=True)
class NodeSearch:
    """What a node is searched by: its text, and the vector of that text when
    an embedding provider is set. Without one, search runs on words alone."""

    text: str
    embedding: Embedding | None = None


@dataclass(frozen=True)
class SyncResult:
    sync_id: str
    status: Literal["passed", "skipped"]
    counts: Mapping[str, Mapping[str, int]]


def existing_embeddings(
    connection: Connection,
) -> dict[str, tuple[str, str, tuple[float, ...]]]:
    """Each stored vector by node id as (hash, model, vector), to be read before
    the transaction so that an unchanged text keeps its vector."""
    rows = connection.execute(
        "select id, embedding_hash, embedding_model, embedding::text "
        "from catalog_node where embedding is not null"
    ).fetchall()
    return {
        id: (hash, model, tuple(json.loads(vector))) for id, hash, model, vector in rows
    }


def replace_graph(
    connection: Connection,
    graph: Graph,
    *,
    run_id: str,
    git_sha: str,
    input_hash: str,
    embeddings: Mapping[str, NodeSearch],
    unresolved_columns: Mapping[str, int],
    redact: Callable[[str], str],
    warnings: Mapping[str, int],
    model_sql: Mapping[str, ModelSql] | None = None,
    test_sql: Mapping[str, TestSql] | None = None,
    model_previews: Mapping[str, ModelPreview] | None = None,
    demo_profile_bindings: Mapping[str, DemoProfileBinding] | None = None,
    dbt_tests: Sequence[DbtTest] = (),
    model_test_scopes: Mapping[str, Sequence[str]] | None = None,
    dbt_test_scopes: Mapping[str, TrustedTest] | None = None,
    labels: Sequence[Label] = (),
    folder_readmes: Mapping[str, FolderReadme] | None = None,
) -> SyncResult:
    """Replaces every node and edge, or skips when the last passed sync had the
    same input hash and git sha.

    `unresolved_columns` counts, per dbt model, the columns column lineage could
    not trace. The sync's counts hold it beside the nodes and edges; pass `{}`
    when every column traced, or when the graph has no dbt models.
    `warnings` counts rejected metadata entries by reader, even when the sync skips.

    A sync that fails leaves the old graph and a `failed` record with the
    error, written after the replacement rolled back, so ops can say why the
    catalog is stale. The error is redacted first: a database error can carry
    a row's values. If the record cannot be written, the original error is the
    one raised, with a note.
    """
    try:
        return _replace_checked(
            connection,
            graph,
            run_id=run_id,
            git_sha=git_sha,
            input_hash=input_hash,
            embeddings=embeddings,
            unresolved_columns=unresolved_columns,
            warnings=warnings,
            model_sql=model_sql,
            test_sql=test_sql,
            redact=redact,
            model_previews=model_previews,
            demo_profile_bindings=demo_profile_bindings,
            dbt_tests=dbt_tests,
            model_test_scopes=model_test_scopes,
            dbt_test_scopes=dbt_test_scopes,
            labels=labels,
            folder_readmes=folder_readmes,
        )
    except Exception as error:
        failure = {
            "error": {
                "class": redact(type(error).__name__),
                "message": redact(str(error)),
            }
        }
        try:
            # Its own short transaction, apart from the graph's rolled-back rows.
            with connection.transaction():
                connection.execute(
                    "insert into catalog_sync "
                    "(run_id, git_sha, status, finished_at, counts, input_hash) "
                    "values (%s, %s, 'failed', now(), %s, %s)",
                    (run_id, git_sha, Jsonb(failure), input_hash),
                )
        except psycopg.Error as recording:
            error.add_note(redact(f"the failed sync was not recorded: {recording}"))
        raise


def _replace_checked(
    connection: Connection,
    graph: Graph,
    *,
    run_id: str,
    git_sha: str,
    input_hash: str,
    embeddings: Mapping[str, NodeSearch],
    unresolved_columns: Mapping[str, int],
    warnings: Mapping[str, int],
    redact: Callable[[str], str],
    model_sql: Mapping[str, ModelSql] | None = None,
    test_sql: Mapping[str, TestSql] | None = None,
    model_previews: Mapping[str, ModelPreview] | None = None,
    demo_profile_bindings: Mapping[str, DemoProfileBinding] | None = None,
    dbt_tests: Sequence[DbtTest] = (),
    model_test_scopes: Mapping[str, Sequence[str]] | None = None,
    dbt_test_scopes: Mapping[str, TrustedTest] | None = None,
    labels: Sequence[Label] = (),
    folder_readmes: Mapping[str, FolderReadme] | None = None,
) -> SyncResult:
    for id in embeddings:
        if id not in graph.nodes:
            raise StoreError(f"search text for {id}, which is not in the graph")
    try:
        with connection.transaction():
            return _replace(
                connection,
                graph,
                run_id=run_id,
                git_sha=git_sha,
                input_hash=input_hash,
                embeddings=embeddings,
                unresolved_columns=unresolved_columns,
                warnings=warnings,
                model_sql=model_sql,
                test_sql=test_sql,
                redact=redact,
                model_previews=model_previews,
                demo_profile_bindings=demo_profile_bindings,
                dbt_tests=dbt_tests,
                model_test_scopes=model_test_scopes,
                dbt_test_scopes=dbt_test_scopes,
                labels=labels,
                folder_readmes=folder_readmes,
            )
    except psycopg.errors.IntegrityError as error:
        diag = error.diag
        raise StoreError(
            f"{diag.table_name}: the database refused the graph with "
            f"{diag.constraint_name}: {diag.message_primary}"
        ) from error


def _replace(
    connection: Connection,
    graph: Graph,
    *,
    run_id: str,
    git_sha: str,
    input_hash: str,
    embeddings: Mapping[str, NodeSearch],
    unresolved_columns: Mapping[str, int],
    warnings: Mapping[str, int],
    redact: Callable[[str], str],
    model_sql: Mapping[str, ModelSql] | None = None,
    test_sql: Mapping[str, TestSql] | None = None,
    model_previews: Mapping[str, ModelPreview] | None = None,
    demo_profile_bindings: Mapping[str, DemoProfileBinding] | None = None,
    dbt_tests: Sequence[DbtTest] = (),
    model_test_scopes: Mapping[str, Sequence[str]] | None = None,
    dbt_test_scopes: Mapping[str, TrustedTest] | None = None,
    labels: Sequence[Label] = (),
    folder_readmes: Mapping[str, FolderReadme] | None = None,
) -> SyncResult:
    row = connection.execute(
        "insert into catalog_sync (run_id, git_sha, status, input_hash) "
        "values (%s, %s, 'running', %s) returning id",
        (run_id, git_sha, input_hash),
    ).fetchone()
    assert row is not None
    sync_id = str(row[0])

    last = connection.execute(
        "select input_hash, git_sha from catalog_sync "
        "where status = 'passed' and id <> %s order by started_at desc limit 1",
        (sync_id,),
    ).fetchone()
    if last == (input_hash, git_sha):
        skipped_counts = {"warnings": dict(warnings)}
        connection.execute(
            "update catalog_sync set status = 'skipped', finished_at = now(), "
            "counts = %s where id = %s",
            (Jsonb(skipped_counts), sync_id),
        )
        return SyncResult(sync_id, "skipped", skipped_counts)

    # Edges go with their nodes: both of their keys cascade.
    connection.execute("delete from catalog_node")
    with connection.cursor() as cursor:
        cursor.executemany(
            "insert into catalog_node (id, kind, layer, name, label, description, "
            "attrs, dataset, datasets, template, search_text, embedding, "
            "embedding_model, embedding_hash) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::vector, %s, %s)",
            [_node_row(node, embeddings.get(node.id)) for node in graph.nodes.values()],
        )
        cursor.executemany(
            "insert into catalog_edge (child_id, parent_id, level, edge_type) "
            "values (%s, %s, %s, %s)",
            [
                (edge.child_id, edge.parent_id, edge.level, edge.edge_type)
                for edge in graph.edges
            ],
        )
        # The tests have no key to their model's node, so they go by hand.
        cursor.execute("delete from catalog_dbt_test")
        # A trusted test's scope, its target's included, the column its macro
        # reads and the rule that trusted it (model_authority.py
        # trusted_test); none of them for any other test. A relationships
        # test's target as the manifest resolved it (dbt.py
        # _relationship_target), whether trusted or not.
        test_scopes = dbt_test_scopes or {}
        cursor.executemany(
            "insert into catalog_dbt_test (id, model_id, column_name, test_name, "
            "namespace, kind, severity, arguments, datasets, effective_column, "
            "scope_rule, target_model, target_column, description) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
            [
                (
                    test.id,
                    test.model_id,
                    test.column_name,
                    test.test_name,
                    test.namespace,
                    test.kind,
                    test.severity,
                    Jsonb(dict(test.arguments)),
                    *(
                        (None, None, None)
                        if (trusted := test_scopes.get(test.id)) is None
                        else (list(trusted.datasets), trusted.column, trusted.rule)
                    ),
                    test.target_model,
                    test.target_column,
                    _stored_description(test.description, redact),
                )
                for test in dbt_tests
            ],
        )
        # The declared labels (docs/decisions/labels.md), replaced with the
        # graph. Their CHECKs are the one validator of what a label is.
        cursor.execute("delete from catalog_label")
        cursor.executemany(
            "insert into catalog_label "
            "(name, description, applies_when, color, template) "
            "values (%s, %s, %s, %s, %s)",
            [
                (
                    each.name,
                    cut(redact(each.description), TEXT_MAX),
                    cut(redact(each.applies_when), TEXT_MAX),
                    each.color,
                    each.template,
                )
                for each in labels
            ],
        )
        # Each model folder's README.md (metrics_book.project.model_folders),
        # replaced with the graph. The api shows one only where it shows the
        # folder.
        cursor.execute("delete from catalog_model_folder")
        cursor.executemany(
            "insert into catalog_model_folder (path, readme, summary) "
            "values (%s, %s, %s)",
            [
                (path, folder.readme, folder.summary)
                for path, folder in sorted((folder_readmes or {}).items())
            ],
        )
        # Who may see a test's failure count, message and arguments: every
        # dataset behind its model, bound to this sync like the tests.
        cursor.execute("delete from catalog_model_test_scope")
        cursor.executemany(
            "insert into catalog_model_test_scope (model_id, sync_id, datasets) "
            "values (%s, %s, %s)",
            [
                (model_id, sync_id, list(datasets))
                for model_id, datasets in (model_test_scopes or {}).items()
            ],
        )
        if model_previews:
            try:
                cursor.executemany(
                    "insert into catalog_model_preview "
                    "(model_id,sync_id,publication_run_id,datasets,synthetic,"
                    "relation,body) "
                    "values (%s,%s,%s,%s,%s,%s,%s)",
                    [
                        (
                            model_id,
                            sync_id,
                            preview.relation.publication_run,
                            list(preview.datasets),
                            preview.relation.synthetic,
                            Jsonb(preview.relation.descriptor),
                            Jsonb(preview.body),
                        )
                        for model_id, preview in model_previews.items()
                    ],
                )
            except psycopg.Error:
                raise StoreError("model preview store refused") from None
        if demo_profile_bindings:
            try:
                cursor.executemany(
                    "insert into catalog_demo_profile_binding "
                    "(model_id,sync_id,publication_run_id,datasets,columns,relation) "
                    "values (%s,%s,%s,%s,%s,%s)",
                    [
                        (
                            model_id,
                            sync_id,
                            binding.relation.publication_run,
                            list(binding.datasets),
                            list(binding.relation.columns),
                            Jsonb(binding.relation.descriptor),
                        )
                        for model_id, binding in demo_profile_bindings.items()
                    ],
                )
            except psycopg.Error:
                raise StoreError("demo profile binding store refused") from None
        if model_sql:
            try:
                cursor.executemany(
                    "insert into catalog_model_sql "
                    "(model_id, git_sha, required_datasets, public_demo, "
                    "compiled_reviewed, "
                    "raw_code, compiled_code) "
                    "values (%s, %s, %s, %s, %s, %s, %s)",
                    [
                        (
                            model,
                            git_sha,
                            list(item.datasets),
                            item.public_demo,
                            item.compiled_reviewed,
                            item.raw_code,
                            item.compiled_code,
                        )
                        for model, item in model_sql.items()
                    ],
                )
            except psycopg.Error:
                # A rejected SQL row may be included in driver diagnostics.
                raise StoreError(
                    "The database refused model source publication"
                ) from None
        # A test's SQL, as catalog_model_sql holds a model's; the row leaves
        # with its test.
        tested = {test.id for test in dbt_tests}
        if test_sql:
            try:
                cursor.executemany(
                    "insert into catalog_dbt_test_sql "
                    "(test_id, git_sha, required_datasets, public_demo, "
                    "compiled_reviewed, raw_code, compiled_code) "
                    "values (%s, %s, %s, %s, %s, %s, %s)",
                    [
                        (
                            test_id,
                            git_sha,
                            list(item.datasets),
                            item.public_demo,
                            item.compiled_reviewed,
                            item.raw_code,
                            item.compiled_code,
                        )
                        for test_id, item in test_sql.items()
                        if test_id in tested
                    ],
                )
            except psycopg.Error:
                # A rejected SQL row may be included in driver diagnostics.
                raise StoreError(
                    "The database refused test source publication"
                ) from None
    counts: dict[str, Mapping[str, int]] = {
        "nodes": dict(Counter(node.kind for node in graph.nodes.values())),
        "edges": dict(Counter(edge.edge_type for edge in graph.edges)),
        "dbt_tests": dict(Counter(test.kind for test in dbt_tests)),
        "unresolved_columns": dict(unresolved_columns),
        "warnings": dict(warnings),
    }
    connection.execute(
        "update catalog_sync set status = 'passed', finished_at = now(), counts = %s "
        "where id = %s",
        (Jsonb(counts), sync_id),
    )
    return SyncResult(sync_id, "passed", counts)


# catalog_dbt_test_description_check's limit, in characters.
DESCRIPTION_LIMIT = 2000


def _stored_description(
    description: str | None, redact: Callable[[str], str]
) -> str | None:
    """The description redacted, then cut to the column's limit: a cut before
    redaction could leave the start of a secret that no longer matches."""
    if description is None:
        return None
    return cut(redact(description), DESCRIPTION_LIMIT).rstrip() or None


def _node_row(node: Node, search: NodeSearch | None) -> tuple[object, ...]:
    embedding = search.embedding if search is not None else None
    return (
        node.id,
        node.kind,
        node.layer,
        node.name,
        node.label,
        node.description,
        Jsonb(node.attrs),
        node.dataset,
        list(node.datasets),
        node.template,
        search.text if search is not None else None,
        json.dumps(embedding.vector) if embedding is not None else None,
        embedding.model if embedding is not None else None,
        embedding.hash if embedding is not None else None,
    )
