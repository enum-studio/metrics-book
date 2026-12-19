import json
import math
from collections.abc import Iterator
from itertools import count
from pathlib import Path
from uuid import uuid4

import httpx
import psycopg
import pytest
from fake_embedder import (
    KEY,
    FakeEmbedder,
    Replay,
    gemini,
    openai,
    recorded,
    stack,
)
from testkit.postgres import Database

from metrics_book_runner.catalog import embed
from metrics_book_runner.catalog.embed import (
    BATCH_SIZE,
    MAX_TOKENS_PER_BATCH,
    Call,
    Embedded,
    Embedder,
    EmbeddingError,
    GeminiEmbedder,
    OpenAiEmbedder,
    cost_micro_usd,
    load_embedder,
    price_per_million_tokens,
    record_usage,
)


@pytest.fixture(autouse=True)
def measured_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    ticks = count(step=7_000_000)
    monkeypatch.setattr(embed.time, "monotonic_ns", lambda: next(ticks))


def test_openai_posts_the_documented_body_with_a_bearer_header() -> None:
    replay = Replay("openai")

    embedded = openai(replay).embed_with_usage(["net sales", "orders"], "document")

    (request,) = replay.requests
    assert request.method == "POST"
    assert str(request.url) == "https://api.openai.com/v1/embeddings"
    assert request.headers["authorization"] == f"Bearer {KEY}"
    assert replay.bodies() == [
        {
            "model": "text-embedding-3-large",
            "input": ["net sales", "orders"],
            "dimensions": 1536,
            "encoding_format": "float",
        }
    ]
    assert embedded.vectors == [
        item["embedding"] for item in recorded("openai")["data"]
    ]
    assert (embedded.tokens, embedded.tokens_estimated) == (8, False)


def test_openai_sends_a_query_the_same_way_as_a_document() -> None:
    replay = Replay("openai")

    openai(replay).embed(["revenue"], "query")

    assert replay.bodies()[0]["input"] == ["revenue"]


def test_openai_splits_into_batches_of_64_and_adds_the_tokens_up() -> None:
    replay = Replay("openai")
    texts = [f"text {number}" for number in range(130)]

    embedded = openai(replay).embed_with_usage(texts, "document")

    assert [len(body["input"]) for body in replay.bodies()] == [64, 64, 2]
    assert [text for body in replay.bodies() for text in body["input"]] == texts
    assert len(embedded.vectors) == 130
    assert embedded.tokens == 4 * 130


@pytest.mark.parametrize("length", [7999, 8000, 8001, 1_000_000])
def test_a_long_text_is_cut_only_in_what_is_sent(length: int) -> None:
    text = "x" * length
    texts = [text, "orders"]

    for provider, build in (("openai", openai), ("gemini", gemini)):
        replay = Replay(provider)
        build(replay).embed(texts, "document")

        (body,) = replay.bodies()
        sent = (
            body["input"]
            if provider == "openai"
            else [
                each["content"]["parts"][0]["text"].removeprefix("title: none | text: ")
                for each in body["requests"]
            ]
        )
        assert sent == [text if length <= 8000 else "x" * 7997 + "…", "orders"]
    assert texts == [text, "orders"]


def test_a_request_of_long_arabic_texts_stays_under_the_byte_ceiling() -> None:
    replay = Replay("openai")
    texts = ["كلمة " * 200_000] * 64

    embedded = openai(replay).embed_with_usage(texts, "document")

    sizes = [[len(text.encode()) for text in body["input"]] for body in replay.bodies()]
    assert len(sizes) == 2
    assert sum(len(each) for each in sizes) == len(embedded.vectors) == 64
    assert all(max(each) <= 8000 and sum(each) <= 300_000 for each in sizes)


def test_openai_puts_vectors_back_in_input_order_by_index() -> None:
    answer = Replay("openai").openai_answer(2)
    answer["data"].reverse()
    replay = Replay("openai", [httpx.Response(200, json=answer)])

    vectors = openai(replay).embed(["first", "second"], "document")

    first, second = (item["embedding"] for item in recorded("openai")["data"])
    assert vectors == [first, second]


def test_an_empty_list_makes_no_request() -> None:
    replay = Replay("openai")

    embedded = openai(replay).embed_with_usage([], "document")

    assert replay.requests == []
    assert embedded == Embedded(vectors=[], tokens=0, tokens_estimated=False)


def test_openai_retries_after_a_429_with_backoff() -> None:
    replay = Replay("openai", [httpx.Response(429, json={"error": "slow down"})])
    sleeps: list[float] = []

    embedded = openai(replay, sleeps).embed_with_usage(["net sales"], "document")

    assert len(replay.requests) == 2
    assert sleeps == [1.0]
    assert len(embedded.vectors) == 1


def test_openai_retries_a_dropped_connection() -> None:
    replay = Replay("openai", [httpx.ConnectTimeout("timed out")])

    embedded = openai(replay).embed_with_usage(["net sales"], "document")

    assert len(replay.requests) == 2
    assert len(embedded.vectors) == 1


def test_openai_gives_up_after_four_tries() -> None:
    replay = Replay("openai", [httpx.Response(503)] * 4)
    sleeps: list[float] = []

    with pytest.raises(EmbeddingError, match=r"openai.*4 tries.*HTTP 503"):
        openai(replay, sleeps).embed(["net sales"], "document")

    assert len(replay.requests) == 4
    assert sleeps == [1.0, 2.0, 4.0]


def test_a_400_is_not_retried() -> None:
    replay = Replay("openai", [httpx.Response(400, json={"error": "bad input"})])

    with pytest.raises(EmbeddingError, match=r"openai: HTTP 400, not retried"):
        openai(replay).embed(["net sales"], "document")

    assert len(replay.requests) == 1


def test_a_401_names_the_key_to_check_without_showing_it() -> None:
    replay = Replay("openai", [httpx.Response(401)])

    with pytest.raises(EmbeddingError, match="OPENAI_API_KEY") as raised:
        openai(replay).embed(["net sales"], "document")

    assert KEY not in str(raised.value)


def test_a_vector_of_the_wrong_length_raises() -> None:
    replay = Replay("openai", vector_length=3072)

    with pytest.raises(EmbeddingError, match=r"openai.*3072.*1536"):
        openai(replay).embed(["net sales"], "document")


def test_an_answer_with_fewer_vectors_than_texts_raises() -> None:
    answer = Replay("openai").openai_answer(1)
    replay = Replay("openai", [httpx.Response(200, json=answer)])

    with pytest.raises(EmbeddingError, match=r"openai.*1 vectors for 2 texts"):
        openai(replay).embed(["net sales", "orders"], "document")


def test_an_answer_in_another_shape_raises() -> None:
    replay = Replay("openai", [httpx.Response(200, json={"data": "nope"})])

    with pytest.raises(EmbeddingError, match=r"openai.*documented shape"):
        openai(replay).embed(["net sales"], "document")


def test_gemini_posts_prefixed_texts_to_batch_embed_contents() -> None:
    replay = Replay("gemini")

    embedded = gemini(replay).embed_with_usage(["net sales", "orders"], "document")

    (request,) = replay.requests
    assert request.method == "POST"
    assert str(request.url) == (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        "gemini-embedding-2:batchEmbedContents"
    )
    assert request.headers["x-goog-api-key"] == KEY
    assert "authorization" not in request.headers
    assert replay.bodies() == [
        {
            "requests": [
                {
                    "model": "models/gemini-embedding-2",
                    "content": {"parts": [{"text": f"title: none | text: {text}"}]},
                    "output_dimensionality": 1536,
                }
                for text in ("net sales", "orders")
            ]
        }
    ]
    assert embedded.vectors == [
        item["values"] for item in recorded("gemini")["embeddings"]
    ]


def test_gemini_prefixes_a_query_for_search() -> None:
    replay = Replay("gemini")

    gemini(replay).embed(["where does revenue come from"], "query")

    (item,) = replay.bodies()[0]["requests"]
    assert item["content"]["parts"] == [
        {"text": "task: search result | query: where does revenue come from"}
    ]


def test_gemini_estimates_tokens_as_the_sent_characters_over_four_rounded_up() -> None:
    replay = Replay("gemini")
    text = "net sales"
    sent = len(f"title: none | text: {text}")

    embedded = gemini(replay).embed_with_usage([text, text], "document")

    assert embedded.tokens == 2 * math.ceil(sent / 4)
    assert embedded.tokens_estimated is True


def test_gemini_splits_into_batches_of_64() -> None:
    replay = Replay("gemini")
    texts = [f"text {number}" for number in range(65)]

    embedded = gemini(replay).embed_with_usage(texts, "document")

    assert [len(body["requests"]) for body in replay.bodies()] == [64, 1]
    assert len(embedded.vectors) == 65


def test_gemini_retries_a_429_and_stops_at_a_400() -> None:
    retried = Replay("gemini", [httpx.Response(429)])
    gemini(retried).embed(["net sales"], "document")
    assert len(retried.requests) == 2

    refused = Replay("gemini", [httpx.Response(400)])
    with pytest.raises(EmbeddingError, match="gemini: HTTP 400, not retried"):
        gemini(refused).embed(["net sales"], "document")
    assert len(refused.requests) == 1


def test_gemini_vector_of_the_wrong_length_raises() -> None:
    replay = Replay("gemini", vector_length=768)

    with pytest.raises(EmbeddingError, match=r"gemini.*768.*1536"):
        gemini(replay).embed(["net sales"], "document")


def test_the_batch_size_is_64() -> None:
    assert BATCH_SIZE == 64


def test_load_embedder_returns_none_without_the_providers_key() -> None:
    openai_stack = stack("openai", "text-embedding-3-large")
    gemini_stack = stack("gemini", "gemini-embedding-2")

    assert load_embedder(openai_stack, {}) is None
    assert load_embedder(openai_stack, {"OPENAI_API_KEY": ""}) is None
    assert load_embedder(openai_stack, {"GEMINI_API_KEY": KEY}) is None
    assert load_embedder(gemini_stack, {"OPENAI_API_KEY": KEY}) is None


def test_load_embedder_builds_the_one_the_stack_names() -> None:
    chosen = load_embedder(
        stack("openai", "text-embedding-3-large"), {"OPENAI_API_KEY": KEY}
    )
    other = load_embedder(
        stack("gemini", "gemini-embedding-2"), {"GEMINI_API_KEY": KEY}
    )

    assert isinstance(chosen, OpenAiEmbedder)
    assert (chosen.provider, chosen.model, chosen.dimensions) == (
        "openai",
        "text-embedding-3-large",
        1536,
    )
    assert isinstance(other, GeminiEmbedder)
    assert (other.provider, other.model) == ("gemini", "gemini-embedding-2")


def test_the_client_load_embedder_builds_times_out_at_30_seconds() -> None:
    chosen = load_embedder(
        stack("openai", "text-embedding-3-large"), {"OPENAI_API_KEY": KEY}
    )

    assert isinstance(chosen, OpenAiEmbedder)
    assert chosen.client.timeout == httpx.Timeout(30.0)
    assert chosen.client.follow_redirects is False


def test_a_model_without_a_price_raises_naming_the_file() -> None:
    with pytest.raises(
        EmbeddingError, match=r"embedding_prices\.json.*openai.*big-one"
    ):
        load_embedder(stack("openai", "big-one"), {"OPENAI_API_KEY": KEY})


def test_a_provider_the_stack_may_not_name_raises() -> None:
    with pytest.raises(EmbeddingError, match=r"embedding_prices\.json.*cohere"):
        load_embedder(stack("cohere", "embed-v4"), {"COHERE_API_KEY": KEY})


def test_the_prices_are_integer_micro_dollars_with_a_date_and_a_source() -> None:
    prices = json.loads(
        Path(embed.__file__).with_name("embedding_prices.json").read_text()
    )

    assert price_per_million_tokens("openai", "text-embedding-3-large") == 130_000
    assert price_per_million_tokens("gemini", "gemini-embedding-2") == 200_000
    for models in prices.values():
        for entry in models.values():
            assert type(entry["micro_usd_per_million_tokens"]) is int
            assert entry["as_of"]
            assert entry["source"].startswith("https://")


def test_cost_rounds_up_to_a_whole_micro_dollar() -> None:
    price = 130_000
    assert [cost_micro_usd(tokens, 20_000) for tokens in (1, 50, 51, 1_000_000)] == [
        1,
        1,
        2,
        20_000,
    ]

    assert cost_micro_usd(0, price) == 0
    assert cost_micro_usd(1, price) == 1
    assert cost_micro_usd(7, price) == 1
    assert cost_micro_usd(8, price) == 2
    assert cost_micro_usd(1_000_000, price) == 130_000
    assert cost_micro_usd(1_000_001, price) == 130_001


def test_cost_stays_integer_at_a_hundred_billion_tokens() -> None:
    cost = cost_micro_usd(100_000_000_007, 130_000)

    assert type(cost) is int
    assert cost == 13_000_000_001


def test_the_fake_embedder_is_deterministic_and_puts_shared_words_close() -> None:
    fake = FakeEmbedder()
    embedder: Embedder = fake

    first, again, similar, unrelated = embedder.embed(
        ["net sales by month", "net sales by month", "net sales", "warehouse stock"],
        "document",
    )

    def dot(left: list[float], right: list[float]) -> float:
        return sum(a * b for a, b in zip(left, right, strict=True))

    assert first == again
    assert len(first) == 1536
    assert dot(first, similar) > 0.7
    assert dot(first, unrelated) == 0.0


@pytest.fixture
def usage(server: Database) -> Iterator[psycopg.Connection]:
    """jobs_rw's connection to the migrated app database, embedding_usage empty."""
    # The migrator owns the table; jobs_rw may insert and select, not truncate.
    with psycopg.connect(server.url("migrator"), autocommit=True) as connection:
        connection.execute("truncate embedding_usage")
    with psycopg.connect(server.url("jobs_rw"), autocommit=True) as connection:
        yield connection


def usage_rows(connection: psycopg.Connection) -> list[tuple[object, ...]]:
    return connection.execute(
        "select provider, model, purpose, tokens, tokens_estimated, "
        "cost_micro_usd from embedding_usage order by id"
    ).fetchall()


def test_record_usage_inserts_one_row_per_provider_request_at_the_models_price(
    usage: psycopg.Connection,
) -> None:
    run_id = str(
        usage.execute(
            "insert into run (job, trigger, git_sha, status) "
            "values ('catalog', 'manual', 'test', 'running') returning id"
        ).fetchone()[0]
    )
    embedder = openai(Replay("openai"))
    embedded = embedder.embed_with_usage(["net sales"] * 130, "document")

    record_usage(usage, embedder, embedded.calls, "document", run_id=run_id)

    assert embedded.calls == (
        Call(256, False, 7),
        Call(256, False, 7),
        Call(8, False, 7),
    )
    assert embedded.tokens == 520
    model = "text-embedding-3-large"
    assert usage_rows(usage) == [
        ("openai", model, "document", 256, False, 34),
        ("openai", model, "document", 256, False, 34),
        ("openai", model, "document", 8, False, 2),
    ]


def test_a_failure_part_way_still_records_what_the_answered_requests_cost(
    usage: psycopg.Connection,
) -> None:
    run_id = str(
        usage.execute(
            "insert into run (job, trigger, git_sha, status) "
            "values ('catalog', 'manual', 'test', 'running') returning id"
        ).fetchone()[0]
    )
    first = httpx.Response(200, json=Replay("openai").openai_answer(64))
    embedder = openai(Replay("openai", [first, httpx.Response(400)]))

    with pytest.raises(EmbeddingError) as raised:
        embedder.embed_with_usage(["net sales"] * 70, "document")
    record_usage(usage, embedder, raised.value.calls, "document", run_id=run_id)

    assert raised.value.calls == (Call(256, False, 7),)
    assert usage_rows(usage) == [
        ("openai", "text-embedding-3-large", "document", 256, False, 34)
    ]


def test_gemini_records_each_request_as_an_estimate(
    database: Database,
) -> None:
    embedder = gemini(Replay("gemini"))
    embedded = embedder.embed_with_usage(["net sales"] * 65, "query")

    request_id = str(uuid4())
    with psycopg.connect(database.url("api_rw")) as usage:
        record_usage(usage, embedder, embedded.calls, "query", request_id=request_id)
        rows = usage_rows(usage)
        assert (
            usage.execute(
                "select request_id::text, run_id, duration_ms from embedding_usage"
            ).fetchall()
            == [(request_id, None, 7)] * 2
        )

    sent = len("task: search result | query: net sales")
    assert [call.tokens for call in embedded.calls] == [
        64 * math.ceil(sent / 4),
        math.ceil(sent / 4),
    ]
    assert [row[:3] for row in rows] == [("gemini", "gemini-embedding-2", "query")] * 2
    assert [row[4] for row in rows] == [True, True]
    assert [row[5] for row in rows] == [
        cost_micro_usd(call.tokens, 200_000) for call in embedded.calls
    ]


def test_a_failure_before_the_first_answer_has_nothing_to_record() -> None:
    embedder = openai(Replay("openai", [httpx.Response(400)]))

    with pytest.raises(EmbeddingError) as raised:
        embedder.embed(["net sales"], "document")

    assert raised.value.calls == ()


def test_a_count_over_the_batch_ceiling_is_refused_and_billed_as_an_estimate() -> None:
    answer = Replay("openai").openai_answer(1)
    answer["usage"]["prompt_tokens"] = MAX_TOKENS_PER_BATCH + 1
    replay = Replay("openai", [httpx.Response(200, json=answer)])

    with pytest.raises(EmbeddingError, match=r"openai: usage\.prompt_tokens") as raised:
        openai(replay).embed_with_usage(["net sales"], "document")

    assert raised.value.calls == (Call(3, True, 7),)


def test_a_token_count_at_the_ceiling_is_accepted() -> None:
    answer = Replay("openai").openai_answer(1)
    answer["usage"]["prompt_tokens"] = MAX_TOKENS_PER_BATCH
    replay = Replay("openai", [httpx.Response(200, json=answer)])

    embedded = openai(replay).embed_with_usage(["net sales"], "document")

    assert embedded.calls == (Call(MAX_TOKENS_PER_BATCH, False, 7),)


def test_the_ceiling_is_a_batch_of_64_texts_of_8192_tokens() -> None:
    assert MAX_TOKENS_PER_BATCH == 64 * 8192
    assert MAX_TOKENS_PER_BATCH < 2**31


def test_a_billed_answer_without_usage_is_recorded_as_an_estimate() -> None:
    answer = Replay("openai").openai_answer(1)
    del answer["usage"]
    replay = Replay("openai", [httpx.Response(200, json=answer)])

    with pytest.raises(EmbeddingError, match=r"openai: usage") as raised:
        openai(replay).embed_with_usage(["net sales"], "document")

    assert raised.value.calls == (Call(3, True, 7),)


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_an_answer_that_is_not_json_is_still_billed_as_an_estimate(
    provider: str,
) -> None:
    kind = "openai" if provider == "openai" else "gemini"
    replay = Replay(kind, [httpx.Response(200, text="<html>oops</html>")])
    embedder = openai(replay) if provider == "openai" else gemini(replay)

    with pytest.raises(EmbeddingError, match="not JSON") as raised:
        embedder.embed_with_usage(["net sales"], "document")

    assert [call.tokens_estimated for call in raised.value.calls] == [True]


@pytest.mark.parametrize("price", [0, -130_000])
def test_a_price_of_zero_or_less_is_refused(
    price: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    prices = tmp_path / "embedding_prices.json"
    entry = {"micro_usd_per_million_tokens": price}
    prices.write_text(json.dumps({"openai": {"text-embedding-3-large": entry}}))
    monkeypatch.setattr(embed, "PRICES_FILE", prices)

    with pytest.raises(EmbeddingError, match=r"embedding_prices\.json.*positive"):
        price_per_million_tokens("openai", "text-embedding-3-large")
