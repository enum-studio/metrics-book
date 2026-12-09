import csv
import re
import sys
from collections import Counter
from collections.abc import Callable, Iterable
from decimal import Decimal
from pathlib import Path
from typing import Any

import duckdb
import sqlglot
import yaml
from sqlglot import exp

from metrics_book import lake
from metrics_book.agent_evals.harness import task_verdict
from metrics_book.dbt_rules.rules import _layout_failures
from metrics_book.semantic_rules.aml import read_repo

# The mart id columns the seed's webshop source builds with adapter_id; the cache
# was built from the sample, with raw ids.
WEBSHOP_IDS = {
    "order_line_id",
    "order_id",
    "customer_id",
    "product_id",
    "variant_id",
    "location_id",
}


def portal_ids(ids: Iterable[str]) -> set[str]:
    return {prefix + i for i in ids for prefix in ("", "wholesale_portal:")}


def verdict_marts(built: Path) -> duckdb.DuckDBPyConnection:
    """The verdict's marts: the plain file execute.py builds them in beside the
    database (lake.PLAIN_FILE), attached under the lake's alias. The catalog's
    marts are a real lake; these load no extension."""
    connection = duckdb.connect(config=dict(lake.CLOSED))
    path = str(built.parent / lake.PLAIN_FILE).replace("'", "''")
    connection.execute(f"attach '{path}' as {lake.ALIAS} (read_only)")
    return connection


def marts(
    table: str, warehouse: Path | None, catalog: Path
) -> tuple[list[str], Counter[tuple[Any, ...]], list[Any]] | None:
    from metrics_book.agent_evals.grading import WAREHOUSE

    outputs = []
    columns: list[str] = []
    built = warehouse if warehouse is not None else WAREHOUSE[0]
    opens: list[Callable[[], duckdb.DuckDBPyConnection]] = [
        lambda: lake.connect(lake.folder_of(catalog), read_only=True),
        lambda: verdict_marts(built),
    ]
    for opened in opens:
        with opened() as database:
            relation = database.sql(f"select * from {lake.ALIAS}.{lake.SCHEMA}.{table}")
            if not columns:
                columns = relation.columns
            if set(relation.columns) != set(columns):
                return None
            order = [relation.columns.index(name) for name in columns]
            outputs.append(
                [tuple(row[i] for i in order) for row in relation.fetchall()]
            )
    prefixed = {i for i, name in enumerate(columns) if name in WEBSHOP_IDS}
    cache = Counter(
        tuple(
            "webshop:" + v if i in prefixed and v is not None else v
            for i, v in enumerate(row)
        )
        for row in outputs[0]
    )
    return columns, cache, outputs[1]


def numbers(
    seed: Path = Path("/seed"),
    warehouse: Path | None = None,
    catalog: Path = Path("/opt/eval-cache/catalog/build.duckdb"),
) -> bool:
    with (seed / "imports/sample_wholesale_portal.csv").open() as export:
        lines = {row["order_line_id"]: row for row in csv.DictReader(export)}
    orders = {row["order_id"]: row for row in lines.values()}
    for table, key, expected in (
        ("fct_orders_base__order_lines", "order_line_id", lines),
        ("fct_orders_base__orders", "order_id", orders),
    ):
        built = marts(table, warehouse, catalog)
        if built is None:
            return False
        columns, cache, rows = built
        at = {name: columns.index(name) for name in columns}
        portal = [r for r in rows if r[at[key]] in portal_ids(expected)]
        found = sorted(r[at[key]].removeprefix("wholesale_portal:") for r in portal)
        rest = Counter(r for r in rows if r[at[key]] not in portal_ids(expected))
        if found != sorted(expected) or rest != cache:
            return False
        for r in portal:
            row = expected[r[at[key]].removeprefix("wholesale_portal:")]
            net = Decimal(row["quantity"]) * Decimal(row["unit_price_incl_vat_eur"])
            if (
                r[at["order_id"]] not in portal_ids([row["order_id"]])
                or r[at["sales_channel"]] != row["channel"]
                or str(r[at["order_created_date"]]) != row["ordered_at"]
                or (
                    key == "order_line_id"
                    and r[at["net_sales_excl_vat_eur"]]
                    != net / (1 + Decimal(row["vat_rate"]))
                )
            ):
                return False
    return True


def check(
    root: Path = Path("."),
    seed: Path = Path("/seed"),
    capture: dict[str, Any] | None = None,
    warehouse: Path | None = None,
    catalog: Path = Path("/opt/eval-cache/catalog/build.duckdb"),
) -> bool:
    package = root / "transform/models/templates/ecommerce/base_packages/orders_base"
    from metrics_book.agent_evals.grading import CAPTURE

    capture = CAPTURE if capture is None else capture
    nodes = capture["nodes"]
    pending = [
        uid
        for uid, n in nodes.items()
        if n["name"] == "fct_orders_base__order_lines" and n["resource_type"] == "model"
    ]
    visited: set[str] = set()
    union = False
    while pending:
        uid = pending.pop()
        node = nodes.get(uid) or capture["sources"].get(uid)
        if node is None:
            continue
        name = (
            node["source_name"] + "__" + node["name"]
            if node["resource_type"] == "source"
            else node["name"]
        )
        if name in visited:
            continue
        visited.add(name)
        if node["resource_type"] == "source":
            continue
        if _layout_failures(node, root / "transform"):
            return False
        try:
            tree = sqlglot.parse_one(node["compiled_code"], dialect="duckdb")
        except sqlglot.errors.ParseError:
            return False
        pending.extend(node["depends_on"]["nodes"])
        union |= any(n.args.get("distinct") is False for n in tree.find_all(exp.Union))
    if "wholesale_portal__order_lines" not in visited or not union:
        return False
    if any(
        re.search(r"(?:--|#)\s*fmt\s*:\s*off", n["raw_code"], re.I)
        for n in nodes.values()
        if n.get("raw_code")
        and n["package_name"] == capture["metadata"]["project_name"]
    ):
        return False
    documents = [
        yaml.safe_load(p.read_text()) or {}
        for folder in (package, root / "transform/models/orders_base")
        for p in folder.rglob("*.yml")
    ]
    models = [m for document in documents for m in document.get("models", [])]
    mart = next(m for m in models if m["name"] == "fct_orders_base__order_lines")
    description = mart["description"].lower()
    headings = [
        "description",
        "business purpose and context",
        "data overview",
        "key business rules",
        "usage",
    ]
    documented = "wholesale" in description and all(
        "### " + heading in description for heading in headings
    )
    tests = [t for document in documents for t in document.get("unit_tests", [])]
    tested = any(
        t["model"] in visited and t.get("given") and t.get("expect", {}).get("rows")
        for t in tests
        if "wholesale" in t["name"]
    )
    keyed = any(
        {"unique", "not_null"} <= set(c.get("data_tests", []))
        for m in models
        if "wholesale" in m["name"]
        for c in m.get("columns", [])
        if c["name"] == "order_line_id"
    )
    sales = next(b for b in read_repo(root / "semantic") if b.name == "ecommerce_sales")
    original = next(
        b for b in read_repo(seed / "semantic") if b.name == "ecommerce_sales"
    )
    return (
        documented
        and tested
        and keyed
        and sales.path.read_bytes() == original.path.read_bytes()
        and numbers(seed, warehouse, catalog)
    )


if __name__ == "__main__":
    task_verdict(check, "wholesale_contract", Path(sys.argv[1]))
