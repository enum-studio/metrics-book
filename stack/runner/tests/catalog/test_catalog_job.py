import json
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fake_embedder import FakeEmbedder
from jobs.jobs_support import Runs, steps

from metrics_book_runner.catalog.embed import (
    Call,
    Embedded,
    EmbeddingError,
    Purpose,
    load_embedder,
)
from metrics_book_runner.catalog.graph import Edge, Graph, Node, downstream_datasets
from metrics_book_runner.catalog.library import read_library
from metrics_book_runner.catalog.search_text import search_text
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import catalog

# The job's steps in order: the embed step joins them before the last one.
READ = ["dbt docs generate", "read catalog graph", "read model samples"]
PREPARED = [*READ, "prepare catalog"]
WORDS_ONLY = [*PREPARED, "replace catalog"]


class CountingEmbedder(FakeEmbedder):
    model = "text-embedding-3-large"

    def __init__(self) -> None:
        self.batches: list[list[str]] = []
        self.failing = False

    def embed_with_usage(self, texts: list[str], purpose: Purpose) -> Embedded:
        self.batches.append(texts)
        if self.failing:
            error = EmbeddingError("openai: HTTP 503")
            error.calls = (Call(11, False, 7),)
            raise error
        result = super().embed_with_usage(texts, purpose)
        return replace(result, calls=(Call(result.tokens, False, 7),))


@pytest.fixture
def built(built_runs: Runs, monkeypatch: pytest.MonkeyPatch) -> Iterator[Runs]:
    runs = built_runs
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    terms = runs.project.root / "terms"
    terms.mkdir()
    for number in range(65):
        (terms / f"concept_{number}.md").write_text(
            f"---\nname: Concept {number}\naliases: []\nrelated: []\n"
            "owner: data@example.com\n---\nAn original definition.\n"
        )
    yield runs
    # catalog nodes do not belong to a run, so the runner fixture does not clear them.
    runs.connection.execute("delete from catalog_node")


@pytest.fixture
def embedder(monkeypatch: pytest.MonkeyPatch) -> CountingEmbedder:
    fake = CountingEmbedder()
    monkeypatch.setattr(catalog, "load_embedder", lambda stack, environ: fake)
    return fake


def sync(runs: Runs) -> tuple[JobContext, str]:
    context = runs.start("catalog")
    catalog.run(context)
    row = runs.connection.execute(
        "select status from catalog_sync where run_id = %s", (context.run_id,)
    ).fetchone()
    assert row is not None
    return context, row[0]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_unchanged_inputs_skip_and_changed_description_embeds_only_its_node(
    built: Runs, embedder: CountingEmbedder
) -> None:
    usage_before = built.connection.execute(
        "select count(*) from embedding_usage where purpose = 'document'"
    ).fetchone()[0]
    first, status = sync(built)
    assert status == "passed"
    assert max(map(len, embedder.batches)) == 64
    assert all(len(batch) <= 64 for batch in embedder.batches)
    assert [step.name for step in steps(first.run_id)] == [
        *PREPARED,
        "embed catalog",
        "replace catalog",
    ]
    batches = len(embedder.batches)

    second, status = sync(built)
    assert status == "skipped"
    assert len(embedder.batches) == batches
    assert [step.name for step in steps(second.run_id)] == WORDS_ONLY

    term = built.project.root / "terms/concept_0.md"
    term.write_text(term.read_text().replace("An original", "A changed"))
    _, status = sync(built)
    assert status == "passed"
    assert len(embedder.batches) == batches + 1
    assert len(embedder.batches[-1]) == 1
    assert "A changed definition." in embedder.batches[-1][0]
    usage_after = built.connection.execute(
        "select count(*), sum(cost_micro_usd), "
        "bool_and(duration_ms = 7 and run_id is not null and request_id is null) "
        "from embedding_usage "
        "where purpose = 'document'"
    ).fetchone()
    assert usage_after[0] - usage_before == len(embedder.batches)
    assert usage_after[1] > 0
    assert usage_after[2] is True


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_changed_model_embeds_every_searchable_node(
    built: Runs, embedder: CountingEmbedder
) -> None:
    sync(built)
    original = [text for batch in embedder.batches for text in batch]
    embedder.batches.clear()
    embedder.provider = "gemini"
    embedder.model = "gemini-embedding-2"
    project = replace(
        built.project,
        stack=replace(
            built.project.stack,
            search_provider=embedder.provider,
            search_model=embedder.model,
        ),
    )
    _, status = sync(replace(built, project=project))
    assert status == "passed"
    assert [text for batch in embedder.batches for text in batch] == original
    assert built.connection.execute(
        "select distinct embedding_model from catalog_node where embedding is not null"
    ).fetchall() == [(embedder.model,)]

    model = built.project.root / "transform/models/staging/stg_orders.sql"
    model.write_text("{{ config(meta={'pii': true}) }}\n" + model.read_text())
    assert sync(replace(built, project=project))[1] == "passed"
    assert built.connection.execute(
        "select attrs->'pii' from catalog_node where id='dbt_model:stg_orders'"
    ).fetchone() == (True,)


@pytest.mark.usefixtures("cached_docs")
def test_no_key_records_words_without_an_embed_step(built: Runs) -> None:
    context, status = sync(built)
    assert status == "passed"
    assert [step.name for step in steps(context.run_id)] == WORDS_ONLY
    assert built.connection.execute(
        "select search_text, embedding from catalog_node where id = %s",
        ("term:concept_0",),
    ).fetchone() == ("Concept 0\nAn original definition.\nAliases: none", None)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_no_provider_records_words_without_an_embed_step(built: Runs) -> None:
    project = replace(
        built.project,
        stack=replace(built.project.stack, search_provider="", search_model=""),
    )
    assert (
        load_embedder(project.stack, {"OPENAI_API_KEY": "unused-fixture-only"}) is None
    )
    no_provider = replace(built, project=project)
    context, status = sync(no_provider)
    assert status == "passed"
    assert [step.name for step in steps(context.run_id)] == WORDS_ONLY
    assert built.connection.execute(
        "select search_text, embedding from catalog_node where id = %s",
        ("term:concept_0",),
    ).fetchone() == ("Concept 0\nAn original definition.\nAliases: none", None)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_values_warnings_reach_counts_and_file_changes_resync(built: Runs) -> None:
    folder = built.project.root / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text(
        "Dataset sales { metric total_sales { definition: @aql 1 ;; } }"
    )
    path = folder / "metric_values.yml"
    path.write_text("metrics: {sales.missing: {}}")
    first, status = sync(built)
    assert status == "passed"
    assert built.connection.execute(
        "select counts -> 'warnings' from catalog_sync where run_id = %s",
        (first.run_id,),
    ).fetchone() == ({"metric_values": 1},)
    path.write_text("defaults: {grain: week}")
    second, status = sync(built)
    assert status == "passed"
    assert built.connection.execute(
        "select counts -> 'warnings' from catalog_sync where run_id = %s",
        (second.run_id,),
    ).fetchone() == ({"metric_values": 0},)
    assert built.connection.execute(
        "select attrs -> 'values' ->> 'grain' from catalog_node where id = %s",
        ("metric:sales.total_sales",),
    ).fetchone() == ("week",)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_a_source_text_that_is_too_long_is_reported_and_fails_nothing(
    built: Runs, capsys: pytest.CaptureFixture[str]
) -> None:
    package = built.project.root / "pipelines/shop"
    package.mkdir(parents=True, exist_ok=True)
    (package / "__init__.py").touch()
    # Postgres refuses these two characters in the step's detail.
    words = {"description": "d" * 4100, "a\x00b\ud800": 1}
    (package / "catalog.json").write_text(json.dumps(words))

    context, status = sync(built)

    assert status == "passed"
    assert built.connection.execute(
        "select counts -> 'warnings' ->> 'source_texts' from catalog_sync "
        "where run_id = %s",
        (context.run_id,),
    ).fetchone() == ("2",)
    detail = built.connection.execute(
        "select detail ->> 'ignored' from run_step where run_id = %s "
        "and detail ? 'ignored'",
        (context.run_id,),
    ).fetchone()
    assert detail is not None
    assert "a\ufffdb\ufffd" in detail[0]
    assert "pipelines/shop/catalog.json: description" in capsys.readouterr().err


def test_a_tagged_column_the_load_does_not_have_is_named_in_the_log_and_on_the_step(
    capsys: pytest.CaptureFixture[str],
) -> None:
    context = cast(JobContext, SimpleNamespace(redact=lambda text: text))
    stretches = cast(catalog.Stretches, SimpleNamespace(detail={}))

    catalog.report_missing(context, stretches, [])
    assert stretches.detail == {}
    assert capsys.readouterr().err == ""

    catalog.report_missing(context, stretches, ["shop.customers.phone\x00"])
    assert stretches.detail == {
        "tagged_columns_missing": ["shop.customers.phone\ufffd"]
    }
    assert "catalog.tagged_column_missing: shop.customers.phone" in (
        capsys.readouterr().err
    )


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_a_megabyte_of_any_text_is_cut_and_the_run_finishes(
    built: Runs, embedder: CountingEmbedder
) -> None:
    root = built.project.root
    package = root / "pipelines/shop"
    package.mkdir(parents=True, exist_ok=True)
    (package / "__init__.py").touch()
    # Distinct words: their tsvector would pass Postgres' 1 MiB if stored whole.
    huge = " ".join(f"w{number}" for number in range(150_000))
    (package / "catalog.json").write_text(json.dumps({"description": huge}))
    # The role that syncs may not read catalog_label; test_store.py reads the cut.
    entry = {"description": huge, "applies_when": huge}
    (root / "labels.yml").write_text(json.dumps({"labels": {"shopify": entry}}))
    term = root / "terms/concept_0.md"
    term.write_text(term.read_text().replace("An original definition.", huge))

    context, status = sync(built)

    assert status == "passed"
    assert built.connection.execute(
        "select char_length(description) <= 4000, description like '%%…' "
        "from catalog_node where id = 'source:shop'"
    ).fetchone() == (True, True)
    # The node keeps the whole definition; only what search holds is bounded.
    assert built.connection.execute(
        "select octet_length(description) > 1000000, "
        "octet_length(search_text) <= 200000, "
        "search_tsv @@ to_tsquery('simple', 'concept') "
        "from catalog_node where id = 'term:concept_0'"
    ).fetchone() == (True, True, True)
    assert built.connection.execute(
        "select counts -> 'warnings' ->> 'source_texts' from catalog_sync "
        "where run_id = %s",
        (context.run_id,),
    ).fetchone() == ("3",)

    embedder.batches.clear()
    other = root / "terms/concept_1.md"
    other.write_text(other.read_text().replace("An original", "A changed"))
    _, status = sync(built)

    assert status == "passed"
    assert [len(batch) for batch in embedder.batches] == [1]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_tree_warnings_reach_counts_and_file_changes_resync(built: Runs) -> None:
    folder = built.project.root / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text(
        "Dataset sales { metric total_sales { definition: @aql 1 ;; } "
        "metric number_of_orders { definition: @aql 2 ;; } }"
    )
    first, status = sync(built)
    assert status == "passed"
    folder = folder / "metric_tree"
    folder.mkdir()
    path = folder / "metric_tree.yml"
    path.write_text("roots: [missing]\nedges: []")
    first, status = sync(built)
    assert status == "passed"
    assert built.connection.execute(
        "select counts -> 'warnings' from catalog_sync where run_id = %s",
        (first.run_id,),
    ).fetchone() == ({"metric_values": 0, "metric_tree": 1},)
    path.write_text("""roots: [total_sales]
edges:
  - {parent: total_sales, operator: sum, children: [{metric: number_of_orders}]}
""")
    second, status = sync(built)
    assert status == "passed"
    assert built.connection.execute(
        "select counts -> 'warnings' from catalog_sync where run_id = %s",
        (second.run_id,),
    ).fetchone() == ({"metric_values": 0},)
    assert built.connection.execute(
        "select attrs -> 'tree', attrs -> 'tree_root' from catalog_node where id = %s",
        ("metric:sales.total_sales",),
    ).fetchone() == (
        [{"operator": "sum", "children": [{"metric": "number_of_orders", "sign": 1}]}],
        0,
    )
    assert sync(built)[1] == "skipped"
    path.unlink()
    assert sync(built)[1] == "passed"
    assert built.connection.execute(
        "select attrs ? 'tree', attrs ? 'tree_root' from catalog_node where id = %s",
        ("metric:sales.total_sales",),
    ).fetchone() == (False, False)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_removing_the_key_replaces_vectors_with_words_only(
    built: Runs, embedder: CountingEmbedder, monkeypatch: pytest.MonkeyPatch
) -> None:
    sync(built)
    assert (
        built.connection.execute(
            "select count(*) from catalog_node where embedding is not null"
        ).fetchone()[0]
        > 0
    )
    monkeypatch.setattr(catalog, "load_embedder", load_embedder)
    context, status = sync(built)
    assert status == "passed"
    assert [step.name for step in steps(context.run_id)] == WORDS_ONLY
    assert built.connection.execute(
        "select count(*) from catalog_node where embedding is not null"
    ).fetchone() == (0,)


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_a_catalog_run_traces_with_the_project_locked_package_revisions(
    built: Runs, embedder: CountingEmbedder, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Without them every package hook counts as unlisted, which flags every
    # project column as locked (round 8 visual finding 7).
    pins = {"dbt_utils": "1.4.1"}
    asked: list[Path] = []
    seen: list[object] = []

    def locked(root: Path) -> dict[str, str]:
        asked.append(root)
        return pins

    real = catalog.apply_policy_tags

    def apply(*arguments: Any, **options: Any) -> None:
        seen.append(options.get("packages"))
        real(*arguments, **options)

    monkeypatch.setattr(catalog, "locked_revisions", locked)
    monkeypatch.setattr(catalog, "apply_policy_tags", apply)
    _, status = sync(built)
    assert status == "passed"
    assert asked == [built.project.root]
    assert seen == [pins]


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.usefixtures("cached_docs")
def test_provider_failure_fails_the_step_and_run_and_preserves_the_graph(
    built: Runs, embedder: CountingEmbedder
) -> None:
    from metrics_book_runner.cli import execute

    sync(built)
    before = built.connection.execute(
        "select id, search_text, embedding_hash from catalog_node order by id"
    ).fetchall()
    term = built.project.root / "terms/concept_0.md"
    term.write_text(term.read_text().replace("original", "changed"))
    embedder.failing = True
    usage_before = built.connection.execute(
        "select coalesce(max(id), 0) from embedding_usage"
    ).fetchone()[0]
    built.connection.execute("select pg_advisory_unlock_all()")

    outcome = execute(built.project, "catalog", trigger="manual", arguments={})

    assert outcome.status == "failed"
    assert outcome.error == "EmbeddingError: openai: HTTP 503"
    assert [(s.name, s.status) for s in steps(outcome.run_id)] == [
        *((name, "passed") for name in PREPARED),
        ("embed catalog", "failed"),
    ]
    assert (
        built.connection.execute(
            "select id, search_text, embedding_hash from catalog_node order by id"
        ).fetchall()
        == before
    )
    assert built.connection.execute(
        "select tokens, cost_micro_usd, duration_ms, run_id::text, request_id "
        "from embedding_usage "
        "where id > %s and purpose = 'document'",
        (usage_before,),
    ).fetchall() == [(11, 2, 7, outcome.run_id, None)]
    assert built.connection.execute(
        "select status from catalog_sync where run_id = %s",
        (outcome.run_id,),
    ).fetchall() == [("failed",)]


@pytest.mark.parametrize("prefix", ["", "template:ecommerce@1/"])
def test_search_text_has_a_mart_and_at_most_three_raw_roots(prefix: str) -> None:
    metric = Node(
        "metric:sales.total",
        "metric",
        "semantic",
        "sales.total",
        label="Total sales",
        description="Revenue.",
        attrs={"aliases": ["Sales"]},
    )
    mart = Node("dbt_column:fct_orders.net", "dbt_column", "mart", "net")
    roots = [
        Node(f"raw_column:raw_shop.lines.price_{i}", "raw_column", "raw", f"price_{i}")
        for i in range(4)
    ]
    dimension = Node("dimension:orders.net", "dimension", "semantic", "orders.net")
    graph = Graph(
        [metric, mart, dimension, *roots],
        [
            Edge(metric.id, dimension.id, "column", "uses"),
            Edge(dimension.id, mart.id, "column", "reads"),
            *(Edge(mart.id, root.id, "column", "transformation") for root in roots),
        ],
    )
    graph = Graph(
        (replace(node, id=prefix + node.id) for node in graph.nodes.values()),
        (
            replace(
                edge, child_id=prefix + edge.child_id, parent_id=prefix + edge.parent_id
            )
            for edge in graph.edges
        ),
    )
    text = search_text(graph, graph.nodes[prefix + metric.id])
    assert text == (
        "Total sales\nRevenue.\nAliases: Sales\n"
        "from fct_orders.net, from shop lines.price_0, "
        "from shop lines.price_1, from shop lines.price_2"
    )


def test_partial_template_summary_does_not_name_installed_project_nodes(
    tmp_path: Path,
) -> None:
    dimension = Node(
        "dimension:fct_orders_base__order_lines.net_sales_excl_vat_eur",
        "dimension",
        "semantic",
        "net_sales_excl_vat_eur",
    )
    mart = Node("dbt_column:fct_internal_orders.net", "dbt_column", "mart", "net")
    root = Node(
        "raw_column:raw_private_source.lines.amount", "raw_column", "raw", "amount"
    )
    installed = Graph(
        [dimension, mart, root],
        [
            Edge(dimension.id, mart.id, "column", "reads"),
            Edge(mart.id, root.id, "column", "transformation"),
        ],
    )
    graph = downstream_datasets(
        read_library(
            tmp_path,
            installed,
            core_checkout=Path(__file__).resolve().parents[4],
        )
    )
    metric = graph.nodes[
        "template:ecommerce@1/metric:ecommerce_sales.total_net_sales_excl_vat"
    ]
    assert Edge(metric.id, dimension.id, "column", "uses") in graph.edges
    text = search_text(graph, metric)
    # The line that names a metric's sources; its own text may say "from".
    assert "\nfrom " not in text
    assert "fct_internal_orders" not in text
    assert "private_source" not in text


@pytest.mark.parametrize(
    "blocked, expected",
    [
        (None, "\nfrom fct_orders.net, from shop lines.amount"),
        ("dimension:orders.net", ""),
        ("dbt_column:fct_orders.net", ""),
        ("raw_column:raw_shop.lines.amount", "\nfrom fct_orders.net"),
    ],
)
def test_project_summary_walk_requires_every_upstream_to_cover_its_datasets(
    blocked: str | None,
    expected: str,
) -> None:
    metric = Node(
        "metric:sales.total",
        "metric",
        "semantic",
        "sales.total",
        datasets=("sales", "returns"),
    )
    dimension = Node("dimension:orders.net", "dimension", "semantic", "net")
    mart = Node("dbt_column:fct_orders.net", "dbt_column", "mart", "net")
    root = Node("raw_column:raw_shop.lines.amount", "raw_column", "raw", "amount")
    graph = Graph(
        [
            metric,
            *(
                replace(
                    node,
                    datasets=("sales",)
                    if node.id == blocked
                    else ("sales", "returns", "shared"),
                )
                for node in (dimension, mart, root)
            ),
        ],
        [
            Edge(metric.id, dimension.id, "column", "uses"),
            Edge(dimension.id, mart.id, "column", "reads"),
            Edge(mart.id, root.id, "column", "transformation"),
        ],
    )
    assert search_text(graph, metric) == "sales.total\nAliases: none" + expected
