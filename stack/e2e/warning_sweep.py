"""Explicit full-sweep selection and numeric warning approvals."""

import hashlib
import json
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from metrics_book.semantic_rules.aml import AmlBlock


def warning_sweep_mode(value: str | None, rotation: str | None = None) -> bool:
    if value not in (None, "full"):
        raise ValueError("MB_WARNING_SWEEP must be unset or exactly 'full'")
    return value == "full" or rotation == "all"


def require_compile_membership(
    observed: list[list[str]], projection: list[list[str]]
) -> None:
    missing = {tuple(row) for row in observed} - {tuple(row) for row in projection}
    assert not missing, (
        f"numeric warnings absent from compile projection: {sorted(missing)}"
    )


# One anfra-node compiles one query at a time (holistics/anfra#199), so a second
# request in flight keeps it busy and more only wait.
COMPILES_IN_FLIGHT = 2
# A decision is two compiles, about 65 ms on one quiet anfra; the full sweep's
# 7,790 rows hold fewer distinct decisions. A hang fails here, not hours later.
COMPILE_DEADLINE_SECONDS = 20 * 60
# A compile that takes a minute has hung; the api's own default is 30 s.
COMPILE_CALL_TIMEOUT_MS = 60_000

PROJECTION_SCRIPT = """
import { createSemanticEngine } from './dist/semantic/engine.js';
import { compileWarningDecision, metricSources, fanOutOnPath }
  from './dist/services/query.js';
const started = Date.now();
const keys = [...new Set(observed.map(([d, m, f]) => JSON.stringify([d, m, f])))];
const reaches = new Map();
let next = 0;
const deadline = setTimeout(() => {
  console.error(`compile projection passed its ${deadlineSeconds} s deadline `
    + `with ${reaches.size} of ${keys.length} decisions compiled`);
  process.exit(3);
}, deadlineSeconds * 1000);
const engine = createSemanticEngine({
  anfraUrl: new URL(anfraUrl), timeoutMs: callTimeoutMs});
const definitions = new Map();
for (const [dataset] of observed)
  if (!definitions.has(dataset))
    definitions.set(dataset, (await engine.show({dataset})).object);
// Each distinct dataset, metric and field compiles once, a bounded few at a time.
await Promise.all(Array.from({length: inFlight}, async () => {
  while (next < keys.length) {
    const key = keys[next++];
    const [dataset, metric, field] = JSON.parse(key);
    reaches.set(key,
      await compileWarningDecision(engine, dataset, metric, field)
        || everyFieldReaches);
  }
}));
const projection = [];
for (const [dataset, metric, field, kind] of observed) {
  const context = metadata[dataset];
  const reached = reaches.get(JSON.stringify([dataset, metric, field]));
  const scope = metricSources(
    definitions.get(dataset), metric, new Map(context.dimensions));
  const filter = !reached || (!scope.overrides && !!fanOutOnPath(
    context.relationships, field.split('.')[0], scope.models));
  const breakdown = !reached && !scope.regrouped;
  if (kind === 'filter' ? filter : breakdown)
    projection.push([dataset, metric, field, kind]);
}
clearTimeout(deadline);
console.log(JSON.stringify({projection, decisions: keys.length,
  seconds: (Date.now() - started) / 1000}));
"""


@dataclass(frozen=True)
class CompileProjection:
    rows: list[list[str]]
    decisions: int
    seconds: float


def projection_stdin(
    observed: list[list[str]],
    metadata: dict[str, Any],
    *,
    every_field_reaches: bool = False,
    anfra_url: str = "http://anfra:7878",
    deadline_seconds: float = COMPILE_DEADLINE_SECONDS,
) -> str:
    """The node module that compiles each warned pair's decision in the api."""
    constants = {
        "everyFieldReaches": every_field_reaches,
        "observed": observed,
        "metadata": metadata,
        "anfraUrl": anfra_url,
        "deadlineSeconds": deadline_seconds,
        "callTimeoutMs": COMPILE_CALL_TIMEOUT_MS,
        "inFlight": COMPILES_IN_FLIGHT,
    }
    return (
        "".join(f"const {k} = {json.dumps(v)};\n" for k, v in constants.items())
        + PROJECTION_SCRIPT
    )


def run_projection(
    run: Callable[[str, float], str],
    observed: list[list[str]],
    metadata: dict[str, Any],
    *,
    every_field_reaches: bool = False,
    deadline_seconds: float = COMPILE_DEADLINE_SECONDS,
) -> CompileProjection:
    """Run the projection through `run(stdin, timeout)`, failing at the deadline.

    The script stops itself at the deadline with its progress; the timeout
    given to `run` is the backstop for a process that cannot.
    """
    stdin = projection_stdin(
        observed,
        metadata,
        every_field_reaches=every_field_reaches,
        deadline_seconds=deadline_seconds,
    )
    try:
        answer = json.loads(run(stdin, deadline_seconds + 60))
    except subprocess.TimeoutExpired as error:
        raise AssertionError(
            f"compile projection of {len(observed)} warned rows did not finish "
            f"within {deadline_seconds + 60:.0f} s"
        ) from error
    return CompileProjection(
        answer["projection"], answer["decisions"], answer["seconds"]
    )


def warned_pairs_digest(rows: list[list[str]]) -> str:
    return hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest()


APPROVED_COUNT_BREAKDOWNS = frozenset(
    (
        "ecommerce_customers",
        "number_of_returning_customers",
        f"fct_ecommerce_high_level__customer_lifetimes.{field}",
        "breakdown",
    )
    for field in (
        "acquisition_channel",
        "customer_first_order_date",
        "customer_id",
        "days_to_second_order",
        "first_order_main_product_category",
        "gross_profit_within_365_days_excl_vat_eur",
        "has_finished_365_days",
        "has_finished_90_days",
        "lifecycle_stage",
        "net_sales_within_365_days_excl_vat_eur",
        "net_sales_within_90_days_excl_vat_eur",
        "number_of_orders_within_365_days",
        "number_of_orders_within_90_days",
        "rfm_segment",
    )
)


def approved_empty_count(
    pair: tuple[str, str, str, str], total: list[Any], rows: list[list[Any]]
) -> bool:
    # The accepted engine change makes these formerly null counts zero. A
    # repeated zero on an empty population need not equal the ungrouped total.
    return (
        pair in APPROVED_COUNT_BREAKDOWNS
        and (total[0] is None or Decimal(str(total[0])) != 0)
        and bool(rows)
        and all(row[1] is not None and Decimal(str(row[1])) == 0 for row in rows)
    )


def require_approved_warning_delta(rows: list[list[str]]) -> None:
    pairs = {tuple(row) for row in rows}
    assert len(rows) == len(pairs) == 7789
    assert pairs >= APPROVED_COUNT_BREAKDOWNS
    assert warned_pairs_digest(rows) == (
        "d399f2946ac43d6ea5c3e6dd2061decbc3d0e6dc6f7b6ad9fd2ab8f6cb1ef8f2"
    )
    previous = [row for row in rows if tuple(row) not in APPROVED_COUNT_BREAKDOWNS]
    assert len(previous) == 7775
    assert warned_pairs_digest(previous) == (
        "178de4087e5905fe84f1d938ab9da24238d100d3b22dc3c32709a44e3fdcec56"
    )


COPY_PARENTS = {
    **{
        f"fct_orders_base__order_lines.{field}": f"fct_orders_base__orders.{field}"
        for field in (
            "order_id",
            "order_created_date",
            "order_created_timestamp",
            "is_cancelled_order",
            "customer_id",
            "sales_channel",
            "customer_type",
            "shipping_country_code",
        )
    },
    **{
        f"fct_ecommerce_high_level__order_line_profits.{field}": (
            f"fct_orders_base__orders.{field}"
        )
        for field in (
            "order_id",
            "customer_id",
            "order_created_date",
            "is_cancelled_order",
        )
    },
    **{
        f"fct_ecommerce_high_level__order_line_profits.{field}": (
            f"fct_orders_base__order_lines.{field}"
        )
        for field in ("order_line_id", "is_sold_item")
    },
    **{
        f"fct_orders_base__refund_lines.{field}": f"fct_orders_base__orders.{field}"
        for field in ("order_id", "order_created_date", "is_cancelled_order")
    },
    **{
        f"fct_orders_base__refund_lines.{field}": (
            f"fct_orders_base__order_lines.{field}"
        )
        for field in ("order_line_id", "is_sold_item")
    },
    **{
        f"{model}.{field}": f"dim_products_base__variants.{field}"
        for model in (
            "fct_orders_base__order_lines",
            "fct_ecommerce_high_level__order_line_profits",
            "fct_ecommerce_high_level__variant_days",
        )
        for field in ("product_id", "variant_id")
    },
    **{
        f"{model}.customer_id": "dim_customers_base__customers.customer_id"
        for model in (
            "fct_orders_base__orders",
            "fct_orders_base__customer_months",
            "fct_ecommerce_high_level__customer_lifetimes",
        )
    },
    **{
        f"{model}.customer_first_order_date": (
            "fct_orders_base__orders.customer_first_order_date"
        )
        for model in (
            "fct_orders_base__customer_months",
            "fct_ecommerce_high_level__customer_lifetimes",
        )
    },
    "fct_ecommerce_high_level__cohort_months.cohort_month_start_date": (
        "fct_ecommerce_high_level__acquisition_cohorts.cohort_month_start_date"
    ),
    "fct_ecommerce_high_level__daily_campaign_results.ad_spend_sk": (
        "fct_marketing_base__ad_spend.ad_spend_sk"
    ),
}


def warning_candidates(blocks: tuple[AmlBlock, ...]) -> list[tuple[str, str, str]]:
    models = {b.name: b for b in blocks if b.kind == "model"}
    pairs: list[tuple[str, str, str]] = []
    for block in (b for b in blocks if b.kind == "dataset"):
        fields = [
            f"{m}.{f.name}"
            for m in block.models
            for f in models[m].fields
            if f.kind == "dimension"
            and (not f.hidden or f"{m}.{f.name}" in COPY_PARENTS)
        ]
        pairs.extend(
            (block.name, metric.name, field)
            for metric in block.fields
            if metric.kind == "metric"
            for field in fields
        )
    return pairs


def ask_in_halves[Answer](
    metrics: list[str], ask: Callable[[list[str]], dict[str, Answer] | None]
) -> dict[str, Answer | None]:
    """Each metric's answer, halving a refused scope until one metric is refused alone.

    A dataset without metrics has nothing to ask: halving an empty scope gives
    the same empty scope, so it is refused before any request.
    """
    if not metrics:
        raise ValueError("ask_in_halves needs at least one metric")
    answer = ask(metrics)
    if answer is not None:
        return {metric: value for metric, value in answer.items()}
    if len(metrics) == 1:
        return {metrics[0]: None}
    middle = len(metrics) // 2
    first: dict[str, Answer | None] = ask_in_halves(metrics[:middle], ask)
    second: dict[str, Answer | None] = ask_in_halves(metrics[middle:], ask)
    return {**first, **second}
