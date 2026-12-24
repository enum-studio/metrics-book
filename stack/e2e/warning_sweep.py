"""Explicit full-sweep selection and numeric warning approvals."""

import fcntl
import hashlib
import json
import os
import subprocess
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path
from typing import Any

from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField


def warning_sweep_mode(value: str | None, rotation: str | None = None) -> bool:
    if value not in (None, "full"):
        raise ValueError("MB_WARNING_SWEEP must be unset or exactly 'full'")
    return value == "full" or rotation == "all"


def require_projection_membership(
    observed: list[list[str]], projection: list[list[str]]
) -> None:
    missing = {tuple(row) for row in observed} - {tuple(row) for row in projection}
    assert not missing, (
        f"numeric warnings absent from the warning projection: {sorted(missing)}"
    )


# The projection reads each dataset's definitions once and compiles nothing:
# filterReaches decides reach from them and the catalog's relationships.
PROJECTION_DEADLINE_SECONDS = 5 * 60
SHOW_CALL_TIMEOUT_MS = 60_000

PROJECTION_SCRIPT = """
import { createSemanticEngine } from './dist/semantic/engine.js';
import { filterReaches, metricSources, fanOutOnPath }
  from './dist/services/query.js';
const started = Date.now();
const engine = createSemanticEngine({
  anfraUrl: new URL(anfraUrl), timeoutMs: callTimeoutMs});
const definitions = new Map();
for (const [dataset] of observed)
  if (!definitions.has(dataset))
    definitions.set(dataset, (await engine.show({dataset})).object);
// The api's own decision: definitions and relationships, no compile. A pair
// it cannot decide is left out, as the api warns nothing for it.
const keys = new Set();
const projection = [];
for (const [dataset, metric, field, kind] of observed) {
  const context = metadata[dataset];
  const dimensions = new Map(context.dimensions);
  keys.add(JSON.stringify([dataset, metric, field]));
  const reached = everyFieldReaches || filterReaches(definitions.get(dataset),
    context.relationships, dimensions, metric, field);
  if (reached === undefined) continue;
  const scope = metricSources(definitions.get(dataset), metric, dimensions);
  const filter = !reached || (!scope.overrides && !!fanOutOnPath(
    context.relationships, field.split('.')[0], scope.models));
  const breakdown = !reached && !scope.regrouped;
  if (kind === 'filter' ? filter : breakdown)
    projection.push([dataset, metric, field, kind]);
}
console.log(JSON.stringify({projection, decisions: keys.size,
  seconds: (Date.now() - started) / 1000}));
"""


@dataclass(frozen=True)
class WarningProjection:
    rows: list[list[str]]
    decisions: int
    seconds: float


def projection_stdin(
    observed: list[list[str]],
    metadata: dict[str, Any],
    *,
    every_field_reaches: bool = False,
    anfra_url: str = "http://anfra:7878",
) -> str:
    """The node module that decides each warned pair in the api, as the api does."""
    constants = {
        "everyFieldReaches": every_field_reaches,
        "observed": observed,
        "metadata": metadata,
        "anfraUrl": anfra_url,
        "callTimeoutMs": SHOW_CALL_TIMEOUT_MS,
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
    deadline_seconds: float = PROJECTION_DEADLINE_SECONDS,
) -> WarningProjection:
    """Run the projection through `run(stdin, timeout)`, failing at the deadline."""
    stdin = projection_stdin(
        observed, metadata, every_field_reaches=every_field_reaches
    )
    try:
        answer = json.loads(run(stdin, deadline_seconds))
    except subprocess.TimeoutExpired as error:
        raise AssertionError(
            f"warning projection of {len(observed)} warned rows did not finish "
            f"within {deadline_seconds:.0f} s"
        ) from error
    return WarningProjection(
        answer["projection"], answer["decisions"], answer["seconds"]
    )


def warned_pairs_digest(rows: list[list[str]]) -> str:
    return hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest()


def combine_parts(
    folder: Path, part: str, parts: Collection[str], rows: list[list[str]]
) -> list[list[str]] | None:
    """Every part's rows once each part has written its own, else None.

    A sweep cut across stacks writes each part's rows to one folder of the
    run. Under the folder's lock each part writes, then looks: the part that
    finds every part written combines them, so a pin on the whole sweep is
    checked once, by whichever part finishes last.
    """
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / ".lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        own = folder / f"{part}.json"
        # The folder is the run's own. A part's rows already there came from
        # an earlier run under the same id, and would combine with this one's.
        if own.exists():
            raise RuntimeError(
                f"{folder} already holds rows of part {part} from an earlier "
                "run under the same MB_E2E_RUN_ID; start the sweep with a new "
                "run id"
            )
        own.write_text(json.dumps(rows))
        written = {path.stem for path in folder.glob("*.json")}
        if not set(parts) <= written:
            return None
        return [
            row
            for name in sorted(parts)
            for row in json.loads((folder / f"{name}.json").read_text())
        ]


def run_groups(every_group: Collection[str]) -> list[str]:
    """The e2e groups this run holds.

    `mb check` lists the groups it schedules in MB_E2E_RUN_GROUPS. A pytest
    run by hand holds its one `--e2e-group`, or every group without one.
    """
    if (listed := os.environ.get("MB_E2E_RUN_GROUPS")) is not None:
        return [group for group in listed.split(",") if group]
    if group := os.environ.get("MB_E2E_CHECK_GROUP"):
        return [group]
    return list(every_group)


def require_every_part(
    parts: Collection[str], warehouse: str, groups: Collection[str]
) -> None:
    """Refuse a full sweep whose run leaves out a part.

    The pin on a whole sweep is checked only once every part has written its
    rows, so a run without one of them would never check it, and pass. A part
    is a stack's group; the run names its e2e group, with the warehouse.
    """
    missing = sorted(part for part in parts if f"{part}_{warehouse}" not in groups)
    assert not missing, (
        f"a full warning sweep must run every part, and this run leaves out "
        f"{missing}: run them all, or unset MB_WARNING_SWEEP and "
        "MB_TEST_ROTATION=all for a sample"
    )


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


# Plan variance is new customers less the daily target, and no customer
# lifetime field reaches the target: a breakdown splits new customers and
# repeats the whole target on every row, so the numbers move while the
# warning names the part the field cannot split. Asked together with other
# metrics, most such fields repeat one value and pass as scope_context; these
# three split it, so they are approved by name. Every one must still be
# observed warned and moved (require_approved_target_breakdowns).
APPROVED_TARGET_BREAKDOWNS = frozenset(
    (
        "ecommerce_customers",
        "plan_variance_of_number_of_new_customers",
        f"fct_ecommerce_high_level__customer_lifetimes.{field}",
        "breakdown",
    )
    for field in ("has_finished_365_days", "has_finished_90_days", "lifecycle_stage")
)


# A warned field whose numbers moved is accepted only for these reasons.
ACCEPTED_MOVED_REASONS = frozenset(("empty_count", "scope_context", "target_not_split"))


def unexplained_observation(row: list[Any], coarse: bool) -> bool:
    """An oracle row the sweep cannot explain: warned and moved for no accepted
    reason, or explicitly unexplained. Row: dataset, metric, field, kind,
    unchanged, warned, reason."""
    unchanged, warned, reason = row[4], row[5], row[6]
    return (
        warned and not unchanged and not coarse and reason not in ACCEPTED_MOVED_REASONS
    ) or reason == "unexplained"


def require_approved_target_breakdowns(
    observations: list[list[Any]], dataset: str
) -> None:
    """Every approved target breakdown of this dataset was observed warned and
    moved, so the approval cannot outlive what it approves."""
    seen = {
        tuple(row[:4])
        for row in observations
        if row[0] == dataset and row[4] is False and row[5] is True
    }
    expected = {pair for pair in APPROVED_TARGET_BREAKDOWNS if pair[0] == dataset}
    assert expected <= seen, sorted(expected - seen)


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
    assert len(rows) == len(pairs) == 7948
    assert pairs >= APPROVED_COUNT_BREAKDOWNS
    assert warned_pairs_digest(rows) == (
        "1b4c661d6eef11628988640310d4b507b831b7e39042326d8b4219b23b026349"
    )
    previous = [row for row in rows if tuple(row) not in APPROVED_COUNT_BREAKDOWNS]
    assert len(previous) == 7934
    assert warned_pairs_digest(previous) == (
        "4569f0851b80b21d6ba514e3ec474198ddc8dfe97a2f37cb21772c9a48e7b68d"
    )


DATES = "dim_ecommerce_high_level__dates"


def month_grain_metrics(
    block: AmlBlock, definitions: Mapping[str, AmlField]
) -> frozenset[str]:
    """The dataset's metrics that a date reaches only through its month.

    Every day of a month then repeats the month's figure, and the breakdown
    still applies. Read from the joins, so no metric is exempted by its name:
    without the joins on the month's first day, no path leads from the dates to
    any model the metric reads.
    """
    by_day: dict[str, set[str]] = {}
    joined_by_month = False
    for left, field, right, _, active, *_ in block.relationships:
        if not active:
            continue
        if (left, field) == (DATES, "calendar_month_start_date"):
            joined_by_month = True
            continue
        by_day.setdefault(left, set()).add(right)
        by_day.setdefault(right, set()).add(left)
    if not joined_by_month:
        return frozenset()
    reached, pending = {DATES}, [DATES]
    while pending:
        for model in by_day.get(pending.pop(), set()) - reached:
            reached.add(model)
            pending.append(model)

    def models_read(metric: str) -> set[str]:
        models: set[str] = set()
        seen: set[str] = set()
        names = [metric]
        while names:
            name = names.pop()
            if name in seen:
                continue
            seen.add(name)
            words = {
                match[0]
                for match in TOKEN.finditer(definitions[name].definition or "")
                if match.lastgroup == "word"
            }
            models |= {word.split(".")[0] for word in words} & set(block.models)
            names.extend(words & definitions.keys() - seen)
        return models

    return frozenset(
        field.name
        for field in block.fields
        if field.kind == "metric"
        and (models := models_read(field.name))
        and not models & reached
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


def ask_alone_after_refusal[Answer](
    metrics: list[str], ask: Callable[[list[str]], dict[str, Answer] | None]
) -> dict[str, Answer | None]:
    """Each metric's answer, asking each metric alone once its scope is refused.

    Only a refusal of one metric alone is pinned, so a refused scope of
    several is asked again one metric at a time: k refused metrics cost k + 1
    refusals, the fewest that name each one. Halving cost up to 2n - 1 when
    all n are refused, and each refusal is a compile anfra refuses.
    A dataset without metrics has nothing to ask, so an empty scope is
    refused before any request.
    """
    if not metrics:
        raise ValueError("ask_alone_after_refusal needs at least one metric")
    answer = ask(metrics)
    if answer is not None:
        return dict(answer)
    if len(metrics) == 1:
        return {metrics[0]: None}
    alone: dict[str, Answer | None] = {}
    for metric in metrics:
        single = ask([metric])
        alone[metric] = None if single is None else single[metric]
    return alone


def ask_around_known_refusals[Answer](
    metrics: list[str],
    refused: frozenset[str],
    ask: Callable[[list[str]], dict[str, Answer] | None],
) -> dict[str, Answer | None]:
    """Each metric's answer, given the metrics a field of the same model refused.

    A breakdown is refused when the field's model has no relationship to a
    model the metric aggregates twice, so a model's fields refuse the same
    metrics. The other metrics are asked as one scope and each known refusal
    alone, which still observes every refusal for this field: 1 + k requests
    instead of 1 + n, so the n - k answered metrics are not run again alone,
    and no scope only repeats a refusal. A scope refused after all is asked
    again one metric at a time.
    """
    rest = [metric for metric in metrics if metric not in refused]
    answers = ask_alone_after_refusal(rest, ask) if rest else {}
    for metric in metrics:
        if metric in refused:
            single = ask([metric])
            answers[metric] = None if single is None else single[metric]
    return {metric: answers[metric] for metric in metrics}
