"""Which measures the pinned anfra answers wrong beside each other.

anfra works out once which days or shops a filter leaves, by the first measure
that counts them, and uses that for every measure of the query. The api keeps
such measures in queries of their own (apps/api/src/services/shared-lists.ts)
and reads the same cases in shared-lists.test.ts. A case that fails here says
that anfra changed: one more it answers wrong, or one it now answers right, so
the api's rule can go.

A total the breakdown does not split is another cause of the same kind. The api
reads that one from the SQL anfra compiles (apps/api/src/services/lost-totals.ts),
so the cases under `totals` hold that SQL too. Needs docker and the pinned image;
the tests fail, never skip, without them.
"""

import itertools
import json
import re
from pathlib import Path
from typing import Any

import duckdb
import httpx
import pytest

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS

from .semantic_rules_support import (
    CHECKOUT,
    anfra_client,
    compiled_sql,
    write_files,
)

SHOP: dict[str, Any] = json.loads(
    (CHECKOUT / "apps/api/test/shared-lists-cases.json").read_text()
)
Rows = dict[Any, float | None]


def model(name: str, declared: dict[str, Any]) -> str:
    fields = "".join(
        f"  dimension {column} {{\n    label: '{column}'\n    type: '{kind}'\n"
        + ("    primary_key: true\n" if column == declared["key"] else "")
        + f"    definition: @sql {{{{ #SOURCE.{column} }}}} ;;\n  }}\n"
        for column, kind in declared["columns"].items()
    )
    return (
        f"Model {name} {{\n  type: 'table'\n  label: '{name}'\n"
        f"  data_source_name: 'serve'\n  table_name: 'main.{name}'\n{fields}}}\n"
    )


def repository(root: Path, day_first: bool) -> Path:
    """The shop, its joins over a range written from the day or from the fact."""
    named = [join for join in SHOP["joins"] if "name" in join]
    if day_first:
        named = [{**join, "from": join["to"], "to": join["from"]} for join in named]
    blocks = "".join(
        f"Relationship {join['name']} {{\n  type: 'many_to_many'\n"
        f"  from: r({join['from']})\n  to: r({join['to']})\n"
        f"  match: @aql {join['match']} ;;\n}}\n"
        for join in named
    )
    joins = "".join(
        f"    relationship({join['name']}, {str(join['active']).lower()}),\n"
        if "name" in join
        else f"    relationship({join['from']} > {join['to']}, "
        f"{str(join['active']).lower()}, 'one_way'),\n"
        for join in SHOP["joins"]
    )
    metrics = "".join(
        f"  metric {name} {{\n    label: '{name}'\n    type: 'number'\n"
        f"    definition: @aql {aql} ;;\n  }}\n"
        for name, aql in SHOP["metrics"].items()
    )
    write_files(
        root,
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": (
                "data_sources:\n  serve:\n    type: duckdb\n    connection:\n"
                "      path: /repo/shop.duckdb?access_mode=read_only\n"
            ),
            **{
                f"models/{name}.model.aml": model(name, declared)
                for name, declared in SHOP["models"].items()
            },
            "models/joins.aml": blocks,
            "datasets/shop.dataset.aml": (
                "Dataset shop {\n  label: 'Shop'\n  data_source_name: 'serve'\n"
                f"  models: [{', '.join(SHOP['models'])}]\n"
                f"  relationships: [\n{joins}  ]\n{metrics}}}\n"
            ),
        },
    )
    with duckdb.connect(str(root / "shop.duckdb")) as database:
        for name, declared in SHOP["models"].items():
            database.execute(f"create table {name} as {declared['rows']}")
    (root / "shop.duckdb").chmod(0o644)
    return root


def question(
    measures: tuple[str, ...], narrowed: str | None, breakdowns: tuple[str, ...]
) -> dict[str, Any]:
    days = SHOP["dates"]
    filters = [f"dates.day >= @{days['from']}", f"dates.day <= @{days['to']}"]
    if narrowed:
        filters.append(narrowed)
    parts = ", ".join(f"part{at}: {field}" for at, field in enumerate(breakdowns))
    query = (
        "explore { "
        + (f"dimensions {{ {parts} }} " if parts else "")
        + "measures { "
        + ", ".join(f"m{at}: {measure}" for at, measure in enumerate(measures))
        + f" }} filters {{ {', '.join(filters)} }} }}"
    )
    return {"dataset": "shop", "query": query, "lang": "aql"}


def answers(
    client: httpx.Client,
    measures: tuple[str, ...],
    narrowed: str | None,
    *breakdowns: str,
) -> dict[str, Rows]:
    """Each measure's value by the breakdowns', with nothing for no value."""
    asked = question(measures, narrowed, breakdowns)
    answer = client.post("/api/core.query", json={**asked, "page_size": 100})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    rows = body.get("result", body)["records"]
    start = len(breakdowns)
    return {
        measure: {
            tuple(row[:start]): float(row[start + at])
            for row in rows
            if row[start + at] is not None and float(row[start + at]) != 0
        }
        for at, measure in enumerate(measures)
    }


@pytest.mark.parametrize("day_first", [False, True])
def test_anfra_shares_a_list_between_measures_as_the_api_expects(
    tmp_path: Path, day_first: bool
) -> None:
    unexpected = {}
    with anfra_client(repository(tmp_path / "repo", day_first)) as client:
        valid = client.post("/api/core.validate", json={}).json()
        assert valid["valid"], json.dumps(valid, indent=1)
        for case in SHOP["cases"]:
            within = (case["filter"], *filter(None, [case["breakdown"]]))
            alone = {
                measure: answers(client, (measure,), *within)[measure]
                for measure in case["measures"]
            }
            assert any(alone.values()), case
            right = all(
                answers(client, order, *within) == alone
                for order in itertools.permutations(case["measures"])
            )
            if right != case["together"]:
                unexpected[case["why"]] = "right" if right else "wrong"
        mixed = SHOP["mixed"]
        whole = answers(client, (mixed["measure"],), mixed["filter"])
        parts = [
            answers(client, (part,), mixed["filter"])[part][()]
            for part in mixed["parts"]
        ]
        if whole[mixed["measure"]][()] == sum(part or 0 for part in parts):
            unexpected[mixed["why"]] = "right"
    assert unexpected == {}, "anfra now answers these differently"


def test_anfra_leaves_a_total_out_as_the_api_reads_from_its_sql(tmp_path: Path) -> None:
    unexpected = {}
    with anfra_client(repository(tmp_path / "repo", False)) as client:
        for case in SHOP["totals"]:
            measures = tuple(case["measures"])
            asked = question(measures, None, tuple(case["breakdowns"]))
            sql = compiled_sql(client, asked["dataset"], asked["query"])
            sql = " ".join(re.sub(r"--.*", "", sql).split())
            assert sql == case["sql"], case["why"]
            alone = {
                measure: answers(client, (measure,), None, *case["breakdowns"])[measure]
                for measure in measures
            }
            assert all(alone.values()), case
            right = answers(client, measures, None, *case["breakdowns"]) == alone
            if right != case["together"]:
                unexpected[case["why"]] = "right" if right else "wrong"
    assert unexpected == {}, "anfra now answers these differently"
