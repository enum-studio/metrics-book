"""Embeds catalog documents with the operator's own OpenAI or Gemini key.

The key reaches one place, the provider's request header. It is never in a URL,
a body, a log line, an exception message or a repr; an error names the provider
and the status, never the answer's text, which can echo the input.
"""

import json
import time
from collections.abc import Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal, Protocol
from urllib.parse import quote

import httpx
from psycopg import Connection

from metrics_book.project import StackConfig
from metrics_book.text import cut

DIMENSIONS: Literal[1536] = 1536
BATCH_SIZE = 64
# OpenAI takes at most 8,192 tokens a text; a count past a full batch of them is
# a bad answer, and the ceiling keeps embedding_usage.tokens inside its integer.
MAX_TOKENS_PER_BATCH = BATCH_SIZE * 8192
# A token holds at least one byte in every script, so a text of this many bytes
# stays under the 8,192 tokens both priced models take, Gemini's prefix
# included, and a request of this many under OpenAI's 300,000.
INPUT_BYTES = 8_000
REQUEST_BYTES = 300_000
TRIES = 4
BACKOFF_SECONDS = (1.0, 2.0, 4.0)
TIMEOUT_SECONDS = 30.0
RETRIED_STATUSES = frozenset({429, 500, 502, 503, 504})
PRICES_FILE = Path(__file__).with_name("embedding_prices.json")
OPENAI_URL = "https://api.openai.com/v1/embeddings"
GEMINI_URL = (
    "https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents"
)
KEY_NAMES = {"openai": "OPENAI_API_KEY", "gemini": "GEMINI_API_KEY"}
GEMINI_PREFIXES = {
    "document": "title: none | text: {text}",
    "query": "task: search result | query: {text}",
}

Provider = Literal["openai", "gemini"]
Purpose = Literal["document", "query"]


class EmbeddingError(Exception):
    """A provider refused, failed or answered in a shape we do not accept.

    calls holds the requests the provider answered before the failure, which it
    billed, so the caller can still record them.
    """

    calls: tuple["Call", ...] = ()


@dataclass(frozen=True)
class Call:
    """One billed provider attempt, with tokens and measured elapsed milliseconds."""

    tokens: int
    tokens_estimated: bool
    duration_ms: int


@dataclass(frozen=True)
class Embedded:
    vectors: list[list[float]] = field(repr=False)
    tokens: int
    tokens_estimated: bool
    calls: tuple[Call, ...] = ()


class Embedder(Protocol):
    @property
    def provider(self) -> Provider: ...

    @property
    def model(self) -> str: ...

    @property
    def dimensions(self) -> Literal[1536]: ...

    def embed(self, texts: list[str], purpose: Purpose) -> list[list[float]]: ...

    def embed_with_usage(self, texts: list[str], purpose: Purpose) -> Embedded: ...


def price_per_million_tokens(provider: str, model: str) -> int:
    """Integer micro-dollars per million input tokens, from embedding_prices.json."""
    prices = json.loads(PRICES_FILE.read_text())
    try:
        price = prices[provider][model]["micro_usd_per_million_tokens"]
    except KeyError:
        raise EmbeddingError(
            f"{PRICES_FILE.name} has no price for {provider} {model}; add one with "
            "its source and date, or set search.model in stack.yml to a priced model"
        ) from None
    if type(price) is not int or price <= 0:
        raise EmbeddingError(
            f"{PRICES_FILE.name}: the price of {provider} {model} must be a positive "
            "integer number of micro-dollars"
        )
    return price


def cost_micro_usd(tokens: int, price: int) -> int:
    """What tokens cost at price micro-dollars per million, rounded up."""
    return -(-tokens * price // 1_000_000)


def _sent(texts: list[str]) -> list[str]:
    """The texts as a provider gets them. One too long for it is cut here and
    nowhere else: the stored search text and its digest stay whole, so a cut
    text is not embedded again."""
    return [cut(text, INPUT_BYTES, in_bytes=True) for text in texts]


def _batches(texts: list[str]) -> Iterator[list[str]]:
    batch: list[str] = []
    size = 0
    for text in texts:
        weight = len(text.encode("utf-8", "replace"))
        if batch and (len(batch) == BATCH_SIZE or size + weight > REQUEST_BYTES):
            yield batch
            batch, size = [], 0
        batch.append(text)
        size += weight
    if batch:
        yield batch


def _estimate(texts: list[str], duration_ms: int) -> Call:
    """The tokens of texts as characters over 4, rounded up, for an answer that
    is billed but states no count (docs/decisions/catalog.md)."""
    return Call(
        sum(-(-len(text) // 4) for text in texts),
        tokens_estimated=True,
        duration_ms=duration_ms,
    )


def _post(
    client: httpx.Client,
    provider: Provider,
    url: str,
    headers: Mapping[str, str],
    body: object,
    sleep: Callable[[float], None],
) -> tuple[httpx.Response, int]:
    """The provider's 2xx answer. Errors are raised outside any except block, so
    no httpx exception, which holds the request and its key, is kept as context."""
    last = "no answer"
    for attempt in range(TRIES):
        if attempt:
            sleep(BACKOFF_SECONDS[attempt - 1])
        unreadable = ""
        started = time.monotonic_ns()
        try:
            response = client.post(url, headers=headers, json=body)
        except httpx.TransportError as error:
            last = type(error).__name__
            continue
        except httpx.HTTPError as error:
            unreadable = type(error).__name__
        if unreadable:
            raise EmbeddingError(f"{provider}: {unreadable}")
        if response.is_success:
            return response, (time.monotonic_ns() - started) // 1_000_000
        if response.status_code not in RETRIED_STATUSES:
            raise EmbeddingError(
                f"{provider}: HTTP {response.status_code}, not retried; check "
                f"{KEY_NAMES[provider]} and search.model in stack.yml"
            )
        last = f"HTTP {response.status_code}"
    raise EmbeddingError(
        f"{provider}: still failing after {TRIES} tries (last: {last})"
    )


def _json(provider: Provider, response: httpx.Response) -> object:
    answer: object = None
    readable = True
    try:
        answer = response.json()
    except ValueError:
        readable = False
    if not readable:
        raise EmbeddingError(
            f"{provider}: the answer is not JSON, not the documented shape"
        )
    return answer


def _embedded(vectors: list[list[float]], calls: list[Call]) -> Embedded:
    return Embedded(
        vectors,
        tokens=sum(call.tokens for call in calls),
        tokens_estimated=any(call.tokens_estimated for call in calls),
        calls=tuple(calls),
    )


def _list(provider: Provider, value: object, what: str) -> list[object]:
    if not isinstance(value, list):
        raise EmbeddingError(f"{provider}: {what} is not the documented shape")
    return value


def _object(provider: Provider, value: object, what: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise EmbeddingError(f"{provider}: {what} is not the documented shape")
    return value


def _index(provider: Provider, item: dict[str, object]) -> int:
    index = item.get("index")
    if type(index) is not int:
        raise EmbeddingError(f"{provider}: a data entry has no integer index")
    return index


def _vector(provider: Provider, value: object) -> list[float]:
    numbers = _list(provider, value, "a vector")
    if len(numbers) != DIMENSIONS:
        raise EmbeddingError(
            f"{provider}: a vector has {len(numbers)} values; the catalog stores "
            f"{DIMENSIONS}"
        )
    vector: list[float] = []
    for number in numbers:
        if isinstance(number, bool) or not isinstance(number, int | float):
            raise EmbeddingError(f"{provider}: a vector holds a non-number")
        vector.append(float(number))
    return vector


def _count(provider: Provider, found: int, texts: int) -> None:
    if found != texts:
        raise EmbeddingError(f"{provider}: {found} vectors for {texts} texts")


class OpenAiEmbedder:
    provider: Provider = "openai"
    dimensions: Literal[1536] = DIMENSIONS

    def __init__(
        self,
        model: str,
        api_key: str,
        client: httpx.Client,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.model = model
        self.client = client
        self._api_key = api_key
        self._sleep = sleep

    def __repr__(self) -> str:
        return f"OpenAiEmbedder(model={self.model!r})"

    def embed(self, texts: list[str], purpose: Purpose) -> list[list[float]]:
        return self.embed_with_usage(texts, purpose).vectors

    def embed_with_usage(self, texts: list[str], purpose: Purpose) -> Embedded:
        vectors: list[list[float]] = []
        calls: list[Call] = []
        try:
            for batch in _batches(_sent(texts)):
                response, duration_ms = _post(
                    self.client,
                    self.provider,
                    OPENAI_URL,
                    {"Authorization": f"Bearer {self._api_key}"},
                    {
                        "model": self.model,
                        "input": batch,
                        "dimensions": DIMENSIONS,
                        "encoding_format": "float",
                    },
                    self._sleep,
                )
                # Billed from here on, so an answer whose count cannot be read
                # is still recorded, as an estimate.
                try:
                    answer = _object(
                        self.provider, _json(self.provider, response), "the answer"
                    )
                    calls.append(
                        Call(
                            self._tokens(answer),
                            tokens_estimated=False,
                            duration_ms=duration_ms,
                        )
                    )
                except EmbeddingError:
                    calls.append(_estimate(batch, duration_ms))
                    raise
                vectors += self._ordered(answer, len(batch))
        except EmbeddingError as error:
            error.calls = tuple(calls)
            raise
        return _embedded(vectors, calls)

    def _tokens(self, answer: dict[str, object]) -> int:
        usage = _object(self.provider, answer.get("usage"), "usage")
        tokens = usage.get("prompt_tokens")
        if type(tokens) is not int or not 0 <= tokens <= MAX_TOKENS_PER_BATCH:
            raise EmbeddingError(
                f"{self.provider}: usage.prompt_tokens is not a plausible count"
            )
        return tokens

    def _ordered(self, answer: dict[str, object], count: int) -> list[list[float]]:
        entries = [
            (
                _index(self.provider, item),
                _vector(self.provider, item.get("embedding")),
            )
            for item in (
                _object(self.provider, entry, "a data entry")
                for entry in _list(self.provider, answer.get("data"), "data")
            )
        ]
        _count(self.provider, len(entries), count)
        entries.sort(key=lambda entry: entry[0])
        if [index for index, _ in entries] != list(range(count)):
            raise EmbeddingError(
                f"{self.provider}: the data entries do not number 0 to {count - 1}"
            )
        return [vector for _, vector in entries]


class GeminiEmbedder:
    provider: Provider = "gemini"
    dimensions: Literal[1536] = DIMENSIONS

    def __init__(
        self,
        model: str,
        api_key: str,
        client: httpx.Client,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.model = model
        self.client = client
        self._api_key = api_key
        self._sleep = sleep

    def __repr__(self) -> str:
        return f"GeminiEmbedder(model={self.model!r})"

    def embed(self, texts: list[str], purpose: Purpose) -> list[list[float]]:
        return self.embed_with_usage(texts, purpose).vectors

    def embed_with_usage(self, texts: list[str], purpose: Purpose) -> Embedded:
        # The model takes no task type, so the task goes in the text itself.
        prefixed = [GEMINI_PREFIXES[purpose].format(text=text) for text in _sent(texts)]
        url = GEMINI_URL.format(model=quote(self.model, safe=""))
        vectors: list[list[float]] = []
        calls: list[Call] = []
        try:
            for batch in _batches(prefixed):
                response, duration_ms = _post(
                    self.client,
                    self.provider,
                    url,
                    {"x-goog-api-key": self._api_key},
                    {
                        "requests": [
                            {
                                "model": f"models/{self.model}",
                                "content": {"parts": [{"text": text}]},
                                "output_dimensionality": DIMENSIONS,
                            }
                            for text in batch
                        ]
                    },
                    self._sleep,
                )
                # The answer carries no token count, so every call is an estimate.
                calls.append(_estimate(batch, duration_ms))
                answer = _object(
                    self.provider, _json(self.provider, response), "the answer"
                )
                items = _list(self.provider, answer.get("embeddings"), "embeddings")
                _count(self.provider, len(items), len(batch))
                for item in items:
                    values = _object(self.provider, item, "an embedding").get("values")
                    vectors.append(_vector(self.provider, values))
        except EmbeddingError as error:
            error.calls = tuple(calls)
            raise
        return _embedded(vectors, calls)


def load_embedder(stack: StackConfig, environ: Mapping[str, str]) -> Embedder | None:
    """The named embedder, or None without a provider or its key.

    Raises EmbeddingError for a provider or model embedding_prices.json does not
    price, so a cost is never guessed.
    """
    provider = stack.search_provider
    if provider == "":
        return None
    if provider == "openai":
        key = environ.get("OPENAI_API_KEY")
    elif provider == "gemini":
        key = environ.get("GEMINI_API_KEY")
    else:
        raise EmbeddingError(
            f"{PRICES_FILE.name} has no provider {provider}; search.provider in "
            "stack.yml is openai or gemini"
        )
    if not key:
        return None
    price_per_million_tokens(provider, stack.search_model)
    # No redirects (x-goog-api-key would follow one) and no proxy variables.
    client = httpx.Client(
        timeout=TIMEOUT_SECONDS, follow_redirects=False, trust_env=False
    )
    if provider == "openai":
        return OpenAiEmbedder(stack.search_model, key, client)
    return GeminiEmbedder(stack.search_model, key, client)


def record_usage(
    connection: Connection,
    embedder: Embedder,
    calls: Iterable[Call],
    purpose: Purpose,
    *,
    run_id: str | None = None,
    request_id: str | None = None,
) -> None:
    """Counts each provider request in embedding_usage at the model's price.

    Pass Embedded.calls after a success and EmbeddingError.calls after a failure.
    Documents name run_id; query callers use api_rw and request_id.
    """
    price = price_per_million_tokens(embedder.provider, embedder.model)
    if purpose == "document" and request_id is None:
        statement = (
            "insert into embedding_usage (provider, model, purpose, tokens, "
            "tokens_estimated, cost_micro_usd, duration_ms, run_id) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s)"
        )
        causes: tuple[str | None, ...] = (run_id,)
    elif purpose == "query" and run_id is None:
        statement = (
            "insert into embedding_usage (provider, model, purpose, tokens, "
            "tokens_estimated, cost_micro_usd, duration_ms, request_id) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s)"
        )
        causes = (request_id,)
    else:
        # Let column grants and constraints refuse an extra or mismatched cause.
        statement = (
            "insert into embedding_usage (provider, model, purpose, tokens, "
            "tokens_estimated, cost_micro_usd, duration_ms, run_id, request_id) "
            "values (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
        )
        causes = (run_id, request_id)
    for call in calls:
        connection.execute(
            statement,
            (
                embedder.provider,
                embedder.model,
                purpose,
                call.tokens,
                call.tokens_estimated,
                cost_micro_usd(call.tokens, price),
                call.duration_ms,
                *causes,
            ),
        )
