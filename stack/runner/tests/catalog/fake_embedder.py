"""Test doubles for the embedder: a deterministic embedder that needs no
provider, and a stand-in for the providers' HTTP endpoints that replays the
recorded answers in fixtures/embeddings (see the README there)."""

import hashlib
import json
import math
import re
from collections import deque
from collections.abc import Iterable
from pathlib import Path
from typing import Any, Literal

import httpx

from metrics_book.project import StackConfig, WarehouseConfig
from metrics_book_runner.catalog.embed import (
    DIMENSIONS,
    Embedded,
    GeminiEmbedder,
    OpenAiEmbedder,
)

FIXTURES = Path(__file__).parent / "fixtures" / "embeddings"
WORDS = re.compile(r"[a-z0-9_]+")
KEY = "test_value_not_a_real_key_7c1e"


class FakeEmbedder:
    """Hashes each word to one of 1,536 slots and normalises, so texts that
    share words are close and the same text always gives the same vector."""

    provider: Literal["openai", "gemini"] = "openai"
    model = "fake-words"
    dimensions: Literal[1536] = DIMENSIONS

    def embed(
        self, texts: list[str], purpose: Literal["document", "query"]
    ) -> list[list[float]]:
        return self.embed_with_usage(texts, purpose).vectors

    def embed_with_usage(
        self, texts: list[str], purpose: Literal["document", "query"]
    ) -> Embedded:
        words = [WORDS.findall(text.lower()) for text in texts]
        return Embedded(
            vectors=[self.vector(found) for found in words],
            tokens=sum(len(found) for found in words),
            tokens_estimated=False,
        )

    def vector(self, words: Iterable[str]) -> list[float]:
        slots = [0.0] * self.dimensions
        for word in words:
            digest = hashlib.sha256(word.encode()).digest()
            slots[int.from_bytes(digest[:4]) % self.dimensions] += 1.0
        length = math.sqrt(sum(slot * slot for slot in slots)) or 1.0
        return [slot / length for slot in slots]


def recorded(provider: str) -> dict[str, Any]:
    answer: dict[str, Any] = json.loads(
        (FIXTURES / f"{provider}_response.json").read_text()
    )
    return answer


class Replay:
    """An httpx handler that answers each request with the next scripted
    response (or raises the next scripted error), then with the recorded answer
    cut to the number of texts the request carried."""

    def __init__(
        self,
        provider: Literal["openai", "gemini"],
        script: Iterable[httpx.Response | Exception] = (),
        vector_length: int | None = None,
    ) -> None:
        self.provider = provider
        self.script = deque(script)
        self.vector_length = vector_length
        self.requests: list[httpx.Request] = []

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self))

    def bodies(self) -> list[dict[str, Any]]:
        bodies: list[dict[str, Any]] = [
            json.loads(request.content) for request in self.requests
        ]
        return bodies

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.script:
            scripted = self.script.popleft()
            if isinstance(scripted, Exception):
                raise scripted
            return scripted
        body = json.loads(request.content)
        if self.provider == "openai":
            return httpx.Response(200, json=self.openai_answer(len(body["input"])))
        return httpx.Response(200, json=self.gemini_answer(len(body["requests"])))

    def fit(self, vector: list[float]) -> list[float]:
        """The vector, repeated or cut to vector_length when one is set."""
        if self.vector_length is None:
            return vector
        return (vector * -(-self.vector_length // len(vector)))[: self.vector_length]

    def openai_answer(self, count: int) -> dict[str, Any]:
        answer = recorded("openai")
        items = answer["data"]
        answer["data"] = [
            {
                **items[i % len(items)],
                "index": i,
                "embedding": self.fit(items[i % len(items)]["embedding"]),
            }
            for i in range(count)
        ]
        tokens = answer["usage"]["prompt_tokens"] // len(items) * count
        answer["usage"] = {"prompt_tokens": tokens, "total_tokens": tokens}
        return answer

    def gemini_answer(self, count: int) -> dict[str, Any]:
        items = recorded("gemini")["embeddings"]
        return {
            "embeddings": [
                {"values": self.fit(items[i % len(items)]["values"])}
                for i in range(count)
            ]
        }


def stack(provider: str, model: str) -> StackConfig:
    return StackConfig(
        name="acme",
        format=1,
        core="0.1.0",
        warehouse=WarehouseConfig(type="duckdb", settings={}),
        secrets_provider="env",
        schedules=(),
        search_provider=provider,
        search_model=model,
        checks_off=(),
    )


def openai(replay: Replay, sleeps: list[float] | None = None) -> OpenAiEmbedder:
    return OpenAiEmbedder(
        "text-embedding-3-large",
        KEY,
        replay.client(),
        sleep=(sleeps if sleeps is not None else []).append,
    )


def gemini(replay: Replay, sleeps: list[float] | None = None) -> GeminiEmbedder:
    return GeminiEmbedder(
        "gemini-embedding-2",
        KEY,
        replay.client(),
        sleep=(sleeps if sleeps is not None else []).append,
    )
