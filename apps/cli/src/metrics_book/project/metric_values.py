"""The project format's shared Values defaults, inheritance and offered controls."""

import re
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any, TypedDict

from metrics_book.project import parse_yaml

FILE = "metric_values.yml"
SCHEMA = Path(__file__).parent / "schemas/metric_values.schema.json"
BOUND = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
DEFAULTS: dict[str, object] = {
    "matures_after_days": 0,
    "date": None,
    "periods": ["7d", "28d", "90d", "12m"],
    "period": "90d",
    "compare": "last_year",
    "grain": "auto",
    "breakdowns": {},
    "breakdown": "none",
}


class ExpectedRange(TypedDict):
    min: str
    max: str


def read_metric_values(root: Path) -> dict[str, Any]:
    path = root / FILE
    if not path.is_file():
        return {}
    document = parse_yaml(str(path), path.read_text())
    return document if isinstance(document, dict) else {}


def expected_range(document: dict[str, Any], key: str) -> ExpectedRange | None:
    metrics = document.get("metrics")
    settings = metrics.get(key) if isinstance(metrics, dict) else None
    bounds = settings.get("expected") if isinstance(settings, dict) else None
    if not isinstance(bounds, dict) or set(bounds) != {"min", "max"}:
        return None
    lower, upper = bounds["min"], bounds["max"]
    if not isinstance(lower, str) or not isinstance(upper, str):
        return None
    if not all(
        len(bound) <= 128 and BOUND.fullmatch(bound) for bound in (lower, upper)
    ):
        return None
    if Decimal(lower) > Decimal(upper):
        return None
    return {"min": lower, "max": upper}


@dataclass(frozen=True)
class Finding:
    code: str
    field: str
    value: str
    rule: str
    suggestion: str


@dataclass(frozen=True)
class Resolution:
    values: dict[str, object]
    fields: tuple[tuple[str, str, str], ...]
    findings: tuple[Finding, ...]
    freshness_field: tuple[str, str] | None = None


def breakdown_field(
    document: dict[str, Any], dataset: str, metric: str, name: str
) -> str | None:
    """The `model.field` a metric's offered breakdown splits by; None when the
    metric does not offer it."""
    offered: Any = resolve(document, dataset, f"{dataset}.{metric}").values
    field = offered["breakdowns"].get(name)
    if field is None:
        return None
    return field if "." in field else f"{dataset}.{field}"


def metric_date(document: dict[str, Any], dataset: str, metric: str) -> str | None:
    """The date field a metric's period narrows; None when it has none."""
    offered: Any = resolve(document, dataset, f"{dataset}.{metric}").values
    date: str | None = offered["date"]
    return date


def finest_grain(
    document: dict[str, Any], metrics: Iterable[tuple[str, str]]
) -> str | None:
    """The finest step a page's trend offers its reader: the coarsest `grain`
    its metrics are kept at; None where each is read by any step."""
    grains = {
        resolve(document, dataset, f"{dataset}.{metric}").values["grain"]
        for dataset, metric in metrics
    }
    return next((grain for grain in ("month", "week") if grain in grains), None)


def resolve(document: dict[str, Any], dataset: str, key: str) -> Resolution:
    """Resolve schema-checked entries, retaining provenance for check findings."""
    settings = document.get("datasets", {}).get(dataset, {})
    defined = settings.get("breakdowns", {})
    metric = document.get("metrics", {}).get(key, {})
    explicit: dict[str, Any] = {}
    sources = {}
    for prefix, layer in (
        ("defaults", document.get("defaults", {})),
        (f"datasets.{dataset}", settings),
        (
            f"metrics.{key}",
            {name: value for name, value in metric.items() if name != "expected"},
        ),
    ):
        explicit.update(layer)
        sources.update({name: f"{prefix}.{name}" for name in layer})
    resolved: dict[str, Any] = DEFAULTS | explicit
    # A custom offered list must not inherit an unavailable implicit default.
    if "period" not in explicit and resolved["period"] not in resolved["periods"]:
        resolved["period"] = resolved["periods"][0]
    offered = resolved["breakdowns"]
    findings = []
    if "expected" in metric and expected_range(document, key) is None:
        bounds = metric["expected"]
        findings.append(
            Finding(
                "schema",
                f"metrics.{key}.expected",
                f"{bounds['min']} to {bounds['max']}",
                "The expected minimum must be at most the maximum",
                "Set min to a value at or below max",
            )
        )
    fields = []
    for name in offered:
        if name not in defined:
            findings.append(
                Finding(
                    "unknown_breakdown",
                    sources["breakdowns"],
                    name,
                    "Breakdowns must be defined by the dataset",
                    ", ".join(sorted(defined)) or "Use []",
                )
            )
        else:
            fields.append(
                (f"datasets.{dataset}.breakdowns.{name}", defined[name], name)
            )
    for default, choices in (
        ("period", resolved["periods"]),
        ("breakdown", ["none", *offered]),
    ):
        if resolved[default] not in choices:
            findings.append(
                Finding(
                    "default_not_offered",
                    sources[default],
                    resolved[default],
                    "The default must be offered",
                    ", ".join(choices) or "Set periods to include the default",
                )
            )
    if resolved["date"] is not None:
        fields.append((sources["date"], resolved["date"], ""))
    freshness_field = (
        (sources["freshness_date"], resolved["freshness_date"])
        if resolved.get("freshness_date") is not None
        else None
    )
    resolved["breakdowns"] = {
        name: defined[name] for name in offered if name in defined
    }
    return Resolution(resolved, tuple(fields), tuple(findings), freshness_field)
