"""Replies recorded from the pinned anfra image on 18 November 2026.

Set MB_RECORD_ANFRA=1 on the three test files to refresh real replies and image.
Compile checks share one reply per status/NO_SLICE
shape, since their SQL and column metadata are not parsed. Query and validation
replies retain their complete output. Cases absent from the cassette run real
anfra, including the missing-date valid:false refusal and the missing-Parquet
error that exercises query_error. The right-tree and build proofs parse real
query records; the valid root, missing column, report metric and filter field
proofs parse real validation diagnostics and reports.
"""

import importlib
import json
import os
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from subprocess import CompletedProcess

import pytest

from metrics_book.dev.images import base_images

CASSETTE = Path(__file__).with_name("anfra_answers.jsonl")
COMPOSE = Path(__file__).resolve().parents[3] / "stack/compose.yml"

MODULES = {
    "metric_values": "metrics_book.checks.metric_values",
    "template_semantics": "metrics_book.template_semantics.check",
    "anfra_check": "metrics_book.anfra_check.check",
}


@contextmanager
def canned_answers(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> Iterator[None]:
    rows = iter(CASSETTE.read_text().splitlines())
    recorded_image = json.loads(next(rows))
    replies = json.loads(next(rows))
    cases = dict(json.loads(row) for row in rows)
    area = request.node.path.parent.name
    key = f"{area}::{request.node.name}"
    if key not in cases:
        yield
        return
    recording = os.environ.get("MB_RECORD_ANFRA") == "1"
    image = base_images(COMPOSE)["anfra"]
    assert recording or recorded_image == image, "Run MB_RECORD_ANFRA=1 uv run pytest"
    calls = iter(cases[key])
    recorded_calls: list[tuple[list[str], int]] = []

    def answer(container: str, *words: str) -> CompletedProcess[str]:
        if recording:
            result = real(container, *words)
            index = len(replies)
            replies.append([result.returncode, result.stdout, result.stderr])
            recorded_calls.append((list(words), index))
        else:
            expected, index = next(calls)
            assert list(words) == expected
        code, stdout, stderr = replies[index]
        return CompletedProcess(words, code, stdout, stderr)

    @contextmanager
    def serving(_image: str, repo: Path, _mounts: Sequence[Path] = ()) -> Iterator[str]:
        yield str(repo)

    module = importlib.import_module(MODULES[area])
    real = module.run_anfra
    if not recording:
        monkeypatch.setattr(module, "require_image", lambda _image: None)
        monkeypatch.setattr(module, "serving", serving)
    monkeypatch.setattr(module, "run_anfra", answer)
    yield
    if not recording:
        assert list(calls) == [], f"{key}: unused recorded calls"
    if recording:
        cases[key] = recorded_calls
        lines = map(json.dumps, [image, replies, *cases.items()])
        CASSETTE.write_text("\n".join(lines) + "\n")
