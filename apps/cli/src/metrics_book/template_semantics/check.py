"""Proves a template's metric tree and golden queries on the marts of its dev build.

The dev build serves a catalog of views over Parquet files, and the manifest names
the catalog by path and the views name the Parquet by path, so the container gets
the folder that holds each mounted at its own path.
"""

import math
import tempfile
from collections.abc import Callable, Sequence
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import yaml

from metrics_book.anfra_check.check import anfra_image, stage
from metrics_book.anfra_check.container import require_image, run_anfra, serving
from metrics_book.result_values import calendar_date
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, read_repo
from metrics_book.semantic_rules.golden import read_golden
from metrics_book.template_semantics.tree import (
    TREE_FILE,
    read_tree,
    structure_problems,
)

MONEY, RATE = Decimal("0.01"), Decimal("0.000001")  # a cent; a rate to 1e-6


class QueryError(Exception):
    """anfra could not answer a query, in one line."""


def query_error(stderr: str) -> str:
    """Why anfra could not answer, in one line. The pinned anfra writes a YAML
    document whose `error.message` says it; a plain line is taken as it is."""
    try:
        document = yaml.safe_load(stderr) if stderr.startswith("---") else None
    except yaml.YAMLError:
        # Not one YAML document: report its first line, as for a plain reply.
        document = None
    error = document.get("error") if isinstance(document, dict) else None
    if isinstance(error, dict) and error.get("message"):
        return " ".join(str(error["message"]).split())
    lines = [
        line
        for line in stderr.removeprefix("Error: ").strip().splitlines()
        if line.strip() not in ("---", "...")
    ]
    return lines[0] if lines else "anfra said nothing"


def check_semantic(
    root: Path, built: Callable[[], tuple[Path, Sequence[Path]]]
) -> tuple[list[str], str]:
    """The problems with root's tree and golden queries, a line each, and a summary,
    on the marts built() makes: it returns the duckdb file that serves them and the
    folders anfra needs for it, the catalog's and its published generation's, each
    mounted read-only. A tree wrong without data stops before the build."""
    blocks = read_repo(root)
    metrics = {f.name: f for b in blocks for f in b.fields if f.kind == "metric"}
    tree, problems = read_tree(root) if (root / TREE_FILE).is_file() else (None, [])
    golden, found = read_golden(root)
    problems += [error for _, error in found]
    if tree:
        problems += structure_problems(tree, metrics)
    edges = [e for e in tree["edges"] if e["operator"] != "influences"] if tree else []
    if problems or not (edges or golden):
        return problems, "stopped before the queries" if problems else "nothing to run"
    image = anfra_image(root)
    require_image(image)
    database, mounts = built()
    with tempfile.TemporaryDirectory(prefix="mb-template-semantics-") as folder:
        repo = Path(folder)
        stage(root, repo, database)
        with serving(image, repo, mounts) as container:
            month = tree.get("month_dimension") if tree else None
            prover = Prover(container, blocks, metrics, month)
            problems += [p for edge in edges for p in prover.prove_edge(edge)]
            problems += [p for entry in golden for p in prover.prove_golden(entry)]
    return problems, (
        f"{len(edges)} arithmetic edges: {prover.rebuilt} months rebuilt, "
        f"{prover.skipped} skipped where a divisor is zero or a value is missing; "
        f"{len(golden)} golden queries run"
    )


class Prover:
    def __init__(
        self,
        container: str,
        blocks: tuple[AmlBlock, ...],
        metrics: dict[str, AmlField],
        month_dimension: str | None = None,
    ) -> None:
        self.container, self.blocks, self.metrics = container, blocks, metrics
        self.month_dimension = month_dimension
        self.columns: list[dict[str, Any]] = []
        self.rebuilt = self.skipped = 0

    def ask(self, dataset: str, aql: str) -> list[list[Any]]:
        answer = run_anfra(self.container, "query", "--dataset", dataset, aql)
        if answer.returncode:
            raise QueryError(query_error(answer.stderr))
        parsed = yaml.safe_load(answer.stdout)
        self.columns = parsed["columns"]
        rows: list[list[Any]] = parsed["result"]["records"]
        return rows

    def by_month(self, names: list[str]) -> dict[str, dict[str, Decimal | None]]:
        """Metrics of one dataset by the month of its date dimension that is a key."""
        owner = self.metrics[names[0]].owner
        models = next(b.models for b in self.blocks if b.name == owner)
        dates = [
            f"{f.owner}.{f.name}"
            for b in self.blocks
            if b.name in models
            for f in b.fields
            if f.type == "date" and f.primary_key
        ]
        if len(dates) > 1 and self.month_dimension in dates:
            dates = [self.month_dimension]
        if len(dates) != 1:
            many = f"{owner} has {len(dates)} date dimensions that are keys"
            if len(dates) > 1:
                many += (
                    f", and month_dimension {self.month_dimension} is not one of them"
                    if self.month_dimension
                    else "; name month_dimension in metric_tree.yml"
                )
            raise QueryError(many)
        aql = f"explore {{ dimensions {{ month: {dates[0]} | month() }} "
        rows = self.ask(owner, aql + f"measures {{ {', '.join(names)} }} }}")
        try:
            days = [calendar_date(row[0]) for row in rows]
        except (TypeError, ValueError):
            raise QueryError("The monthly query answered an invalid date") from None
        if len(days) != len(set(days)):
            raise QueryError("The monthly query answered two points on the same day")
        return {
            name: {
                day: None if row[i] is None else Decimal(row[i])
                for day, row in zip(days, rows, strict=True)
            }
            for i, name in enumerate(names, 1)
        }

    def prove_edge(self, edge: dict[str, Any]) -> list[str]:
        """The parent of an arithmetic edge rebuilt from its children, by month."""
        parent, children = edge["parent"], edge["children"]
        names = [parent, *(c["metric"] for c in children)]
        terms = (("-" if c.get("sign", 1) < 0 else "") + c["metric"] for c in children)
        label = f"{parent} = {edge['operator']}({', '.join(terms)})"
        values: dict[str, dict[str, Decimal | None]] = {}
        try:
            for owner in dict.fromkeys(self.metrics[n].owner for n in names):
                in_owner = [n for n in names if self.metrics[n].owner == owner]
                values |= self.by_month(in_owner)
        except QueryError as error:
            return [f"{label}: {error}"]
        tolerance = MONEY if "unit:money" in self.metrics[parent].tags else RATE
        problems = []
        for month in sorted({m for v in values.values() for m in v}):
            parent_value = values[parent].get(month)
            have = [values[c["metric"]].get(month) for c in children]
            known = [v for v in have if v is not None]
            ratio = edge["operator"] == "ratio"
            if (
                parent_value is None
                or len(known) < len(have)
                or (ratio and not known[1])
            ):
                self.skipped += 1
                continue
            self.rebuilt += 1
            built = rebuild(edge, known)
            if abs(parent_value - built) > tolerance:
                problems.append(
                    f"{label}: {month}: {parent} is {parent_value}, "
                    f"its children give {built}"
                )
        return problems

    def prove_golden(self, entry: dict[str, Any]) -> list[str]:
        where = f'{entry["file"]}: "{entry["question"]}"'
        try:
            rows = self.ask(entry["dataset"], entry["aql"])
        except QueryError as error:
            return [f"{where}: {error}"]
        expected = entry["expected"]
        if len(rows) != len(expected):
            return [f"{where}: expected {len(expected)} rows, got {len(rows)}"]
        tolerance = Decimal(str(entry.get("tolerance", 0)))
        return [
            f"{where}: row {n}: expected {want}, got {got}"
            for n, (want, got) in enumerate(zip(expected, rows, strict=True), 1)
            if not close(want, got, tolerance, self.columns)
        ]


def rebuild(edge: dict[str, Any], values: list[Decimal]) -> Decimal:
    if edge["operator"] == "ratio":
        return values[0] / values[1]
    if edge["operator"] == "product":
        return math.prod(values, start=Decimal(1))
    signs = (c.get("sign", 1) for c in edge["children"])
    return sum((s * v for s, v in zip(signs, values, strict=True)), Decimal(0))


def close(
    want: list[Any],
    got: list[Any],
    tolerance: Decimal,
    columns: Sequence[dict[str, Any]] = (),
) -> bool:
    """Compare dates by their declared calendar meaning and numbers by tolerance."""

    def equal(index: int, w: Any, g: Any) -> bool:
        if index < len(columns) and columns[index].get("semantic_type") == "date":
            return (
                w == g
                if w is None or g is None
                else calendar_date(w) == calendar_date(g)
            )
        return w == g or abs(Decimal(w) - Decimal(g)) <= tolerance

    try:
        return len(want) == len(got) and all(
            equal(index, w, g)
            for index, (w, g) in enumerate(zip(want, got, strict=True))
        )
    except (InvalidOperation, TypeError, ValueError):
        return False
