"""Rebuild the catalog from served artifacts, then swap it in one transaction."""

import hashlib
import json
import os
import sys
import tempfile
import time
from collections.abc import Sequence
from dataclasses import asdict, replace
from datetime import UTC, datetime
from importlib.resources import files
from pathlib import Path

import psycopg
from psycopg.types.json import Jsonb

from metrics_book.project import ProjectError
from metrics_book.project.labels import FILE as LABELS_FILE
from metrics_book.project.labels import load_labels, shortened
from metrics_book.project.package_hooks import locked_revisions
from metrics_book.project.policy_tags import POLICY_TAGS_FILE, load_policy_tags
from metrics_book.secrets import load_manifest
from metrics_book.semantic_source import read_semantic_source
from metrics_book.templates.library import library_root
from metrics_book.text import UNSTORABLE
from metrics_book_runner.artifacts import read_file
from metrics_book_runner.catalog.dbt import (
    KEPT_TRACES,
    Artifact,
    drop_unpublished_comments,
    generate_artifacts,
    mart_relations,
    read_artifacts,
    read_dbt,
    take_artifacts,
)
from metrics_book_runner.catalog.embed import (
    BATCH_SIZE,
    KEY_NAMES,
    Embedder,
    EmbeddingError,
    GeminiEmbedder,
    OpenAiEmbedder,
    load_embedder,
    record_usage,
)
from metrics_book_runner.catalog.folders import read_model_folders
from metrics_book_runner.catalog.freshness import read_freshness
from metrics_book_runner.catalog.graph import Graph, downstream_datasets, input_hash
from metrics_book_runner.catalog.library import read_library
from metrics_book_runner.catalog.model_authority import (
    model_dataset_scope,
    physical_model_dataset_scope,
    scopes_of_tested_models,
    scopes_of_tests,
)
from metrics_book_runner.catalog.model_preview import (
    ModelPreview,
    collect_demo_profile_bindings,
    collect_model_previews,
)
from metrics_book_runner.catalog.model_sql import (
    model_sql_publication,
    test_sql_publication,
)
from metrics_book_runner.catalog.policy_tags import POLICY_TAG, apply_policy_tags
from metrics_book_runner.catalog.reports import read_reports
from metrics_book_runner.catalog.search_text import lineage_parents, search_text
from metrics_book_runner.catalog.semantic import project_files, read_semantic
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.catalog.store import (
    Embedding,
    NodeSearch,
    existing_embeddings,
    replace_graph,
)
from metrics_book_runner.catalog.terms import read_terms
from metrics_book_runner.catalog.tree import tree_content
from metrics_book_runner.context import JobContext, LockLost
from metrics_book_runner.identity import share_directory
from metrics_book_runner.jobs import quality_score
from metrics_book_runner.jobs.policy_tag_lineage import read_flags
from metrics_book_runner.lock import holds_run_locks
from metrics_book_runner.warehouses import dbt_target_database


def core_checkout() -> Path:
    return library_root().parent


MANIFEST_FIELDS = (
    "resource_type",
    "package_name",
    "name",
    "unique_id",
    "fqn",
    "original_file_path",
    "description",
    "meta",
    "config",
    "relation_name",
    "raw_code",
    "compiled_code",
    "depends_on",
    "columns",
    "checksum",
    # A test's own fields, so that a change to tests alone is not skipped as
    # unchanged. Its severity is in config.
    "test_metadata",
    "attached_node",
    "column_name",
)


def encoded(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def encoded_previews(previews: dict[str, ModelPreview]) -> bytes:
    return encoded(
        {
            model: {
                "relation": preview.relation.descriptor,
                "name": preview.relation.name,
                "publication_run": preview.relation.publication_run,
                "synthetic": preview.relation.synthetic,
                "datasets": preview.datasets,
                "rows": preview.rows,
            }
            for model, preview in previews.items()
        }
    )


def hash_inputs(
    context: JobContext,
    sources: Graph,
    manifest: Artifact,
    catalog: Artifact,
    graph: Graph,
    *,
    words_only: bool,
    public_demo: bool = False,
) -> str:
    # Invocation ids, timestamps and catalog table statistics change on every docs
    # generation. Hash the definitions and schemas, not that measurement noise.
    parts = {
        "alert_source_proof": b"2",
        # Bumped when the catalog starts storing the test scopes, again for
        # each test's own scope, and again for each change of the trust rule
        # (model_authority.py TEST_SCOPE_RULE), so a project whose
        # definitions did not change still gets them rewritten. 4: the
        # installed adapter's own macros count as stock, which only widens
        # what rule 2 trusts, so stored rule 2 scopes stay valid; and each
        # relationships test stores the target the manifest resolved
        # (migration 0085), which older rows lack. 5: rule 3, which takes
        # warn_if and error_if only as a comparison with a number. 6: rule
        # 4, ASCII comparisons, an explicit null, and accepted_values values
        # that stay inside their quotes. 7: rule 5, only the kwargs each
        # built-in's macro takes, none holding Jinja or an implicit call.
        # 8: rule 6, a column and a relationships field only as a simple
        # ASCII identifier, and a ref() keyword argument only as a literal.
        # 9: rule 7, every dependency's relation_name plain, and a catalog
        # column only as a simple identifier. 10: rule 8, a quoted relation
        # part only in its adapter's own quotes, every dependency in the
        # tested model's database, and ref()'s v= and version= alike. 11:
        # rule 9, every dependency in the warehouse's own database with its
        # quote state kept, and no scope for a model id two nodes share.
        # 12: rule 10, the adapter's validated unquoted database target and
        # a dollar sign in unquoted relation parts where its dialect allows it.
        "model_test_scope": b"12",
        # Bumped on each change of what a semantic field's policy tags are read
        # from (policy_tags.py _semantic_tags), so an unchanged project gets them
        # rewritten, above all when a change takes more tags than before. 1: the
        # names a select gives, and a dimension without a definition.
        "semantic_tag_rule": b"1",
        "freshness_evidence": b"1",
        # Bumped when every dataset node started naming its uncatalogued_joins,
        # [] for none, so an unchanged project gets the marker the API's
        # filter reach needs rewritten.
        "uncatalogued_joins": b"1",
        # The same for the interval_joins among them, which the plan of a list of
        # rows needs.
        "interval_joins": b"1",
        # And for each of those joins' name and state, which the API's filter
        # reach needs for a metric that switches one.
        "uncatalogued_join_states": b"1",
        # Bumped on each change of what a description gives its node's attributes
        # (semantic.py description_attrs) or its search text (search_text.py), so
        # an unchanged project gets both, and its embeddings, rewritten.
        # 2: a metric gives its Question and Use instead.
        # 3: a link to a metric is a Markdown link.
        "description_text_rule": b"3",
        # 3: each dbt test also stores its description and SQL.
        # 4: a singular test's comment description is kept only with SQL
        # publication.
        "model_sql_publication": encoded(
            [
                4,
                context.project.stack.publish_model_sql,
                context.project.stack.publish_compiled_model_sql,
                public_demo,
            ]
        ),
        "dlt_schemas": encoded(
            {
                "nodes": [asdict(n) for n in sources.nodes.values()],
                "edges": [asdict(e) for e in sources.edges],
            }
        ),
        "manifest": encoded(
            {
                "project": manifest["metadata"]["project_name"],
                "nodes": {
                    id: {key: node[key] for key in MANIFEST_FIELDS if key in node}
                    for id, node in manifest["nodes"].items()
                    if node["resource_type"] in ("model", "test")
                    and node["package_name"] == manifest["metadata"]["project_name"]
                },
                "sources": {
                    id: {
                        key: value
                        for key, value in source.items()
                        if key != "created_at"
                    }
                    for id, source in manifest["sources"].items()
                },
            }
        ),
        "catalog": encoded(
            {
                kind: {
                    id: {key: node[key] for key in ("metadata", "columns")}
                    for id, node in catalog[kind].items()
                }
                for kind in ("nodes", "sources")
            }
        ),
        "search": encoded(
            [
                context.project.stack.search_provider,
                context.project.stack.search_model,
                words_only,
            ]
        ),
        "library_graph": encoded(
            [asdict(n) for n in graph.nodes.values() if n.id.startswith("template:")]
        ),
    }
    root = context.project.root
    policy_tags = root / POLICY_TAGS_FILE
    parts["policy_tags"] = (
        policy_tags.read_bytes()
        if policy_tags.is_file() and not policy_tags.is_symlink()
        else b""
    )
    for folder, suffixes in (("semantic", {".aml", ".html"}), ("terms", {".md"})):
        for path in project_files(root / folder):
            if path.suffix in suffixes or path.name in (
                "_meta.yaml",
                "metric_values.yml",
                "metric_tree.yml",
            ):
                if path.name == "metric_tree.yml":
                    try:
                        content = tree_content(path)
                    except ProjectError:
                        # The reader already counted this refusal as a catalog warning.
                        content = b"invalid metric tree"
                else:
                    content = path.read_bytes()
                parts[path.relative_to(root).as_posix()] = content
    for path in sorted(library_root().glob("*/template.yml")):
        parts[f"library/{path.parent.name}"] = path.read_bytes()
    # The declared labels: their descriptions are search words, and the sync
    # stores them in catalog_label.
    parts["labels"] = encoded([asdict(label) for label in load_labels(root).values()])
    return input_hash(parts)


class Stretches:
    """The job's own work as recorded steps, one after the other. What records a
    step of its own, such as dbt, the embeddings and the quality score, runs
    between two of them or after the last, so the run's steps account for its
    time. One thing is in no step: in a catalog job on its own, the profile and
    the few lookups generate_artifacts makes before it starts dbt."""

    def __init__(self, context: JobContext) -> None:
        self.context = context
        self.name: str | None = None

    def start(self, name: str) -> None:
        self.finish()
        self.name = name
        self.detail: dict[str, object] = {}
        self.started_at, self.tick = datetime.now(UTC), time.monotonic()

    def finish(self, status: str = "passed") -> None:
        if self.name is None:
            return
        name, self.name = self.name, None
        self.context.record_step(
            name,
            "lineage",
            started_at=self.started_at,
            wall_ms=round((time.monotonic() - self.tick) * 1000),
            status=status,
            detail=self.detail,
        )

    def drop(self) -> None:
        self.name = None

    def fail(self, error: Exception) -> None:
        """Records the step the error ended, never in place of the error."""
        if self.name is None:
            return
        # The class alone: a database error can quote a value.
        self.detail = {**self.detail, "cause": type(error).__name__}
        try:
            self.finish("failed")
        except (Exception, LockLost):
            # The caller raises the error, so the job ends all the same. Fixed
            # text only: a database exception can contain credentials.
            print("mbr: catalog_step_not_recorded", file=sys.stderr)


def report_ignored(
    context: JobContext,
    stretches: "Stretches",
    warnings: dict[str, int],
    source_texts: Sequence[str],
    profile_settings: Sequence[str],
) -> None:
    """Says what the catalog left out or shortened: in the job's log, on its
    step and as a count on the sync. `mb check` says the same with the fix: it
    refuses what is left out and warns of what is shortened."""
    found = {"source_texts": source_texts, "profile_settings": profile_settings}
    warnings.update({kind: len(lines) for kind, lines in found.items() if lines})
    # A name from a project file can hold what Postgres refuses in the step.
    lines = [
        UNSTORABLE.sub("\ufffd", context.redact(line))
        for lines in found.values()
        for line in lines
    ]
    for line in lines:
        print(f"mbr: catalog.text_ignored: {line}", file=sys.stderr)
    if lines:
        stretches.detail["ignored"] = lines[:20]


def report_missing(
    context: JobContext, stretches: "Stretches", columns: Sequence[str]
) -> None:
    """Names each source column the YAML tags and its loaded table does not
    have, in the job's log and on its step. The load may have renamed it, and
    its values then stand under a name that carries no tag."""
    lines = [UNSTORABLE.sub("\ufffd", context.redact(name)) for name in columns]
    for line in lines:
        print(
            f"mbr: catalog.tagged_column_missing: {line}: the YAML tags it, and "
            "the loaded table has no such column",
            file=sys.stderr,
        )
    if lines:
        stretches.detail["tagged_columns_missing"] = lines[:20]


def run(context: JobContext) -> None:
    digest = ""
    embedder: Embedder | None = None
    stretches = Stretches(context)
    try:
        stretches.start("read catalog graph")
        # A chain's lineage step already had dbt describe the build now served.
        artifacts = take_artifacts(context)
        if artifacts is None:
            with tempfile.TemporaryDirectory(prefix="mb_catalog_") as directory:
                root = Path(directory).resolve()
                share_directory(root)
                # dbt records a step of its own.
                stretches.drop()
                generate_artifacts(context, root)
                stretches.start("read catalog graph")
                artifacts = read_artifacts(root)
        manifest, catalog = artifacts
        ignored: list[str] = []
        sources = read_sources(
            context.project.root,
            context.warehouse,
            context.project.stack.schedules,
            ignored=ignored,
        )
        transform = read_dbt(
            manifest, catalog, sources, context.warehouse.sql_dialect, KEPT_TRACES
        )
        # The model each served mart relation is, as the lineage step
        # records it: an AML model's table_name names the relation.
        aliases = {
            relation: name for name, relation in mart_relations(manifest).items()
        }
        warnings: dict[str, int] = {}
        ignored += [
            f"{LABELS_FILE}: labels.{name}.{field}: shown shortened, "
            f"{shown} of {written} characters"
            for name, field, shown, written in shortened(
                load_labels(context.project.root)
            )
        ]
        report_ignored(context, stretches, warnings, ignored, transform.ignored)
        folder_readmes = read_model_folders(
            context.project.root / "transform", manifest, warnings
        )
        graph = read_semantic(
            context.project.root,
            transform.graph,
            mart_aliases=aliases,
            warnings=warnings,
        )
        _, blocks = read_semantic_source(context.project.root / "semantic", read_file)
        missing: list[str] = []
        apply_policy_tags(
            graph,
            manifest,
            load_policy_tags(context.project.root),
            blocks,
            warnings=warnings,
            missing=missing,
            catalog=catalog,
            dialect=context.warehouse.sql_dialect,
            # The flags the lineage step wrote before publish, copied for display.
            flags=read_flags(context),
            packages=locked_revisions(context.project.root),
            kept=KEPT_TRACES,
        )
        report_missing(context, stretches, missing)
        graph = read_terms(context.project.root, graph)
        graph = read_reports(context.project.root, graph)
        graph = downstream_datasets(
            read_library(
                context.project.root,
                graph,
                core_checkout=None
                if files("metrics_book.templates").joinpath("library").is_dir()
                else core_checkout(),
            )
        )
        # mb build writes the checked byte-matched sample declaration into
        # both project images. The API additionally requires its runtime lock.
        public_demo = (context.project.root / "access/anonymous.yml").is_file()
        model_scopes = model_dataset_scope(manifest, graph)
        # Test results take the dataset scope a preview would, for every
        # tested model, preview or not.
        model_test_scopes = scopes_of_tested_models(model_scopes, transform.tests)
        # A test also reads every other node it depends on, such as a
        # relationships target, so each test gets the scope of all of them.
        dbt_test_scopes = scopes_of_tests(
            manifest,
            graph,
            model_scopes,
            transform.tests,
            target=dbt_target_database(context.warehouse.dbt_target()),
        )
        physical_scopes = (
            physical_model_dataset_scope(manifest, graph, context.warehouse.sql_dialect)
            if context.project.stack.publish_model_sql
            else {}
        )
        if not holds_run_locks(context.connection, context.run_id, build_only=True):
            raise LockLost("capture model previews")
        stretches.start("read model samples")
        model_previews = collect_model_previews(
            context,
            manifest,
            catalog,
            graph,
            model_scopes,
            synthetic=public_demo,
            detail=stretches.detail,
        )
        demo_profile_bindings = (
            collect_demo_profile_bindings(
                context, manifest, catalog, graph, model_scopes
            )
            if public_demo
            else {}
        )
        # A refused read leaves the samples out and the catalog goes on. It is no
        # failed step: the api names a failed run's first one as why it failed.
        stretches.finish("skipped" if "cause" in stretches.detail else "passed")
        stretches.start("prepare catalog")
        model_sql = model_sql_publication(
            manifest,
            model_scopes,
            physical_scopes,
            context.redact,
            enabled=context.project.stack.publish_model_sql,
            public_demo=public_demo,
            private_compiled=context.project.stack.publish_compiled_model_sql,
        )
        test_sql = test_sql_publication(
            manifest,
            transform.tests,
            graph,
            model_scopes,
            physical_scopes,
            context.warehouse.sql_dialect,
            context.redact,
            enabled=context.project.stack.publish_model_sql,
            public_demo=public_demo,
            private_compiled=context.project.stack.publish_compiled_model_sql,
        )
        manifest_secrets = load_manifest(context.project.root).applying_to(
            context.project.stack
        )
        selected = KEY_NAMES.get(context.project.stack.search_provider)
        names = {secret.name for secret in manifest_secrets.for_container("jobs")}
        environment = (
            {selected: os.environ[selected]}
            if selected is not None and selected in names and selected in os.environ
            else {}
        )
        embedder = load_embedder(context.project.stack, environment)
        digest = hash_inputs(
            context,
            sources,
            manifest,
            catalog,
            graph,
            words_only=embedder is None,
            public_demo=public_demo,
        )
        # A folder's README changes what the models screen shows, not the graph.
        digest = input_hash(
            {
                "catalog": digest.encode(),
                "model_folders": encoded(
                    {path: asdict(each) for path, each in folder_readmes.items()}
                ),
            }
        )
        if model_previews:
            digest = input_hash(
                {
                    "catalog": digest.encode(),
                    "model_previews": encoded_previews(model_previews),
                }
            )
        if demo_profile_bindings:
            digest = input_hash(
                {
                    "catalog": digest.encode(),
                    "demo_profile_bindings": encoded(
                        {
                            model_id: {
                                "relation": binding.relation.descriptor,
                                "datasets": binding.datasets,
                                "publication_run": binding.relation.publication_run,
                            }
                            for model_id, binding in demo_profile_bindings.items()
                        }
                    ),
                }
            )
        freshness = read_freshness(context, graph)
        if freshness:
            digest = input_hash(
                {"catalog": digest.encode(), "freshness": encoded(freshness)}
            )
            for id, evidence in freshness.items():
                node = graph.nodes[id]
                graph.nodes[id] = replace(node, attrs={**node.attrs, **evidence})
        parents = lineage_parents(graph)
        declared_labels = load_labels(context.project.root)
        # A tag policy is read by the services, not searched.
        searches = {
            node.id: NodeSearch(search_text(graph, node, parents, declared_labels))
            for node in graph.nodes.values()
            if node.kind != POLICY_TAG
        }
        if not holds_run_locks(context.connection, context.run_id, build_only=True):
            raise LockLost("embed catalog")
        if embedder is not None:
            embed_changed(context, graph, searches, embedder, stretches)
        if not holds_run_locks(context.connection, context.run_id, build_only=True):
            raise LockLost("replace catalog")
        stretches.start("replace catalog")
        replace_graph(
            context.connection,
            graph,
            run_id=context.run_id,
            git_sha=context.git_sha,
            input_hash=digest,
            embeddings=searches,
            unresolved_columns=transform.unresolved_counts,
            warnings=warnings,
            redact=context.redact,
            model_sql=model_sql,
            test_sql=test_sql,
            model_previews=model_previews,
            demo_profile_bindings=demo_profile_bindings,
            dbt_tests=drop_unpublished_comments(
                transform.tests,
                publishes_sql=context.project.stack.publish_model_sql or public_demo,
            ),
            model_test_scopes=model_test_scopes,
            dbt_test_scopes=dbt_test_scopes,
            labels=tuple(declared_labels.values()),
            folder_readmes=folder_readmes,
        )
        stretches.finish()
        # The quality score reads the load times this catalog just recorded, and
        # records its own step whenever the image has a project to score.
        quality_score.after_run(context)
    except Exception as error:
        stretches.fail(error)
        # replace_graph records its own failures. Earlier failures also need a sync
        # record, without replacing the graph that is still being served.
        try:
            context.connection.execute(
                "insert into catalog_sync "
                "(run_id, git_sha, status, finished_at, counts, input_hash) "
                "select %s, %s, 'failed', now(), %s, %s where not exists "
                "(select 1 from catalog_sync where run_id = %s and status = 'failed')",
                (
                    context.run_id,
                    context.git_sha,
                    Jsonb(
                        {
                            "error": {
                                "class": type(error).__name__,
                                "message": context.redact(str(error)),
                            }
                        }
                    ),
                    digest,
                    context.run_id,
                ),
            )
        except psycopg.Error as recording:
            error.add_note(
                context.redact(f"the failed sync was not recorded: {recording}")
            )
        raise
    finally:
        if isinstance(embedder, OpenAiEmbedder | GeminiEmbedder):
            embedder.client.close()


def embed_changed(
    context: JobContext,
    graph: Graph,
    searches: dict[str, NodeSearch],
    embedder: Embedder,
    stretches: Stretches,
) -> None:
    existing = existing_embeddings(context.connection)
    changed: list[tuple[str, str]] = []
    for id, search in searches.items():
        node = graph.nodes[id]
        if node.kind == "relationship" or node.attrs.get("searchable") is False:
            continue
        digest = hashlib.sha256(
            f"{embedder.provider}\n{embedder.model}\n{search.text}".encode()
        ).hexdigest()
        previous = existing.get(id)
        if previous is not None and previous[:2] == (digest, embedder.model):
            searches[id] = NodeSearch(
                search.text, Embedding(previous[1], digest, previous[2])
            )
        else:
            changed.append((id, digest))
    if not changed:
        return
    stretches.finish()
    started_at, start = datetime.now(UTC), time.monotonic()
    status = "failed"
    try:
        for offset in range(0, len(changed), BATCH_SIZE):
            batch = changed[offset : offset + BATCH_SIZE]
            try:
                result = embedder.embed_with_usage(
                    [searches[id].text for id, _ in batch], "document"
                )
            except EmbeddingError as error:
                record_usage(
                    context.connection,
                    embedder,
                    error.calls,
                    "document",
                    run_id=context.run_id,
                )
                raise
            record_usage(
                context.connection,
                embedder,
                result.calls,
                "document",
                run_id=context.run_id,
            )
            for (id, digest), vector in zip(batch, result.vectors, strict=True):
                searches[id] = NodeSearch(
                    searches[id].text, Embedding(embedder.model, digest, tuple(vector))
                )
        status = "passed"
    finally:
        context.record_step(
            "embed catalog",
            "embed",
            started_at=started_at,
            wall_ms=round((time.monotonic() - start) * 1000),
            status=status,
            rows=len(changed),
            detail={"provider": embedder.provider, "model": embedder.model},
        )
