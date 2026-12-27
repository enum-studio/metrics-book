"""The catalog store, as jobs_rw against the migrated database.

A superuser would hide a missing grant, so every write here is jobs_rw's and
every reader is api_rw's.
"""

import hashlib
import json
import time
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from typing import Any

import psycopg
import pytest
from runner_support import GIT_SHA, quoted_scope
from testkit.postgres import Database

from metrics_book.project.labels import Label
from metrics_book.project.model_folders import FolderReadme
from metrics_book.secrets import redact
from metrics_book_runner import records
from metrics_book_runner.catalog import model_sql, store
from metrics_book_runner.catalog.dbt import DbtTest
from metrics_book_runner.catalog.graph import (
    Edge,
    Graph,
    Node,
    downstream_datasets,
)
from metrics_book_runner.catalog.model_authority import TEST_SCOPE_RULE, TrustedTest
from metrics_book_runner.catalog.model_preview import ModelPreview
from metrics_book_runner.catalog.store import (
    Embedding,
    NodeSearch,
    StoreError,
    existing_embeddings,
    replace_graph,
)
from metrics_book_runner.warehouses.model_preview import (
    DESCRIPTOR_BYTES,
    ModelPreviewRelation,
)

OTHER_SHA = "f" * 40


@pytest.fixture
def connection(database: Database) -> Iterator[psycopg.Connection[Any]]:
    """jobs_rw in autocommit, on a catalog with no nodes or edges."""
    with psycopg.connect(database.url("migrator")) as owner:
        owner.execute(
            "truncate catalog_demo_profile_binding,catalog_model_preview,"
            "catalog_model_sql,catalog_dbt_test_sql,catalog_node,catalog_edge,"
            "catalog_dbt_test,"
            "catalog_model_test_scope,catalog_label,catalog_model_folder"
        )
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as writer:
        yield writer


@pytest.fixture
def run_id(connection: psycopg.Connection[Any]) -> str:
    return records.start_run(
        connection, job="catalog", trigger="manual", git_sha=GIT_SHA
    )


@pytest.fixture
def reader(database: Database) -> Iterator[psycopg.Connection[Any]]:
    with psycopg.connect(database.url("api_rw"), autocommit=True) as api:
        yield api


def graph_of(*metrics: str) -> Graph:
    """A mart, its model and one metric in `sales` per name."""
    graph = Graph()
    graph.add_node(Node("dbt_model:fct_orders", "dbt_model", "mart", "fct_orders"))
    graph.add_node(Node("model:orders", "model", "semantic", "orders"))
    graph.add_edge(Edge("model:orders", "dbt_model:fct_orders", "table", "reads"))
    for name in metrics:
        graph.add_node(
            Node(
                f"metric:sales.{name}",
                "metric",
                "semantic",
                name,
                label=name.title(),
                attrs={"unit": "eur", "terms": [name]},
                dataset="sales",
            )
        )
        graph.add_edge(Edge(f"metric:sales.{name}", "model:orders", "table", "uses"))
    return downstream_datasets(graph)


def snapshot(reader: psycopg.Connection[Any]) -> tuple[list[str], int]:
    """Node ids and the edge count, read in one statement so they share a snapshot."""
    row = reader.execute(
        "select coalesce(array_agg(id order by id), '{}'), "
        "(select count(*) from catalog_edge) from catalog_node"
    ).fetchone()
    assert row is not None
    return row[0], row[1]


def syncs(reader: psycopg.Connection[Any]) -> list[tuple[str, str | None]]:
    return reader.execute(
        "select status, input_hash from catalog_sync order by started_at"
    ).fetchall()


def sync(
    connection: psycopg.Connection[Any],
    graph: Graph,
    run_id: str,
    *,
    hash: str = "a" * 64,
    git_sha: str = GIT_SHA,
    embeddings: dict[str, NodeSearch] | None = None,
    redact: Callable[[str], str] = lambda text: text,
) -> store.SyncResult:
    return replace_graph(
        connection,
        graph,
        run_id=run_id,
        git_sha=git_sha,
        input_hash=hash,
        embeddings=embeddings or {},
        unresolved_columns={},
        warnings={},
        redact=redact,
    )


def test_a_sync_stores_the_graph_and_records_it(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    result = replace_graph(
        connection,
        graph_of("net", "gross"),
        run_id=run_id,
        git_sha=GIT_SHA,
        input_hash="a" * 64,
        embeddings={},
        unresolved_columns={},
        warnings={"metric_values": 3},
        redact=str,
    )

    assert result.status == "passed"
    assert snapshot(reader) == (
        [
            "dbt_model:fct_orders",
            "metric:sales.gross",
            "metric:sales.net",
            "model:orders",
        ],
        3,
    )
    row = reader.execute(
        "select run_id::text, git_sha, status, input_hash, counts, "
        "finished_at is not null from catalog_sync where id = %s",
        (result.sync_id,),
    ).fetchone()
    assert row == (
        run_id,
        GIT_SHA,
        "passed",
        "a" * 64,
        {
            "nodes": {"dbt_model": 1, "model": 1, "metric": 2},
            "edges": {"reads": 1, "uses": 2},
            "dbt_tests": {},
            "unresolved_columns": {},
            "warnings": {"metric_values": 3},
        },
        True,
    )
    assert result.counts == row[4]
    metric = reader.execute(
        "select label, attrs, dataset, datasets from catalog_node where id = %s",
        ("metric:sales.net",),
    ).fetchone()
    assert metric == ("Net", {"unit": "eur", "terms": ["net"]}, "sales", ["sales"])

    skipped = replace_graph(
        connection,
        graph_of("net", "gross"),
        run_id=run_id,
        git_sha=GIT_SHA,
        input_hash="a" * 64,
        embeddings={},
        unresolved_columns={},
        warnings={"metric_values": 3},
        redact=lambda text: text,
    )
    assert skipped.status == "skipped"
    assert skipped.counts == {"warnings": {"metric_values": 3}}
    assert reader.execute(
        "select counts from catalog_sync where id = %s", (skipped.sync_id,)
    ).fetchone() == (skipped.counts,)


def test_the_largest_descriptor_of_a_preview_is_stored(
    connection: psycopg.Connection[Any], run_id: str
) -> None:
    """A row the database refuses would take the whole sync with it."""

    def relation(views: int, name: str = "") -> ModelPreviewRelation:
        behind = {f"staging.stg_{n:03d}": "0" * 64 for n in range(views)}
        behind[f"staging.{name}"] = ""
        return ModelPreviewRelation(
            "fct_orders",
            "marts",
            "fct_orders",
            ("id",),
            run_id,
            True,
            True,
            views=behind,
        )

    def size(each: ModelPreviewRelation) -> int:
        return len(json.dumps(each.descriptor))

    largest = relation(40, "x" * (DESCRIPTOR_BYTES - size(relation(40))))
    assert size(largest) == DESCRIPTOR_BYTES
    replace_graph(
        connection,
        graph_of(),
        run_id=run_id,
        git_sha=GIT_SHA,
        input_hash="a" * 64,
        embeddings={},
        unresolved_columns={},
        warnings={},
        redact=lambda text: text,
        model_previews={
            "dbt_model:fct_orders": ModelPreview(largest, ("sales",), [["1"]])
        },
    )
    stored = connection.execute(
        "select octet_length(relation::text) from catalog_model_preview"
    ).fetchone()
    assert stored == (DESCRIPTOR_BYTES,)


def test_the_database_sets_synced_at(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    sync(connection, graph_of("net"), run_id)
    late = reader.execute(
        "select count(*) from catalog_node n, catalog_sync s "
        "where n.synced_at < s.started_at"
    ).fetchone()
    assert late == (0,)


def test_a_sync_replaces_every_node_and_edge(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    sync(connection, graph_of("net", "gross"), run_id)
    sync(connection, graph_of("refunds"), run_id, hash="b" * 64)

    assert snapshot(reader) == (
        ["dbt_model:fct_orders", "metric:sales.refunds", "model:orders"],
        2,
    )
    assert [status for status, _ in syncs(reader)] == ["passed", "passed"]


def test_an_equal_hash_and_sha_skip_and_leave_the_graph(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    sync(connection, graph_of("net"), run_id)
    before = snapshot(reader)
    result = sync(connection, graph_of("other"), run_id)

    assert result.status == "skipped"
    assert snapshot(reader) == before
    assert syncs(reader) == [("passed", "a" * 64), ("skipped", "a" * 64)]
    finished = reader.execute(
        "select count(*) from catalog_sync where finished_at is null"
    ).fetchone()
    assert finished == (0,)


@pytest.mark.parametrize(
    ("hash", "git_sha"), [("b" * 64, GIT_SHA), ("a" * 64, OTHER_SHA)]
)
def test_a_changed_hash_or_sha_does_not_skip(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    hash: str,
    git_sha: str,
) -> None:
    sync(connection, graph_of("net"), run_id)
    result = sync(connection, graph_of("other"), run_id, hash=hash, git_sha=git_sha)

    assert result.status == "passed"
    assert "metric:sales.other" in snapshot(reader)[0]


def test_a_skip_compares_with_the_last_passed_sync_not_the_last_sync(
    connection: psycopg.Connection[Any],
    run_id: str,
) -> None:
    sync(connection, graph_of("net"), run_id)
    assert sync(connection, graph_of("net"), run_id).status == "skipped"
    sync(connection, graph_of("gross"), run_id, hash="b" * 64)
    assert sync(connection, graph_of("net"), run_id).status == "passed"


def wait_until_a_writer_waits(database: Database) -> None:
    with psycopg.connect(database.url("migrator"), autocommit=True) as watcher:
        for _ in range(200):
            waiting = watcher.execute(
                "select count(*) from pg_locks where not granted"
            ).fetchone()
            assert waiting is not None
            if waiting[0]:
                return
            time.sleep(0.05)
    raise AssertionError("the sync never waited for the lock the test holds")


def hold_edges_while_syncing(
    database: Database,
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    graph: Graph,
) -> tuple[tuple[list[str], int], list[Any]]:
    """What a reader sees while a sync waits mid-transaction, and who waits."""
    with psycopg.connect(database.url("migrator")) as holder:
        holder.execute("lock table catalog_edge in share row exclusive mode")
        with ThreadPoolExecutor(max_workers=1) as pool:
            running = pool.submit(sync, connection, graph, run_id, hash="b" * 64)
            try:
                wait_until_a_writer_waits(database)
                during = snapshot(reader)
                visible_syncs = syncs(reader)
            finally:
                holder.rollback()
            running.result(timeout=30)
    return during, visible_syncs


def test_a_reader_sees_the_old_graph_while_a_sync_deletes(
    database: Database,
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    # The edge delete a node delete cascades to waits for the held lock, so the
    # sync is stopped after it has started deleting.
    sync(connection, graph_of("net", "gross"), run_id)
    old = snapshot(reader)

    during, visible_syncs = hold_edges_while_syncing(
        database, connection, reader, run_id, graph_of("refunds")
    )

    assert during == old
    assert visible_syncs == [("passed", "a" * 64)]
    assert snapshot(reader) == (
        ["dbt_model:fct_orders", "metric:sales.refunds", "model:orders"],
        2,
    )


def test_a_reader_sees_no_new_node_while_a_sync_inserts_edges(
    database: Database,
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    # With nothing to delete, the sync has inserted every node by the time it
    # waits for the first edge.
    during, visible_syncs = hold_edges_while_syncing(
        database, connection, reader, run_id, graph_of("refunds")
    )

    assert during == ([], 0)
    assert visible_syncs == []
    assert snapshot(reader)[1] == 2


def vector(seed: int) -> tuple[float, ...]:
    # Multiples of 1/8 are exact in the float4 the column stores.
    return tuple(((index + seed) % 8) / 8 for index in range(1536))


def embedding_for(text: str, seed: int = 0) -> Embedding:
    return Embedding(
        model="text-embedding-3-large",
        hash=hashlib.sha256(
            f"openai|text-embedding-3-large|{text}".encode()
        ).hexdigest(),
        vector=vector(seed),
    )


def test_search_text_and_embeddings_are_stored_and_read_back(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    embedded = embedding_for("Net sales", seed=1)
    sync(
        connection,
        graph_of("net", "gross"),
        run_id,
        embeddings={
            "metric:sales.net": NodeSearch("Net sales", embedded),
            "metric:sales.gross": NodeSearch("Gross sales"),
        },
    )

    rows = {
        id: tuple(values)
        for id, *values in reader.execute(
            "select id, search_text, embedding_hash, embedding_model, "
            "embedding is not null from catalog_node where search_text is not null"
        ).fetchall()
    }
    assert rows == {
        "metric:sales.net": (
            "Net sales",
            embedded.hash,
            "text-embedding-3-large",
            True,
        ),
        "metric:sales.gross": ("Gross sales", None, None, False),
    }
    assert existing_embeddings(connection) == {
        "metric:sales.net": (embedded.hash, embedded.model, embedded.vector)
    }


def test_an_unchanged_text_keeps_its_vector_through_the_next_sync(
    connection: psycopg.Connection[Any],
    run_id: str,
) -> None:
    kept = embedding_for("Net sales", seed=3)
    sync(
        connection,
        graph_of("net"),
        run_id,
        embeddings={"metric:sales.net": NodeSearch("Net sales", kept)},
    )

    previous = existing_embeddings(connection)
    reused = {
        id: NodeSearch("Net sales", Embedding(model, hash, vector))
        for id, (hash, model, vector) in previous.items()
    }
    sync(connection, graph_of("net", "gross"), run_id, hash="b" * 64, embeddings=reused)

    assert existing_embeddings(connection) == previous


def test_an_embedding_for_a_node_that_is_not_in_the_graph_is_refused(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    with pytest.raises(StoreError, match=r"metric:sales\.typo.*not in the graph"):
        sync(
            connection,
            graph_of("net"),
            run_id,
            embeddings={"metric:sales.typo": NodeSearch("Typo")},
        )
    assert snapshot(reader) == ([], 0)
    assert syncs(reader) == [("failed", "a" * 64)]


def test_a_graph_the_database_refuses_leaves_the_old_graph_and_a_failed_record(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    sync(connection, graph_of("net"), run_id)
    before = snapshot(reader)
    # The graph does not check the dataset rule; the database does.
    broken = Graph()
    # A good node first, so the refusal comes after a row was already inserted.
    broken.add_node(Node("dbt_model:other", "dbt_model", "mart", "other"))
    broken.add_node(
        Node("metric:sales.net", "metric", "semantic", "net", dataset="sales")
    )

    with pytest.raises(StoreError, match="catalog_node_dataset_in_datasets_check"):
        sync(connection, broken, run_id, hash="b" * 64)

    assert snapshot(reader) == before
    assert syncs(reader) == [("passed", "a" * 64), ("failed", "b" * 64)]
    failed = reader.execute(
        "select run_id::text, git_sha, finished_at is not null, counts "
        "from catalog_sync where status = 'failed'"
    ).fetchone()
    assert failed is not None
    assert failed[:3] == (run_id, GIT_SHA, True)
    assert failed[3]["error"]["class"] == "StoreError"
    assert "catalog_node_dataset_in_datasets_check" in failed[3]["error"]["message"]


def dbt_test(id: str, severity: str = "error") -> DbtTest:
    return DbtTest(
        id=f"test.proj.{id}",
        model_id="dbt_model:fct_orders",
        column_name="order_id",
        test_name="not_null",
        namespace=None,
        kind="generic",
        severity=severity,
        arguments={},
    )


def test_the_dbt_tests_are_replaced_with_the_graph_or_not_at_all(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    def tests() -> list[tuple[str, str]]:
        return reader.execute(
            "select id, severity from catalog_dbt_test order by id"
        ).fetchall()

    def sync_tests(hash: str, *found: DbtTest) -> store.SyncResult:
        return replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=str,
            dbt_tests=found,
        )

    sync_tests("a" * 64, dbt_test("a"), dbt_test("b", "warn"))
    result = sync_tests("b" * 64, dbt_test("c"))
    assert tests() == [("test.proj.c", "error")]
    assert result.counts["dbt_tests"] == {"generic": 1}

    # The database refuses a severity dbt does not have, after the graph and
    # the first test were written; all of it rolls back.
    with pytest.raises(StoreError, match="catalog_dbt_test_severity_check"):
        sync_tests("c" * 64, dbt_test("d"), dbt_test("e", "fatal"))

    assert tests() == [("test.proj.c", "error")]
    assert [status for status, _ in syncs(reader)] == ["passed", "passed", "failed"]


def test_the_test_scopes_are_bound_to_their_sync_and_replaced_with_the_graph(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    """The api trusts a model's test scope only from the current sync, so
    each scope names the sync that wrote it and leaves with its graph."""

    def scopes() -> list[tuple[str, str, list[str]]]:
        return reader.execute(
            "select model_id, sync_id::text, datasets "
            "from catalog_model_test_scope order by model_id"
        ).fetchall()

    def sync_scopes(hash: str, scope: dict[str, tuple[str, ...]]) -> store.SyncResult:
        return replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=str,
            dbt_tests=[dbt_test("a")],
            model_test_scopes=scope,
        )

    first = sync_scopes("a" * 64, {"dbt_model:fct_orders": ("eu", "sales")})
    assert scopes() == [("dbt_model:fct_orders", first.sync_id, ["eu", "sales"])]
    second = sync_scopes("b" * 64, {"dbt_model:fct_orders": ("finance", "sales")})
    assert scopes() == [("dbt_model:fct_orders", second.sync_id, ["finance", "sales"])]
    # A skipped sync keeps the passed one's scopes, still bound to it.
    assert sync_scopes("b" * 64, {}).status == "skipped"
    assert scopes() == [("dbt_model:fct_orders", second.sync_id, ["finance", "sales"])]
    # The database refuses an empty scope; the graph and its scopes roll back.
    with pytest.raises(StoreError, match="catalog_model_test_scope_datasets_check"):
        sync_scopes("c" * 64, {"dbt_model:fct_orders": ()})
    assert scopes() == [("dbt_model:fct_orders", second.sync_id, ["finance", "sales"])]
    # A model without a computed scope has no row.
    sync_scopes("d" * 64, {})
    assert scopes() == []
    # The widest scope scopes_of_tested_models keeps is one the table holds,
    # and one dataset more is refused (test_model_sql.py leaves it out).
    widest = tuple(f"{index:03}{'x' * 57}" for index in range(128))
    sync_scopes("e" * 64, {"dbt_model:fct_orders": widest})
    assert [datasets for _, _, datasets in scopes()] == [list(widest)]
    with pytest.raises(StoreError, match="catalog_model_test_scope_datasets_check"):
        sync_scopes("f" * 64, {"dbt_model:fct_orders": (*widest, "one_more")})
    # The python measure is the database's: quoted names at 8192 bytes are
    # held, and one byte more is refused.
    exact = quoted_scope(8192)
    sync_scopes("1" * 64, {"dbt_model:fct_orders": exact})
    assert [datasets for _, _, datasets in scopes()] == [list(exact)]
    with pytest.raises(StoreError, match="catalog_model_test_scope_datasets_check"):
        sync_scopes("2" * 64, {"dbt_model:fct_orders": quoted_scope(8193)})


def test_each_test_keeps_the_scope_of_its_dependencies_with_the_graph(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    """A relationships test also reads its target, so each trusted test
    stores its own scope (model_authority.py scopes_of_tests), with the
    column its macro reads and the rule that trusted it. Any other test
    stores none of them; the database refuses a scope it would refuse for a
    model, and a scope without its rule."""

    def stored() -> list[tuple[str, list[str] | None]]:
        return reader.execute(
            "select id, datasets from catalog_dbt_test order by id"
        ).fetchall()

    def sync(hash: str, datasets: dict[str, tuple[str, ...]]) -> store.SyncResult:
        scopes = {id: TrustedTest(scope, "order_id") for id, scope in datasets.items()}
        return replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=str,
            dbt_tests=[dbt_test("a"), dbt_test("b")],
            model_test_scopes={"dbt_model:fct_orders": ("sales",)},
            dbt_test_scopes=scopes,
        )

    sync("a" * 64, {"test.proj.a": ("crm", "sales")})
    assert stored() == [("test.proj.a", ["crm", "sales"]), ("test.proj.b", None)]
    assert reader.execute(
        "select id, effective_column, scope_rule from catalog_dbt_test order by id"
    ).fetchall() == [
        ("test.proj.a", "order_id", TEST_SCOPE_RULE),
        ("test.proj.b", None, None),
    ]
    # A scope without the rule that wrote it, or a column without a scope,
    # is refused.
    for datasets, column, rule in (
        (["sales"], "order_id", None),
        (None, "order_id", None),
        (None, None, TEST_SCOPE_RULE),
        (["sales"], "order_id", 0),
    ):
        with (
            pytest.raises(
                psycopg.errors.CheckViolation, match="catalog_dbt_test_scope_rule_check"
            ),
            connection.transaction(),
        ):
            connection.execute(
                "insert into catalog_dbt_test (id, model_id, test_name, kind, "
                "severity, datasets, effective_column, scope_rule) values "
                "('test.proj.c', 'dbt_model:fct_orders', 'not_null', 'generic', "
                "'error', %s, %s, %s)",
                (datasets, column, rule),
            )
    with pytest.raises(StoreError, match="catalog_dbt_test_datasets_check"):
        sync("b" * 64, {"test.proj.a": ()})
    with pytest.raises(StoreError, match="catalog_dbt_test_datasets_check"):
        sync("c" * 64, {"test.proj.a": quoted_scope(8193)})
    assert stored() == [("test.proj.a", ["crm", "sales"]), ("test.proj.b", None)]
    exact = quoted_scope(8192)
    sync("d" * 64, {"test.proj.b": exact})
    assert stored() == [("test.proj.a", None), ("test.proj.b", list(exact))]


def test_a_relationships_target_is_stored_as_the_manifest_resolved_it(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    """The target link is the reader's resolution (dbt.py
    _relationship_target), stored beside the test; the database refuses
    half a target, and a target on any test but relationships."""
    resolved = replace(
        dbt_test("a"),
        test_name="relationships",
        arguments={"to": "stg_orders", "field": "order_id"},
        target_model="stg_orders",
        target_column="order_id",
    )
    literal = replace(
        dbt_test("b"),
        test_name="relationships",
        arguments={"to": "stg_orders", "field": "order_id"},
    )
    replace_graph(
        connection,
        graph_of("net"),
        run_id=run_id,
        git_sha=GIT_SHA,
        input_hash="a" * 64,
        embeddings={},
        unresolved_columns={},
        warnings={},
        redact=str,
        dbt_tests=[resolved, literal],
    )
    assert reader.execute(
        "select id, target_model, target_column from catalog_dbt_test order by id"
    ).fetchall() == [
        ("test.proj.a", "stg_orders", "order_id"),
        ("test.proj.b", None, None),
    ]
    for test_name, model, column in (
        ("relationships", "stg_orders", None),
        ("relationships", None, "order_id"),
        ("not_null", "stg_orders", "order_id"),
    ):
        with (
            pytest.raises(
                psycopg.errors.CheckViolation, match="catalog_dbt_test_target_check"
            ),
            connection.transaction(),
        ):
            connection.execute(
                "insert into catalog_dbt_test (id, model_id, test_name, kind, "
                "severity, target_model, target_column) values "
                "('test.proj.c', 'dbt_model:fct_orders', %s, 'generic', "
                "'error', %s, %s)",
                (test_name, model, column),
            )


def test_a_tests_description_and_sql_are_stored_with_it(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    """A description is redacted, then cut to the column's 2000 characters,
    so no start of a secret is left at the cut. A test's SQL is stored only
    for a test the sync writes, and leaves with it."""
    secret = "s3cr3t-value"
    tests = [
        replace(dbt_test("a"), description=f"Checks {secret} rows."),
        replace(dbt_test("b"), description="x" * 1995 + secret + " tail"),
        dbt_test("c"),
        replace(dbt_test("d"), description="x" * 1999),
        replace(dbt_test("e"), description="x" * 2000),
        replace(dbt_test("f"), description="x" * 2001),
        replace(dbt_test("g"), description="word " * 200_000),
    ]
    sql = model_sql.TestSql("select 1", None, ("sales",), False, False)

    def sync_tests(
        hash: str, found: list[DbtTest], published: dict[str, model_sql.TestSql]
    ) -> store.SyncResult:
        return replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=lambda text: redact(text, [secret]),
            dbt_tests=found,
            test_sql=published,
        )

    def stored_sql() -> list[tuple[object, ...]]:
        return reader.execute(
            "select test_id, git_sha, required_datasets, public_demo, "
            "compiled_reviewed, raw_code, compiled_code "
            "from catalog_dbt_test_sql order by test_id"
        ).fetchall()

    sync_tests("a" * 64, tests, {"test.proj.a": sql, "test.proj.gone": sql})
    assert reader.execute(
        "select id, description from catalog_dbt_test order by id"
    ).fetchall() == [
        ("test.proj.a", "Checks [redacted] rows."),
        ("test.proj.b", "x" * 1995 + "[red…"),
        ("test.proj.c", None),
        ("test.proj.d", "x" * 1999),
        ("test.proj.e", "x" * 2000),
        ("test.proj.f", "x" * 1999 + "…"),
        ("test.proj.g", "word " * 399 + "word…"),
    ]
    assert stored_sql() == [
        ("test.proj.a", GIT_SHA, ["sales"], False, False, "select 1", None)
    ]
    # Compiled SQL nobody reviewed is refused, and the graph rolls back.
    unreviewed = model_sql.TestSql("select 1", "select 1", ("sales",), False, False)
    with pytest.raises(StoreError, match="test source publication"):
        sync_tests("b" * 64, tests, {"test.proj.a": unreviewed})
    assert len(stored_sql()) == 1
    sync_tests("c" * 64, tests[1:], {})
    assert stored_sql() == []


def test_a_failed_sync_does_not_stop_the_next_one_from_running(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    with pytest.raises(StoreError):
        sync(
            connection,
            graph_of("net"),
            run_id,
            embeddings={"metric:sales.typo": NodeSearch("Typo")},
        )
    # The same hash and sha as the failed one: only a passed sync may skip.
    assert sync(connection, graph_of("net"), run_id).status == "passed"
    assert [status for status, _ in syncs(reader)] == ["failed", "passed"]


def test_a_failed_record_does_not_hold_a_secret_the_error_named(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    secret = "planted-secret-for-the-redaction-test"
    with pytest.raises(StoreError, match=secret):
        sync(
            connection,
            graph_of("net"),
            run_id,
            embeddings={f"metric:sales.{secret}": NodeSearch("Typo")},
            redact=lambda text: redact(text, {secret}),
        )

    row = reader.execute("select counts::text from catalog_sync").fetchone()
    assert row is not None
    assert secret not in row[0]
    assert "not in the graph" in row[0]


def test_a_failed_record_that_cannot_be_written_raises_the_original_error(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
) -> None:
    # No such run: the sync's own insert is refused, and so is the record of it.
    missing_run = "00000000-0000-0000-0000-000000000000"
    with pytest.raises(StoreError, match="catalog_sync_run_id_run_id_fk") as raised:
        sync(connection, graph_of("net"), missing_run)

    assert "was not recorded" in "".join(raised.value.__notes__)
    assert syncs(reader) == []


POLICY: dict[str, object] = {
    "name": "pii",
    "description": "Identifies a person.",
    "applies_when": "Where the value enters the project.",
    "examples": ["email"],
    "not_examples": [],
    "owner": None,
    "mask": "sha256",
    "aggregates": "count_only",
}


def policy_graph(attrs: dict[str, object], datasets: tuple[str, ...] = ()) -> Graph:
    graph = graph_of("net")
    graph.add_node(
        Node(
            "policy_tag:pii",
            "policy_tag",
            "semantic",
            "pii",
            attrs=attrs,
            datasets=datasets,
        )
    )
    return graph


@pytest.mark.parametrize(
    "attrs",
    [
        POLICY,
        {**POLICY, "mask": "null"},
        {**POLICY, "mask": "round", "round_step": 10000},
        {**POLICY, "mask": "deny", "aggregates": "deny"},
        {**POLICY, "mask": "year", "aggregates": "allowed"},
    ],
)
def test_a_policy_tag_is_stored_with_the_graph_and_read_back(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    attrs: dict[str, object],
) -> None:
    sync(connection, policy_graph(attrs), run_id)

    assert reader.execute(
        "select attrs from catalog_node where kind = 'policy_tag'"
    ).fetchall() == [(attrs,)]


@pytest.mark.parametrize(
    "attrs",
    [
        {**POLICY, "mask": "rot13"},
        # A missing key reads as null, which a check alone would let pass.
        *(
            {name: value for name, value in POLICY.items() if name != key}
            for key in ("mask", "aggregates", "name", "description", "examples")
        ),
        {**POLICY, "aggregates": "sometimes"},
        {**POLICY, "name": "other"},
        {**POLICY, "examples": "email"},
        # The names phase 1 used before the masks were renamed.
        {**POLICY, "mask": "hash"},
        {**POLICY, "aggregates": "masked"},
        # The null mask is named; a JSON null is no mask at all.
        {**POLICY, "mask": None},
        {**POLICY, "mask": {"round": {"step": 10}}},
        {**POLICY, "mask": "round"},
        {**POLICY, "mask": "round", "round_step": 0},
        {**POLICY, "mask": "round", "round_step": -5},
        {**POLICY, "mask": "round", "round_step": 2.5},
        {**POLICY, "mask": "round", "round_step": "10"},
        {**POLICY, "round_step": 10},
        {**POLICY, "mask": "deny", "aggregates": "allowed"},
        {**POLICY, "mask": "deny", "aggregates": "count_only"},
    ],
)
def test_the_database_refuses_a_policy_tag_masking_cannot_apply(
    connection: psycopg.Connection[Any], run_id: str, attrs: dict[str, object]
) -> None:
    with pytest.raises(StoreError, match="catalog_node_policy_tag_check"):
        sync(connection, policy_graph(attrs), run_id)


def test_the_database_refuses_a_policy_tag_a_dataset_can_see(
    connection: psycopg.Connection[Any], run_id: str
) -> None:
    with pytest.raises(StoreError, match="catalog_node_policy_tag_check"):
        sync(connection, policy_graph(POLICY, datasets=("sales",)), run_id)


def tagged_graph(attrs: Mapping[str, object]) -> Graph:
    graph = graph_of("net")
    node = graph.nodes["metric:sales.net"]
    graph.nodes[node.id] = replace(node, attrs={**node.attrs, **attrs})
    return graph


def test_a_node_keeps_valid_tag_names_the_project_does_not_declare(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    tags = {
        "policy_tags": ["pii", "not_declared_9"],
        "policy_tags_unfit": ["pii"],
        "measure_policy_tags": {"total": ["pii"], "Count": []},
        "measure_policy_tags_unfit": {"total": ["pii"]},
        "measure_policy_tags_own": {"total": [], "Count": ["pii"]},
        "policy_tags_own": ["not_declared_9"],
        "declassified": {"pii": "Only a count reaches the mart."},
    }

    sync(connection, tagged_graph(tags), run_id)

    row = reader.execute(
        "select attrs->'policy_tags', attrs->'policy_tags_unfit',"
        " attrs->'measure_policy_tags', attrs->'measure_policy_tags_unfit',"
        " attrs->'measure_policy_tags_own', attrs->'policy_tags_own',"
        " attrs->'declassified' from catalog_node where id = 'metric:sales.net'"
    ).fetchone()
    assert row == tuple(tags.values())


@pytest.mark.parametrize(
    "attrs",
    [
        {"policy_tags": "pii"},
        {"policy_tags": None},
        {"policy_tags": {"pii": True}},
        {"policy_tags": ["PII"]},
        {"policy_tags": ["pii", ""]},
        {"policy_tags": ["pii", 1]},
        {"policy_tags": ["pii", None]},
        {"policy_tags": [["pii"]]},
        {"policy_tags": ["9pii"]},
        {"policy_tags": ["p" * 64]},
        {"policy_tags": ["pii\n"]},
        {"policy_tags": ["pii"], "policy_tags_unfit": ["Pii"]},
        {"policy_tags": ["pii"], "policy_tags_unfit": "pii"},
        {"measure_policy_tags": ["pii"]},
        {"measure_policy_tags": {"total": "pii"}},
        {"measure_policy_tags": {"total": ["PII"]}},
        {"measure_policy_tags": {"total": ["pii"], "count": [None]}},
        {"measure_policy_tags": {"total": None}},
        {"measure_policy_tags_unfit": {"total": ["9pii"]}},
        {"measure_policy_tags_unfit": ["pii"]},
        {"measure_policy_tags_own": ["pii"]},
        {"measure_policy_tags_own": {"total": ["Pii"]}},
        {"measure_policy_tags_own": {"total": None}},
        {"policy_tags_own": "pii"},
        {"policy_tags_own": ["pii", None]},
        {"declassified": {"PII": "an aggregate"}},
        {"declassified": {"pii\n": "an aggregate"}},
        {"declassified": ["pii"]},
        {"declassified": None},
    ],
)
def test_the_database_refuses_policy_tags_that_are_not_tag_names(
    connection: psycopg.Connection[Any], run_id: str, attrs: dict[str, object]
) -> None:
    with pytest.raises(StoreError, match="catalog_node_policy_tags_check"):
        sync(connection, tagged_graph(attrs), run_id)


@pytest.mark.parametrize("length", [499, 500, 501, 1_000_000])
def test_a_labels_long_texts_are_redacted_and_cut_before_the_insert(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    length: int,
) -> None:
    secret = "s3cr3t-value"
    long = "x" * length
    after_secret = f"Uses {secret} " + "word " * 200
    label = Label("shopify", long, after_secret, None, None)

    replace_graph(
        connection,
        graph_of("net"),
        run_id=run_id,
        git_sha=GIT_SHA,
        input_hash="a" * 64,
        embeddings={},
        unresolved_columns={},
        warnings={},
        redact=lambda text: redact(text, [secret]),
        labels=(label,),
    )

    ((description, applies_when),) = reader.execute(
        "select description, applies_when from catalog_label"
    ).fetchall()
    assert description == (long if length <= 500 else "x" * 499 + "…")
    assert applies_when.startswith("Uses [redacted] word")
    assert len(applies_when) <= 500 and applies_when.endswith("word…")


def test_a_sync_replaces_the_declared_labels(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    shopify = Label("shopify", "Shopify data.", "Label Shopify work.", "green", None)
    sales = Label("sales", "Sales.", "Label sales work.", None, "ecommerce@1")

    def labelled(*labels: Label, hash: str) -> None:
        replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=lambda text: text,
            labels=labels,
        )

    labelled(shopify, sales, hash="a" * 64)
    assert reader.execute(
        "select name, description, applies_when, color, template "
        "from catalog_label order by name"
    ).fetchall() == [
        ("sales", "Sales.", "Label sales work.", None, "ecommerce@1"),
        ("shopify", "Shopify data.", "Label Shopify work.", "green", None),
    ]
    labelled(shopify, hash="b" * 64)
    assert reader.execute("select name from catalog_label").fetchall() == [("shopify",)]


def test_a_sync_replaces_the_model_folder_readmes(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
) -> None:
    def described(readmes: dict[str, FolderReadme], hash: str) -> None:
        replace_graph(
            connection,
            graph_of("net"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash=hash,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=lambda text: text,
            folder_readmes=readmes,
        )

    staging = FolderReadme("# staging\n\nOne model per table.", "One model per table.")
    marts = FolderReadme("# marts", None)
    described({"models/staging": staging, "models/marts": marts}, "a" * 64)
    assert reader.execute(
        "select path, readme, summary from catalog_model_folder order by path"
    ).fetchall() == [
        ("models/marts", "# marts", None),
        ("models/staging", "# staging\n\nOne model per table.", "One model per table."),
    ]
    described({"models/staging": staging}, "b" * 64)
    assert reader.execute("select path from catalog_model_folder").fetchall() == [
        ("models/staging",)
    ]


@pytest.mark.parametrize(
    ("path", "readme"),
    [
        ("/models", FolderReadme("text", None)),
        ("models/../secrets", FolderReadme("text", None)),
        ("models/staging", FolderReadme("", None)),
        ("models/staging", FolderReadme("a" * 32769, None)),
        ("models/staging", FolderReadme("text", "")),
        ("models/staging", FolderReadme("text", "a" * 301)),
    ],
)
def test_the_database_refuses_a_malformed_folder_readme_and_keeps_the_old_graph(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    path: str,
    readme: FolderReadme,
) -> None:
    sync(connection, graph_of("net"), run_id)
    with pytest.raises(StoreError, match="catalog_model_folder"):
        replace_graph(
            connection,
            graph_of("gross"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash="b" * 64,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=lambda text: text,
            folder_readmes={path: readme},
        )
    assert snapshot(reader)[0] == [
        "dbt_model:fct_orders",
        "metric:sales.net",
        "model:orders",
    ]


@pytest.mark.parametrize(
    "label",
    [
        Label("Shopify", "d", "a", None, None),
        Label("shopify", "", "a", None, None),
        Label("shopify", "d", "a", "purple", None),
        Label("shopify", "d", "a", None, "ecommerce"),
    ],
)
def test_the_database_refuses_a_malformed_label_and_keeps_the_old_graph(
    connection: psycopg.Connection[Any],
    reader: psycopg.Connection[Any],
    run_id: str,
    label: Label,
) -> None:
    sync(connection, graph_of("net"), run_id)
    with pytest.raises(StoreError, match="catalog_label"):
        replace_graph(
            connection,
            graph_of("gross"),
            run_id=run_id,
            git_sha=GIT_SHA,
            input_hash="b" * 64,
            embeddings={},
            unresolved_columns={},
            warnings={},
            redact=lambda text: text,
            labels=(label,),
        )
    assert snapshot(reader)[0] == [
        "dbt_model:fct_orders",
        "metric:sales.net",
        "model:orders",
    ]
