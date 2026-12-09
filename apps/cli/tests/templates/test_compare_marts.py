import json
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from metrics_book import lake

SCRIPT = Path("templates/ecommerce/transform/scripts/compare_marts.py").resolve()
SAME = "select * from (values (1), (1), (null)) as rows(amount)"
TYPED = "select ?::varchar as id, ?::decimal(18,4) as amount, ?::double as rate"
SCHEMA = "select 1::decimal(18,4) as amount, 1 as other"
type Query = str | tuple[str, str, float] | None
type Result = tuple[int, dict[str, Any]]
type Compare = Callable[..., Result]


@pytest.fixture(params=[False, True], ids=["text", "json"])
def compare(tmp_path: Path, request: pytest.FixtureRequest) -> Compare:
    def run(a: Query, b: Query, *flags: str, exist: bool = False) -> Result:
        roots = [tmp_path / "first", tmp_path / "second"]
        for root, query in zip(roots, (a, b), strict=True):
            if exist:
                root.mkdir(exist_ok=True)
            if query is not None:
                # A kept build: its marts are tables of the lake beside it.
                folder = root / lake.FOLDER
                lake.prepare(folder)
                with lake.connect(folder) as db:
                    target = f"{lake.ALIAS}.{lake.SCHEMA}.fct_orders"
                    if isinstance(query, tuple):
                        db.execute(
                            f"create or replace table {target} as {TYPED}", list(query)
                        )
                    else:
                        db.execute(f"create or replace table {target} as {query}")
        command = [sys.executable, str(SCRIPT), *map(str, roots), *flags]
        result = subprocess.run(
            command + (["--json"] if request.param else []),
            capture_output=True,
            text=True,
            check=False,
        )
        assert not result.stderr, result.stderr
        if request.param:
            payload = json.loads(result.stdout)
        else:
            payload = dict(marts=[], errors=[])
            for line in result.stdout.splitlines():
                name, value = line.split(": ", 1)
                record = json.loads(value)
                if name == "rounding=12":
                    payload.update(record)
                else:
                    payload["marts" if "mart" in record else "errors"].append(record)
            if a is None and b is None:
                assert len(result.stdout.splitlines()) == 1
        return result.returncode, payload

    return run


@pytest.mark.parametrize(
    ("second", "rows", "only_a", "only_b"),
    [
        (SAME, 3, 0, 0),
        ("select * from (values (1), (2), (null)) as rows(amount)", 3, 1, 1),
        (None, None, 3, 0),
    ],
)
def test_counts(
    compare: Compare,
    second: Query,
    rows: int | None,
    only_a: int,
    only_b: int,
) -> None:
    status, payload = compare(SAME, second)
    assert status == int(bool(only_a or only_b))
    assert payload["marts"] == [
        dict(
            mart="fct_orders",
            rows_a=3,
            rows_b=rows,
            only_a=only_a,
            only_b=only_b,
            excused=[],
        )
    ]


@pytest.mark.parametrize(
    ("money", "rate", "expected"),
    [("1.00", 0.1 + 2.8e-17, 0), ("1.01", 0.1, 1), ("1.00", 0.100001, 1)],
)
def test_rounding_preserves_real_differences(
    compare: Compare, money: str, rate: float, expected: int
) -> None:
    status, payload = compare(
        ("old", "1.00", 0.1), ("new", money, rate), "--unstable", "fct_orders.id"
    )
    assert status == expected
    assert (payload["double_decimal_places"], payload["decimal_comparison"]) == (
        12,
        "exact",
    )
    mart = payload["marts"][0]
    assert mart["only_a"] == mart["only_b"] == expected
    if not expected:
        keys = ("column", "reason", "differing_rows", "only_a", "only_b", "rounding")
        assert [tuple(c[k] for k in keys) for c in mart["excused"]] == [
            ("id", "unstable", 1, 1, 1, None),
            ("rate", "double_rounding", 1, 1, 1, 12),
        ]


def test_flags_are_opt_in_repeatable_and_must_exist(
    compare: Compare,
) -> None:
    for flags in [
        (),
        ("--unstable", "fct_orders.missing"),
        ("--unstable", "missing.id"),
    ]:
        assert compare(("old", "1.00", 0.1), ("new", "1.00", 0.1), *flags)[0] == 1
    status, payload = compare(
        ("old", "1.00", 0.1),
        ("new", "1.01", 0.2),
        "--unstable",
        "fct_orders.id",
        "--unstable",
        "fct_orders.rate",
    )
    assert status == 1
    mart = payload["marts"][0]
    assert mart["only_a"] == mart["only_b"] == 1
    assert [c["column"] for c in mart["excused"]] == ["id", "rate"]


def test_excusing_all_columns_preserves_duplicates(compare: Compare) -> None:
    status, payload = compare(
        SAME, "select 2 as amount", "--unstable", "fct_orders.amount"
    )
    assert status == 1
    mart = payload["marts"][0]
    assert (mart["only_a"], mart["only_b"]) == (2, 0)


@pytest.mark.parametrize(
    ("first", "second"),
    [
        (SCHEMA, "select 1::decimal(18,4) as renamed, 1 as other"),
        (SCHEMA, "select 1::decimal(18,4) as other, 1 as amount"),
        (SCHEMA, "select 1::double as amount, 1 as other"),
        (SCHEMA, "select 1::decimal(18,2) as amount, 1 as other"),
        (SCHEMA, "select 1::decimal(18,4) as amount, 1 as other, 1 as extra"),
        (SCHEMA, "select 1::decimal(18,4) as amount"),
        ("select 1::double as amount", "select 1::decimal(18,4) as amount"),
        ("select 1 as amount", "select '1' as amount"),
        (
            "select date '2026-01-01' as amount",
            "select timestamp '2026-01-01' as amount",
        ),
        ("select true as amount", "select 1 as amount"),
    ],
)
def test_schema_changes_are_reported(compare: Compare, first: str, second: str) -> None:
    status, payload = compare(first, second)
    assert status == 1
    mart = payload["marts"][0]
    assert mart["schema_a"] != mart["schema_b"]


@pytest.mark.parametrize("exist", [False, True])
def test_no_marts_is_a_difference(compare: Compare, exist: bool) -> None:
    status, payload = compare(None, None, exist=exist)
    assert status == 1
    assert payload["errors"][0]["code"] == "comparison.no_marts"
    assert payload["errors"][0]["value"] == 0
    assert payload["errors"][0]["rule"] == "No marts were compared."
