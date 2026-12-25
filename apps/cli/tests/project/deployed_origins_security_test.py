"""Where a feed's credential is sent: Python must name the origin the api names, and
refuse what it refuses. The cases are shared, so the two cannot drift apart unseen."""

import json
from pathlib import Path
from typing import Any

import pytest

from metrics_book.project import ProjectError
from metrics_book.project.app_origins import deployed_origins
from metrics_book.project.apps import bare_origin

CASES: list[dict[str, Any]] = json.loads(
    (
        Path(__file__).resolve().parents[4] / "stack/tests/fixtures/app_origins.json"
    ).read_text()
)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_the_shared_cases(case: dict[str, Any]) -> None:
    frontends = {
        origin: each["name"]
        for each in case["frontends"]
        for url in (*each.get("origins", ()), *each["redirect_uris"])
        if (origin := bare_origin(url))
    }
    given = (case["apps"], case["value"], case["public_base_url"], frontends)
    if "origins" in case:
        found = deployed_origins(*given)
        assert {name: at.origin for name, at in found.items()} == case["origins"]
        assert [name for name, at in found.items() if at.local] == [
            name for name, origin in case["origins"].items() if "http://" in origin
        ]
        return
    with pytest.raises(ProjectError) as refused:
        deployed_origins(*given)
    assert case["refused"] in str(refused.value)


@pytest.mark.parametrize(
    "value",
    ["purchasing=https://user:synthetic-pass@purchasing.example.com", "synthetic-pass"],
)
def test_a_refusal_never_repeats_the_address(value: str) -> None:
    with pytest.raises(ProjectError) as refused:
        deployed_origins(
            {"purchasing": "https://purchasing.example.com"},
            value,
            "https://metrics.example.com",
            {},
        )
    assert "synthetic-pass" not in str(refused.value)
