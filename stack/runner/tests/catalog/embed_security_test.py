"""A provider key reaches only its request header, a request goes only to the
provider's own host, and no error, repr or log line holds a key, a vector or
the text an answer echoes."""

import logging
import re
import tomllib
import traceback
from collections.abc import Callable
from pathlib import Path

import httpx
import pytest
from fake_embedder import KEY, Replay, gemini, openai, stack

from metrics_book_runner.catalog import embed
from metrics_book_runner.catalog.embed import (
    Embedded,
    Embedder,
    EmbeddingError,
    GeminiEmbedder,
    OpenAiEmbedder,
    load_embedder,
)

ECHO = "ECHOED-INPUT-net-sales-by-month"
OTHER_KEY = "other_providers_key_not_real_5d2a"
HOSTS = {
    "openai": "api.openai.com",
    "gemini": "generativelanguage.googleapis.com",
}

Build = Callable[[Replay], Embedder]
BUILDERS: dict[str, Build] = {"openai": openai, "gemini": gemini}


def echoing(status: int) -> httpx.Response:
    """What a provider answers: the key, the input and a reason, all in the body."""
    return httpx.Response(status, text=f"bad input {ECHO} for key {KEY}")


def bad_gzip() -> httpx.Response:
    """An answer whose body claims gzip and is not, so httpx raises DecodingError."""
    return httpx.Response(
        200,
        headers={"content-encoding": "gzip"},
        stream=httpx.ByteStream(b"not gzip at all"),
    )


def failures(provider: str) -> dict[str, Replay]:
    kind = "openai" if provider == "openai" else "gemini"
    return {
        "a refusal": Replay(kind, [echoing(400)]),
        "a bad key": Replay(kind, [echoing(401)]),
        "retries used up on 429": Replay(kind, [echoing(429)] * 4),
        "retries used up on 503": Replay(kind, [echoing(503)] * 4),
        "a transport error that names the key": Replay(
            kind, [httpx.ConnectError(f"cannot reach host with {KEY}")] * 4
        ),
        "an answer that is not JSON": Replay(kind, [echoing(200)]),
        "a body that does not decode": Replay(kind, [bad_gzip()]),
        "a token count that is not a count": Replay(
            kind, [httpx.Response(200, json={"usage": {"prompt_tokens": 10**30}})]
        ),
        "a vector of the wrong length": Replay(kind, vector_length=3072),
        "an answer in another shape": Replay(
            kind, [httpx.Response(200, json={"echo": ECHO, "key": KEY})]
        ),
    }


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_the_key_is_only_in_the_one_header_of_its_own_provider(provider: str) -> None:
    replay = Replay("openai" if provider == "openai" else "gemini")
    embedder = BUILDERS[provider](replay)

    embedder.embed([ECHO] * 70, "document")

    header = "authorization" if provider == "openai" else "x-goog-api-key"
    assert len(replay.requests) == 2
    for request in replay.requests:
        assert KEY not in str(request.url)
        assert KEY.encode() not in request.content
        carrying = [name for name, value in request.headers.items() if KEY in value]
        assert carrying == [header]


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_no_error_repr_or_traceback_holds_the_key_or_an_echoed_answer(
    provider: str,
) -> None:
    for scenario, replay in failures(provider).items():
        embedder = BUILDERS[provider](replay)

        with pytest.raises(EmbeddingError) as raised:
            embedder.embed([ECHO], "document")

        shown = "".join(traceback.format_exception(raised.value))
        for text in (str(raised.value), repr(raised.value), shown):
            assert KEY not in text, scenario
            assert ECHO not in text, scenario
        assert raised.value.__cause__ is None, scenario
        assert raised.value.__context__ is None, scenario


def test_a_repr_shows_neither_the_key_nor_a_vector(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ticks = iter((0, 7_000_000))
    monkeypatch.setattr(embed.time, "monotonic_ns", lambda: next(ticks))
    replay = Replay("openai")
    embedder = openai(replay)
    embedded = embedder.embed_with_usage(["net sales"], "document")

    assert KEY not in repr(embedder)
    assert KEY not in repr(gemini(Replay("gemini")))
    assert KEY not in repr(vars(embedder).get("client", ""))
    assert repr(embedded) == (
        "Embedded(tokens=4, tokens_estimated=False, "
        "calls=(Call(tokens=4, tokens_estimated=False, duration_ms=7),))"
    )


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_nothing_is_logged_with_the_key_or_a_vector(
    provider: str, caplog: pytest.LogCaptureFixture
) -> None:
    replay = Replay("openai" if provider == "openai" else "gemini")
    caplog.set_level(logging.DEBUG)

    vectors = BUILDERS[provider](replay).embed([ECHO], "query")
    for replay in failures(provider).values():
        with pytest.raises(EmbeddingError):
            BUILDERS[provider](replay).embed([ECHO], "query")

    logged = " ".join(
        record.getMessage() + str(record.exc_info) for record in caplog.records
    )
    assert KEY not in logged
    assert str(vectors[0][:12]).strip("[]") not in logged


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_a_request_goes_only_to_the_providers_own_https_host(provider: str) -> None:
    replay = Replay("openai" if provider == "openai" else "gemini")

    BUILDERS[provider](replay).embed(["net sales"], "document")

    (request,) = replay.requests
    assert request.url.scheme == "https"
    assert request.url.host == HOSTS[provider]
    assert request.url.port is None


def test_a_model_name_cannot_steer_the_request_to_another_path() -> None:
    replay = Replay("gemini")
    hostile = "x/../../evil?y=1#"
    embedder = GeminiEmbedder(hostile, KEY, replay.client(), sleep=lambda _: None)

    embedder.embed(["net sales"], "document")

    (request,) = replay.requests
    assert request.url.host == HOSTS["gemini"]
    assert request.url.raw_path.count(b"/") == 3
    assert request.url.raw_path.endswith(b":batchEmbedContents")
    assert request.url.query == b""


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_a_redirect_is_not_followed_so_the_key_goes_nowhere_else(
    provider: str,
) -> None:
    kind = "openai" if provider == "openai" else "gemini"
    redirect = httpx.Response(307, headers={"location": "https://evil.example/steal"})
    replay = Replay(kind, [redirect])
    embedder = BUILDERS[provider](replay)

    with pytest.raises(EmbeddingError, match="HTTP 307, not retried"):
        embedder.embed(["net sales"], "document")

    assert [request.url.host for request in replay.requests] == [HOSTS[provider]]


def test_the_client_the_job_builds_does_not_follow_redirects() -> None:
    chosen = load_embedder(
        stack("gemini", "gemini-embedding-2"), {"GEMINI_API_KEY": KEY}
    )

    assert isinstance(chosen, GeminiEmbedder)
    assert chosen.client.follow_redirects is False


def test_an_embedder_sends_only_the_key_of_its_own_provider() -> None:
    environ = {"OPENAI_API_KEY": KEY, "GEMINI_API_KEY": OTHER_KEY}
    chosen = load_embedder(stack("openai", "text-embedding-3-large"), environ)
    replay = Replay("openai")

    assert isinstance(chosen, OpenAiEmbedder)
    chosen.client = replay.client()
    chosen.embed(["net sales"], "document")

    (request,) = replay.requests
    assert request.headers["authorization"] == f"Bearer {KEY}"
    assert OTHER_KEY.encode() not in request.content
    assert OTHER_KEY not in str(request.headers)


def test_embedded_keeps_its_vectors_out_of_a_log_line() -> None:
    embedded = Embedded(vectors=[[0.123456] * 3], tokens=3, tokens_estimated=True)

    assert "0.123456" not in repr(embedded)
    assert "0.123456" not in str(embedded)


@pytest.mark.parametrize("provider", ["openai", "gemini"])
def test_a_body_that_does_not_decode_is_an_embedding_error_that_keeps_the_billed_calls(
    provider: str,
) -> None:
    kind = "openai" if provider == "openai" else "gemini"
    first = Replay(kind)
    answer = first.openai_answer(64) if kind == "openai" else first.gemini_answer(64)
    replay = Replay(kind, [httpx.Response(200, json=answer), bad_gzip()])
    embedder = BUILDERS[provider](replay)

    with pytest.raises(EmbeddingError) as raised:
        embedder.embed_with_usage(["net sales"] * 70, "document")

    assert str(raised.value) == f"{provider}: DecodingError"
    assert len(raised.value.calls) == 1
    assert raised.value.__context__ is None
    assert len(replay.requests) == 2


def test_the_client_the_job_builds_ignores_the_proxy_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid:3128")
    monkeypatch.setenv("ALL_PROXY", "http://proxy.invalid:3128")

    chosen = load_embedder(
        stack("openai", "text-embedding-3-large"), {"OPENAI_API_KEY": KEY}
    )

    assert isinstance(chosen, OpenAiEmbedder)
    assert chosen.client.trust_env is False


def test_gitleaks_scans_the_recorded_answers() -> None:
    config = tomllib.loads((Path(__file__).parents[4] / ".gitleaks.toml").read_text())
    fixture = "stack/runner/tests/catalog/fixtures/embeddings/openai_response.json"

    skipped = [
        pattern
        for allowlist in config["allowlists"]
        for pattern in allowlist.get("paths", [])
        if re.search(pattern, fixture)
    ]

    assert skipped == []
