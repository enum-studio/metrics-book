"""Reconcile filtered rates and profit with the marts on both warehouses."""

import hashlib
import json
import os
import re
import threading
import time
from collections import Counter
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from decimal import Decimal
from functools import partial
from pathlib import Path
from textwrap import indent
from typing import Any, Literal

import httpx
import pytest
import yaml
from e2e_selection import (
    CASE_GROUPS,
    GROUP_SECONDS,
    MAIN_GROUPS,
    ORACLE_DATASETS,
    chain_scale,
    full_warning_sweep,
    oracle_datasets,
)
from e2e_support import CORE_ROOT, E2eStack, group_stack, shared_chain
from test_end_to_end import SERVED_CATALOG
from warning_sweep import (
    APPROVED_COUNT_BREAKDOWNS,
    APPROVED_TARGET_BREAKDOWNS,
    COPY_PARENTS,
    WarningProjection,
    approved_empty_count,
    ask_alone_after_refusal,
    ask_around_known_refusals,
    combine_parts,
    require_approved_target_breakdowns,
    require_approved_warning_delta,
    require_every_part,
    require_projection_membership,
    run_groups,
    run_projection,
    unexplained_observation,
    warned_pairs_digest,
    warning_candidates,
    warning_sweep_mode,
)

from metrics_book.project import ProjectLoader
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField, read_repo
from metrics_book.semantic_rules.golden import read_golden
from metrics_book.template_semantics.check import close


def prepare(root: Path) -> None:
    from test_phase_eight_screens import prepare as prepare_sample_environment

    prepare_sample_environment(root)
    compose_file = root / "compose.yml"
    compose = yaml.safe_load(compose_file.read_text())
    compose["services"]["jobs"]["environment"]["SOURCES__SAMPLE_ECOMMERCE__SCALE"] = (
        chain_scale("sample")
    )
    compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))
    config = root / "stack.yml"
    # PyYAML's safe loader would read the `checks: off` key as the boolean false.
    document = yaml.load(config.read_text(), Loader=ProjectLoader)
    # The sample group's prepare, full_template_previews_security_test's, turns
    # them on again for one report, whose preview proof reads this chain.
    document.setdefault("reports", {})["previews"] = False
    config.write_text(yaml.safe_dump(document))


def ordered(rows: list[list[Any]]) -> list[list[Any]]:
    # Postgres represents month() as midnight UTC; unsorted explores have no row order.
    return sorted(
        [
            [
                cell.removesuffix("T00:00:00Z") if isinstance(cell, str) else cell
                for cell in row
            ]
            for row in rows
        ],
        key=str,
    )


SEMANTIC = CORE_ROOT / "templates/ecommerce/semantic"
FULL_WARNING_SWEEP = warning_sweep_mode(
    os.environ.get("MB_WARNING_SWEEP"), os.environ.get("MB_TEST_ROTATION")
)


def warning_rank(pair: tuple[str, str, str], salt: str = "") -> bytes:
    return hashlib.sha256(":".join((salt, *pair) if salt else pair).encode()).digest()


def warning_use(dataset: str, field: str, salt: str) -> Literal["filter", "breakdown"]:
    return (
        "filter" if warning_rank((dataset, "use", field), salt)[0] % 2 else "breakdown"
    )


def golden_selection(
    entries: list[dict[str, Any]], *, full: bool
) -> list[dict[str, Any]]:
    if full:
        return entries
    selected: dict[str, dict[str, Any]] = {}
    for entry in sorted(
        entries,
        key=lambda e: hashlib.sha256(
            json.dumps([e[k] for k in ("dataset", "file", "question", "aql")]).encode()
        ).digest(),
    ):
        selected.setdefault(entry["dataset"], entry)
    return list(selected.values())


def warning_sample(
    pairs: list[tuple[str, str, str]], salt: str = "", *, full: bool = False
) -> set[tuple[str, str, str]]:
    if full:
        return set(pairs)
    ordered_pairs = sorted(pairs, key=lambda pair: warning_rank(pair, salt))
    metrics: set[tuple[str, str]] = set()
    fields: set[str] = set()
    selected: set[tuple[str, str, str]] = set()
    # Cover both endpoints first so the sample needs fewer warehouse reads.
    for require_both in (True, False):
        for dataset, metric, field in ordered_pairs:
            missing = ((dataset, metric) not in metrics, field not in fields)
            take = all(missing) if require_both else any(missing)
            if take:
                selected.add((dataset, metric, field))
                metrics.add((dataset, metric))
                fields.add(field)
    return selected


def postgres_warning_sample(
    blocks: tuple[AmlBlock, ...], salt: str
) -> set[tuple[str, str, str]]:
    fields = {
        f"{b.name}.{f.name}": f for b in blocks if b.kind == "model" for f in b.fields
    }
    selected: dict[tuple[str | None, bool, str], tuple[str, str, str]] = {}
    for pair in sorted(warning_candidates(blocks), key=lambda p: warning_rank(p, salt)):
        dataset, _, field = pair
        use = warning_use(dataset, field, salt)
        selected.setdefault((fields[field].type, field in COPY_PARENTS, use), pair)
    return set(selected.values())


def oracle_warning_sample(
    blocks: tuple[AmlBlock, ...],
    part: set[str],
    warehouse: str,
    salt: str,
    *,
    full: bool = False,
) -> set[tuple[str, str, str]]:
    """The pairs one part of the warning oracle asks.

    On DuckDB the sample is drawn from the part's own candidates, so it covers
    every metric and field the part's datasets offer: a field shared by
    several datasets is asked in each part, not only where a sample of the
    whole catalog happened to take it.
    """
    if warehouse == "postgres":
        return {p for p in postgres_warning_sample(blocks, salt) if p[0] in part}
    return warning_sample(
        [p for p in warning_candidates(blocks) if p[0] in part], salt, full=full
    )


def test_each_oracle_part_samples_its_own_metrics_and_fields() -> None:
    blocks = read_repo(SEMANTIC)
    pairs = warning_candidates(blocks)
    parts = [
        set(tests["test_warning_oracle"])
        for tests in ORACLE_DATASETS.values()
        if "test_warning_oracle" in tests
    ]
    assert len(parts) > 1
    for part in parts:
        candidates = {p for p in pairs if p[0] in part}
        selected = oracle_warning_sample(blocks, part, "duckdb", "commit-one")
        # test_warning_oracle observes every metric and field its part offers.
        assert selected <= candidates
        assert {(d, m) for d, m, _ in selected} == {(d, m) for d, m, _ in candidates}
        assert {f for _, _, f in selected} == {f for _, _, f in candidates}, part


def test_warning_sample_covers_catalog_without_the_cartesian_product() -> None:
    pairs = warning_candidates(read_repo(SEMANTIC))
    selected = warning_sample(pairs, "commit-one")
    metrics = {(d, m) for d, m, _ in pairs}
    fields = {f for _, _, f in pairs}
    assert {(d, m) for d, m, _ in selected} == metrics
    assert {f for _, _, f in selected} == fields
    assert selected <= set(pairs)
    assert len(selected) <= len(metrics) + len(fields)
    assert selected == warning_sample(pairs[::-1], "commit-one")
    assert selected != warning_sample(pairs, "commit-two")


def test_warning_guidance_does_not_guarantee_composite_parts() -> None:
    guidance = " ".join(
        (CORE_ROOT / "apps/cli/src/metrics_book/assets/agents/connector.md")
        .read_text()
        .split()
    )
    assert (
        "No warning does not prove every part of a composite was filtered" in guidance
    )
    assert "645.5449" in guidance and "4,981.04" in guidance


def test_parent_copy_sample_covers_each_copy_once() -> None:
    blocks = read_repo(SEMANTIC)
    selected = copy_sample(blocks)
    assert {f for _, _, f in selected} == set(COPY_PARENTS)
    assert len(selected) == len(COPY_PARENTS)
    assert selected <= set(warning_candidates(blocks))
    assert selected == copy_sample(blocks[::-1])
    full = copy_sample(blocks, full=True)
    assert selected < full
    for dataset, field in {(d, f) for d, _, f in full}:
        assert {m for d, m, f in full if (d, f) == (dataset, field)} == {
            m for d, m, _ in warning_candidates(blocks) if d == dataset
        }
    # Each part's sample covers every copy its datasets offer, once; the
    # parts' full selections together are the whole full selection.
    parts = [
        set(datasets["test_parent_copy_oracle"])
        for datasets in ORACLE_DATASETS.values()
        if "test_parent_copy_oracle" in datasets
    ]
    for part in parts:
        sample = copy_sample(blocks, datasets=part)
        assert {f for _, _, f in sample} == {f for d, _, f in full if d in part}
        assert len(sample) == len({f for _, _, f in sample})
    assert (
        set().union(*(copy_sample(blocks, full=True, datasets=part) for part in parts))
        == full
    )


def test_golden_sample_covers_datasets_and_full_retains_every_query() -> None:
    entries = read_golden(SEMANTIC)[0]
    sample = golden_selection(entries, full=False)
    assert {e["dataset"] for e in sample} == {e["dataset"] for e in entries}
    assert len(sample) == len({e["dataset"] for e in entries})
    assert sample == golden_selection(entries[::-1], full=False)
    assert golden_selection(entries, full=True) == entries


FILTERS = [
    e for e in read_golden(SEMANTIC)[0] if e["file"].endswith("ecommerce_filters.yml")
]
CASES = [
    (
        "resolution",
        """
        select return_resolution, sum(returned_quantity) * 1.0 / (
            select sum(quantity) from marts.fct_orders_base__order_lines
            where is_sold_item and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ) from marts.fct_orders_base__returns
        where is_returned_item and is_sold_item
          and order_created_date >= date '2026-08-01'
          and order_created_date < date '2026-09-01'
        group by return_resolution order by return_resolution
        """,
    ),
    (
        "reason",
        """
        with sold as (
            select sum(quantity) as units, sum(net_sales_excl_vat_eur) as sales
            from marts.fct_orders_base__order_lines where is_sold_item
              and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ), returned as (
            select sum(case when is_returned_item
                            then returned_quantity else 0 end) as units,
                   sum(refunded_excl_vat_eur) as refunds
            from marts.fct_orders_base__returns where is_sold_item
              and return_reason = 'size_too_small'
              and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ) select returned.units * 1.0 / sold.units, refunds / sales,
                 returned.units * 1.0 / sold.units from returned cross join sold
        """,
    ),
    (
        "complaint",
        """
        select count(*) * 1.0 / (
            select count(*) from marts.fct_orders_base__orders
            where not is_cancelled_order
              and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ) from marts.fct_service_base__complaints c
        join marts.fct_orders_base__orders o on c.order_id = o.order_id
        where complaint_category = 'quality'
          and o.order_created_date >= date '2026-08-01'
          and o.order_created_date < date '2026-09-01'
        """,
    ),
    (
        "cancellation",
        """
        select sum(case when is_cancelled_order and cancellation_reason = 'customer'
                        then 1 else 0 end) * 1.0 / count(*)
        from marts.fct_orders_base__orders
        where order_created_date >= date '2026-08-01'
          and order_created_date < date '2026-09-01'
        """,
    ),
    (
        "cost",
        """
        select order_cost_type, sum(order_cost_excl_vat_eur) / (
            select count(*) from marts.fct_orders_base__orders
            where not is_cancelled_order
              and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ) from marts.fct_orders_base__order_costs
        where not is_cancelled_order
          and order_created_date >= date '2026-08-01'
          and order_created_date < date '2026-09-01'
        group by order_cost_type order by order_cost_type
        """,
    ),
    (
        "profit",
        """
        select return_reason, (
            select sum(net_sales_excl_vat_eur - refunds_excl_vat_eur
                       - coalesce(cost_of_goods_sold_excl_vat_eur, 0))
            from marts.fct_ecommerce_high_level__order_line_profits
            where is_sold_item and order_created_date >= date '2026-08-01'
              and order_created_date < date '2026-09-01'
        ) from marts.fct_orders_base__returns
        where order_created_date >= date '2026-08-01'
          and order_created_date < date '2026-09-01'
        group by return_reason order by return_reason
        """,
    ),
]

READ_MARTS = (
    "import sys\nif sys.argv[1] == 'duckdb':\n"
    + indent(SERVED_CATALOG, "    ")
    + """
import json, os, sys
import duckdb, psycopg
connection = (duckdb.connect(served_catalog, read_only=True)
              if sys.argv[1] == 'duckdb' else
              psycopg.connect(os.environ['WAREHOUSE_READER_DATABASE_URL']))
with connection:
    print(json.dumps(connection.execute(sys.argv[2], []).fetchall(), default=str))
"""
)


# Accepted returns of August 2026 orders, and those exchanged, by VAT rate: the
# two counts share_of_returns_exchanged divides.
EXCHANGES_BY_VAT_RATE = """
    select l.vat_rate,
           sum(case when r.return_resolution = 'exchange' then 1 else 0 end),
           count(*)
    from marts.fct_orders_base__returns r
    join marts.fct_orders_base__order_lines l on r.order_line_id = l.order_line_id
    where r.is_returned_item and r.is_sold_item
      and r.order_created_date >= date '2026-08-01'
      and r.order_created_date < date '2026-09-01'
    group by l.vat_rate order by l.vat_rate
"""


def equal_exchange_shares(
    stack: E2eStack, total: list[Any], rows: list[list[Any]]
) -> bool:
    """Whether the VAT rates split August's returns into groups of different
    sizes that each exchange the total's share of them, and the breakdown's
    rows are exactly those rates."""
    groups = {
        Decimal(str(rate)): (Decimal(str(exchanged)), Decimal(str(received)))
        for rate, exchanged, received in stack.jobs_python(
            READ_MARTS, stack.warehouse, EXCHANGES_BY_VAT_RATE
        )
    }
    return (
        sorted(Decimal(str(row[0])) for row in rows) == sorted(groups)
        and len({received for _, received in groups.values()}) > 1
        and all(
            close(total, [str(exchanged / received)], Decimal("0.000001"))
            for exchanged, received in groups.values()
        )
    )


@pytest.fixture(scope="module")
def stack(request: pytest.FixtureRequest) -> E2eStack:
    stack = group_stack(request)
    if stack.group in {*MAIN_GROUPS, *CASE_GROUPS, "sample"}:
        chain = shared_chain(request, stack)
        assert (chain.status, chain.error) == ("passed", None)
    return stack


@pytest.fixture(scope="module")
def admin(stack: E2eStack) -> Iterator[httpx.Client]:
    with httpx.Client(
        base_url=stack.url, headers={"Origin": stack.url}, timeout=600
    ) as client:
        signed_in = client.post(
            "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
        )
        assert signed_in.status_code == 200
        yield client


def test_warning_decisions_need_no_queue(stack: E2eStack, admin: httpx.Client) -> None:
    """Over 256 metric and field pairs, the most the old compile queue held,
    are all decided in the first answer: reach is read from definitions."""
    blocks = read_repo(SEMANTIC)
    dataset = next(b for b in blocks if b.name == "ecommerce_profit")
    orders = next(b for b in blocks if b.name == "fct_orders_base__orders")
    metrics = [f.name for f in dataset.fields if f.kind == "metric"]
    fields = [
        f"{orders.name}.{f.name}" for f in orders.fields if f.kind == "dimension"
    ][:16]
    assert len(metrics) * len(fields) > 256
    response = admin.post(
        "/api/v1/query",
        json={
            "dataset": dataset.name,
            "aql": "explore { measures { "
            + ", ".join(metrics)
            + " } filters { "
            + ", ".join(f"({f} == null or {f} != null)" for f in fields)
            + " } }",
        },
    )
    assert response.status_code == 200, response.text
    codes = {w["code"] for w in response.json()["warnings"]}
    assert not codes & {"warnings_incomplete", "warnings_not_checked"}, codes


def metric_shapes(blocks: list[AmlBlock]) -> list[tuple[str, str, str, list[str]]]:
    """Each metric of each template dataset in three shapes: plain, by month
    of a date and by a text dimension. A breakdown lists its candidates, the
    metric's own models first, then the dataset's other models: the first
    anfra answers is the one that counts."""
    models = {b.name: b for b in blocks if b.kind == "model"}
    shapes: list[tuple[str, str, str, list[str]]] = []
    for dataset in (b for b in blocks if b.kind == "dataset"):
        for metric in (f for f in dataset.fields if f.kind == "metric"):
            named = set(re.findall(r"\b(\w+)\.\w+", metric.definition or ""))
            ordered = [m for m in dataset.models if m in named] + [
                m for m in dataset.models if m not in named
            ]

            def fields(types: set[str], ordered: list[str] = ordered) -> list[str]:
                return [
                    f"{name}.{field.name}"
                    for name in ordered
                    if name in models
                    for field in models[name].fields
                    if field.kind == "dimension"
                    and not field.hidden
                    and field.type in types
                ]

            ask = "explore {{ {}measures {{ " + metric.name + " }} }}"
            shapes += [
                (dataset.name, metric.name, "plain", [ask.format("")]),
                (
                    dataset.name,
                    metric.name,
                    "month",
                    [
                        ask.format(f"dimensions {{ d: {f} | month() }} ")
                        for f in fields({"date", "datetime"})
                    ],
                ),
                (
                    dataset.name,
                    metric.name,
                    "text",
                    [ask.format(f"dimensions {{ c: {f} }} ") for f in fields({"text"})],
                ),
            ]
    return shapes


@pytest.mark.parametrize(
    "name,sql,entry",
    [(name, sql, entry) for (name, sql), entry in zip(CASES, FILTERS, strict=True)],
)
def test_filtered_rates_match_marts(
    stack: E2eStack,
    admin: httpx.Client,
    name: str,
    sql: str,
    entry: dict[str, Any],
) -> None:
    aql = entry["aql"]
    response = admin.post(
        "/api/v1/query",
        json={"dataset": entry["dataset"], "aql": aql, "limit": 1000},
    )
    assert response.status_code == 200, response.text
    answer = response.json()
    expected = stack.jobs_python(READ_MARTS, stack.warehouse, sql)
    actual = answer["result"]["records"]
    assert len(actual) == len(expected) > 0
    for want, got in zip(expected, actual, strict=True):
        assert close(want, got, Decimal("0.000001"), answer["columns"]), (want, got)
    if name == "profit":
        metric = admin.get("/api/v1/metrics/total_gross_profit_excl_vat")
        assert metric.status_code == 200, metric.text
        assert metric.json()["format"] == "[$€]#,##0.00"
        assert any(
            w["code"] == "repeated_total"
            and w["field"] == "total_gross_profit_excl_vat"
            for w in answer["warnings"]
        )


def test_existing_template_goldens(stack: E2eStack, tmp_path: Path) -> None:
    from anfra_upgrade_support import capture_snapshot
    from test_anfra_upgrade import QUERIES

    entries = golden_selection(
        read_golden(SEMANTIC)[0],
        full=stack.warehouse == "duckdb" or os.environ.get("MB_TEST_ROTATION") == "all",
    )
    answers = capture_snapshot(
        stack,
        tmp_path / "goldens.json",
        "anfra",
        QUERIES,
        {
            str(i): {"dataset": e["dataset"], "query": e["aql"]}
            for i, e in enumerate(entries)
        },
    )
    for index, entry in enumerate(entries):
        actuals = [ordered(answers[str(index)]["records"])]
        if FULL_WARNING_SWEEP:
            response = stack.compose(
                "exec",
                "-T",
                "anfra",
                "anfra",
                "query",
                "--dataset",
                entry["dataset"],
                entry["aql"],
            )
            actuals.append(ordered(yaml.safe_load(response)["result"]["records"]))
        for actual in actuals:
            assert len(actual) == len(entry["expected"]), entry["question"]
            for want, got in zip(ordered(entry["expected"]), actual, strict=True):
                assert close(want, got, Decimal(str(entry.get("tolerance", 0)))), entry[
                    "question"
                ]


COMPOSITE_SQL = """
with
    lines as (
        select
            sum(net_sales_excl_vat_eur - refunds_excl_vat_eur) as sales,
            sum(
                net_sales_excl_vat_eur
                - refunds_excl_vat_eur
                - coalesce(cost_of_goods_sold_excl_vat_eur, 0)
                - coalesce(expected_return_losses_excl_vat_eur, 0)
            ) as contribution,
            sum(
                case
                    when is_first_order
                    then
                        net_sales_excl_vat_eur
                        - refunds_excl_vat_eur
                        - coalesce(cost_of_goods_sold_excl_vat_eur, 0)
                        - coalesce(expected_return_losses_excl_vat_eur, 0)
                    else 0
                end
            ) as first_contribution
        from marts.fct_ecommerce_high_level__order_line_profits
        where
            is_sold_item
            and order_created_date >= date '2026-08-01'
            and order_created_date < date '2026-09-01'
    ),
    orders as (
        select
            count(*) as orders,
            sum(shipping_revenue_excl_vat_eur) as shipping,
            sum(
                case
                    when is_first_order then shipping_revenue_excl_vat_eur else 0
                end
            ) as first_shipping
        from marts.fct_orders_base__orders
        where
            not is_cancelled_order
            and order_created_date >= date '2026-08-01'
            and order_created_date < date '2026-09-01'
    ),
    costs as (
        select
            sum(order_cost_excl_vat_eur) as costs,
            sum(
                case when o.is_first_order then order_cost_excl_vat_eur else 0 end
            ) as first_costs
        from marts.fct_orders_base__order_costs c
        join marts.fct_orders_base__orders o on c.order_id = o.order_id
        where
            not c.is_cancelled_order
            and c.order_created_date >= date '2026-08-01'
            and c.order_created_date < date '2026-09-01'
    ),
    returns as (
        select
            sum(return_costs_excl_vat_eur) as returns,
            sum(
                case when o.is_first_order then return_costs_excl_vat_eur else 0 end
            ) as first_returns
        from marts.fct_orders_base__returns r
        join marts.fct_orders_base__orders o on r.order_id = o.order_id
        where
            r.is_sold_item
            and r.order_created_date >= date '2026-08-01'
            and r.order_created_date < date '2026-09-01'
    ),
    spend as (
        select sum(marketing_spend_excl_vat_eur) as spend
        from marts.fct_marketing_base__ad_spend
        where
            ad_spend_date >= date '2026-08-01' and ad_spend_date < date '2026-09-01'
    ),
    plan as (
        select sum(target_value) as plan
        from marts.fct_planning_base__daily_targets
        where
            metric_name = 'total_expected_contribution_profit_excl_vat'
            and target_date >= date '2026-08-01'
            and target_date < date '2026-09-01'
    ),
    amounts as (
        select
            contribution + shipping - costs - returns as cm2,
            contribution + shipping - costs - returns - spend as cm3,
            first_contribution
            + first_shipping
            - first_costs
            - first_returns as first_cm2,
            sales,
            orders,
            spend,
            plan
        from lines
        cross join orders
        cross join costs
        cross join returns
        cross join spend
        cross join plan
    )
select
    cm2,
    cm3,
    cm3 / sales,
    cm3 / orders,
    first_cm2 - spend,
    first_cm2 / spend,
    (cm3 - plan) / abs(plan)
from amounts
"""


@pytest.mark.parametrize(
    "entry",
    [
        e
        for e in read_golden(SEMANTIC)[0]
        if e["file"].endswith("ecommerce_composites.yml")
    ],
    ids=lambda entry: entry["question"],
)
def test_composite_breakdowns_match_marts(
    stack: E2eStack, admin: httpx.Client, entry: dict[str, Any]
) -> None:
    response = admin.post(
        "/api/v1/query", json={"dataset": entry["dataset"], "aql": entry["aql"]}
    )
    assert response.status_code == 200, response.text
    answer = response.json()
    [expected] = stack.jobs_python(READ_MARTS, stack.warehouse, COMPOSITE_SQL)
    assert len(answer["result"]["records"]) == len(entry["expected"]) > 0
    for row in answer["result"]["records"]:
        assert close(expected, row[1:], Decimal("0.000001")), (expected, row)
    assert sum(w["code"] == "repeated_total" for w in answer["warnings"]) == 7


CHILD_MODELS = ("fct_orders_base__order_costs", "fct_orders_base__returns")
CHILD_FIELDS = [
    f"{model}.{field}"
    for model in CHILD_MODELS
    for field in re.findall(
        r"^  dimension (\w+) \{",
        (SEMANTIC / "models/orders_base" / f"{model}.model.aml").read_text(),
        re.MULTILINE,
    )
]
COMPOSITE_MEASURES = (
    "total_expected_contribution_before_marketing_excl_vat, "
    "total_expected_contribution_profit_excl_vat, expected_contribution_margin_rate, "
    "average_expected_contribution_profit_per_order_excl_vat, "
    "total_first_order_contribution_profit_excl_vat, "
    "first_order_contribution_to_acquisition_cost_ratio, "
    "plan_variance_of_total_expected_contribution_profit_excl_vat"
)
HIDDEN_CHILD_FIELDS = {
    "fct_orders_base__returns": {
        "order_id",
        "order_line_id",
        "product_id",
        "variant_id",
        "order_created_date",
        "is_sold_item",
    },
    "fct_orders_base__order_costs": {
        "order_id",
        "order_created_date",
        "is_cancelled_order",
    },
    "fct_service_base__complaints": {"order_id"},
}


@pytest.mark.parametrize("model", CHILD_MODELS)
def test_every_child_breakdown_repeats_contribution(
    stack: E2eStack, admin: httpx.Client, model: str
) -> None:
    [expected] = stack.jobs_python(READ_MARTS, stack.warehouse, COMPOSITE_SQL)
    for field in (field for field in CHILD_FIELDS if field.startswith(model + ".")):
        response = admin.post(
            "/api/v1/query",
            json={
                "dataset": "ecommerce_profit",
                "page_size": 1000,
                "aql": (
                    f"explore {{ dimensions {{ c: {field} }} "
                    f"measures {{ {COMPOSITE_MEASURES} }} filters {{ "
                    "dim_ecommerce_high_level__dates.calendar_date "
                    "| month() == @2026-08-01 } sorts { c asc } }"
                ),
            },
        )
        assert response.status_code == 200, response.text
        answer = response.json()
        assert answer["result"]["records"]
        assert not answer["has_more"]
        for row in answer["result"]["records"]:
            assert close(expected, row[1:], Decimal("0.000001")), (field, expected, row)
        if len(answer["result"]["records"]) > 1:
            assert (
                sum(w["code"] == "repeated_total" for w in answer["warnings"]) == 7
            ), (field, answer["warnings"])


def test_child_copies_are_not_catalog_breakdowns(admin: httpx.Client) -> None:
    observed = set()
    for dataset in ("ecommerce_returns", "ecommerce_operations", "ecommerce_profit"):
        response = admin.get(f"/api/v1/datasets/{dataset}")
        assert response.status_code == 200, response.text
        answer = response.json()
        for model in answer["models"]:
            if model["name"] in HIDDEN_CHILD_FIELDS:
                observed.add(model["name"])
                names = {f["name"] for f in model["fields"]}
                assert names
                assert not names & HIDDEN_CHILD_FIELDS[model["name"]]
        offered = {d["id"].removeprefix("dimension:") for d in answer["dimensions"]}
        for model, fields in HIDDEN_CHILD_FIELDS.items():
            assert not offered & {f"{model}.{field}" for field in fields}
    assert observed == set(HIDDEN_CHILD_FIELDS)


def test_child_date_filter_keeps_total_but_dates_selects_the_day(
    stack: E2eStack, admin: httpx.Client
) -> None:
    [month] = stack.jobs_python(READ_MARTS, stack.warehouse, COMPOSITE_SQL)
    [day] = stack.jobs_python(
        READ_MARTS,
        stack.warehouse,
        """
        select (
            select sum(net_sales_excl_vat_eur - refunds_excl_vat_eur
                - coalesce(cost_of_goods_sold_excl_vat_eur, 0)
                - coalesce(expected_return_losses_excl_vat_eur, 0))
            from marts.fct_ecommerce_high_level__order_line_profits
            where is_sold_item and order_created_date = date '2026-08-06'
        ) + (
            select sum(shipping_revenue_excl_vat_eur)
            from marts.fct_orders_base__orders
            where not is_cancelled_order and order_created_date = date '2026-08-06'
        ) - (
            select sum(order_cost_excl_vat_eur)
            from marts.fct_orders_base__order_costs
            where not is_cancelled_order and order_created_date = date '2026-08-06'
        ) - (
            select sum(return_costs_excl_vat_eur)
            from marts.fct_orders_base__returns
            where is_sold_item and order_created_date = date '2026-08-06'
        )
    """,
    )
    assert close(["312.90"], day, Decimal("0.01"))
    for field, expected in [
        ("fct_orders_base__order_costs.order_created_date", month[:1]),
        ("dim_ecommerce_high_level__dates.calendar_date", day),
    ]:
        response = admin.post(
            "/api/v1/query",
            json={
                "dataset": "ecommerce_profit",
                "aql": (
                    "explore { measures { "
                    "total_expected_contribution_before_marketing_excl_vat } "
                    "filters { dim_ecommerce_high_level__dates.calendar_date "
                    "| month() == @2026-08-01, "
                    f"{field} == @2026-08-06 }} }}"
                ),
            },
        )
        assert response.status_code == 200, response.text
        assert close(
            expected, response.json()["result"]["records"][0], Decimal("0.000001")
        )


def copy_parent(field: str, available: set[str]) -> str | None:
    parent = COPY_PARENTS[field]
    choices = [parent]
    if parent.endswith(".product_id"):
        choices.append("dim_products_base__products.product_id")
    elif parent.endswith(".order_created_date"):
        choices.append("dim_ecommerce_high_level__dates.calendar_date")
    return next((p for p in choices if p in available), None)


def copy_sample(
    blocks: tuple[AmlBlock, ...],
    *,
    full: bool = False,
    datasets: set[str] | None = None,
) -> set[tuple[str, str, str]]:
    """Each copy once, or every pair when full, from datasets if named."""
    models = {b.name: b for b in blocks if b.kind == "model"}
    available = {
        b.name: {
            f"{m}.{f.name}"
            for m in b.models
            for f in models[m].fields
            if f.kind == "dimension"
        }
        for b in blocks
        if b.kind == "dataset"
    }
    chosen: dict[str | tuple[str, str, str], tuple[str, str, str]] = {}
    for pair in sorted(warning_candidates(blocks), key=warning_rank):
        dataset, _, field = pair
        if datasets is not None and dataset not in datasets:
            continue
        if field in COPY_PARENTS and copy_parent(field, available[dataset]) is not None:
            chosen.setdefault(pair if full else field, pair)
    return set(chosen.values())


def reset_query_rate(stack: E2eStack) -> None:
    # Use the container's authenticated TCP login, as E2eStack.sql does for reads.
    stack.compose(
        "exec",
        "-T",
        "api",
        "node",
        "--input-type=module",
        "-",
        stdin="""
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.DATABASE_URL});
await client.connect();
try {
    await client.query('delete from query_rate', []);
} finally { await client.end(); }
""",
    )


# The oracles send this many queries at once, each thread with its own client.
# The api admits two anfra queries at a time (ANFRA_QUERIES_IN_FLIGHT); four
# keeps both slots busy while two answers are checked, audited and stored.
ORACLE_THREADS = 4
# The api's anfra budget, ANFRA_TIMEOUT_MS in services/ops-runtime.ts, is 30 s;
# an answer that took this long used it.
ANFRA_BUDGET_SECONDS = 28
Row = list[str | bool | None]


class OracleBudget:
    """The oracle principal's query budget, shared by the oracle's threads.

    At most size requests go out between two resets of the query rate, and a
    reset waits until none is in flight, so the api never counts more between
    resets than it did when the oracle asked one query at a time.
    """

    def __init__(self, stack: E2eStack, size: int) -> None:
        self.stack = stack
        self.size = size
        self.left = 0
        self.in_flight = 0
        self.requests = 0
        # Answers per status, and those that asked to repeat for warnings.
        self.statuses: Counter[int] = Counter()
        self.incomplete = 0
        self.started = time.monotonic()
        self.condition = threading.Condition()
        self.local = threading.local()
        self.clients: list[httpx.Client] = []

    @contextmanager
    def slot(self) -> Iterator[httpx.Client]:
        with self.condition:
            while self.left == 0:
                if self.in_flight:
                    self.condition.wait()
                else:
                    reset_query_rate(self.stack)
                    self.left = self.size
            self.left -= 1
            self.in_flight += 1
            self.requests += 1
        try:
            yield self.client()
        finally:
            with self.condition:
                self.in_flight -= 1
                self.condition.notify_all()

    def client(self) -> httpx.Client:
        if not hasattr(self.local, "client"):
            client = httpx.Client(
                base_url=self.stack.url, headers={"Origin": self.stack.url}, timeout=600
            )
            signed = client.post(
                "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
            )
            assert signed.status_code == 200
            with self.condition:
                self.clients.append(client)
            self.local.client = client
        mine: httpx.Client = self.local.client
        return mine

    def query(self, body: dict[str, Any]) -> httpx.Response:
        """A 503 says retry: eight oracle queries can fill the api's two anfra
        slots or the principal's answer share, which one query at a time
        never does."""
        expires = time.monotonic() + 600
        while True:
            with self.slot() as client:
                response = client.post("/api/v1/query", json=body)
            with self.condition:
                self.statuses[response.status_code] += 1
                self.incomplete += response.status_code == 200 and any(
                    w["code"] == "warnings_incomplete"
                    for w in response.json()["warnings"]
                )
            if response.status_code != 503 or time.monotonic() > expires:
                return response
            time.sleep(0.5)

    def page(self, result_id: str, cursor: str) -> httpx.Response:
        with self.slot() as client:
            return client.get(
                f"/api/v1/query-results/{result_id}",
                params={"cursor": cursor, "page_size": 1000},
            )

    def close(self, summary: list[str], oracle: str) -> None:
        for client in self.clients:
            client.close()
        summary.append(
            f"{self.stack.warehouse:<8} {oracle}: {self.requests} requests, "
            f"{ORACLE_THREADS} at a time, in {time.monotonic() - self.started:.1f} s; "
            f"queries by status {dict(sorted(self.statuses.items()))}, "
            f"{self.incomplete} repeated for incomplete warnings"
        )


@pytest.fixture
def oracle_budget(
    request: pytest.FixtureRequest, stack: E2eStack, summary: list[str]
) -> Iterator[Callable[[int], OracleBudget]]:
    budgets: list[OracleBudget] = []

    def make(size: int) -> OracleBudget:
        budgets.append(OracleBudget(stack, size))
        return budgets[-1]

    yield make
    for budget in budgets:
        budget.close(summary, request.node.name)


def test_every_template_metric_passes_the_plan_allowlist(
    stack: E2eStack,
    oracle_budget: Callable[[int], OracleBudget],
    summary: list[str],
) -> None:
    """Every plan anfra compiles for a template metric calls only functions
    BOUND_PLAN_FUNCTIONS holds (apps/api/src/semantic/masked-plan.ts), on
    each warehouse's own dialect: an off-list call refuses every such query
    for every user as passthrough_not_allowed. One query per metric and shape;
    a breakdown anfra cannot relate moves on to the next candidate.

    A shape the warehouse cannot answer within the api's 30 s anfra budget is
    named in the summary, not proved here: on the Postgres sample about ten
    do. Their plans are proved compile-only on Postgres by
    masked-plan-functions_security_test.ts (docs/build/test-cuts.md)."""
    shapes = metric_shapes(read_repo(SEMANTIC))
    assert len({dataset for dataset, *_ in shapes}) >= 8
    assert len(shapes) > 300
    budget = oracle_budget(20)

    def ask(shape: tuple[str, str, str, list[str]]) -> str | None:
        dataset, metric, kind, candidates = shape
        last = "no candidate dimension"
        for aql in candidates:
            # engine_unavailable says retry in a few seconds: anfra did not
            # answer, which a busy machine can cause. Its detail is kept. An
            # answer that took the api's whole budget is a shape too slow for
            # this warehouse, retried once in case load made it so. Its three
            # retries held every thread at the budget's rate reset: on the
            # Postgres sample nine shapes never answer in time, and their 36
            # tries were most of this test's 526 s (Mac, 8 December 2026).
            tries = 4
            for attempt in range(4):
                response = budget.query({"dataset": dataset, "aql": aql, "limit": 1})
                body = response.json() if response.status_code != 200 else {}
                if response.elapsed.total_seconds() >= ANFRA_BUDGET_SECONDS:
                    tries = min(tries, attempt + 2)
                if body.get("error") != "engine_unavailable" or attempt + 1 == tries:
                    break
                time.sleep(3)
            if response.status_code == 200:
                return None
            if body.get("error") == "passthrough_not_allowed":
                return f"refused {dataset}.{metric} {kind}: {response.text}"
            last = f"{response.status_code} {response.text[:2000]}"
            if response.status_code != 400:
                break
        return f"unanswered {dataset}.{metric} {kind}: {last}"

    with ThreadPoolExecutor(ORACLE_THREADS) as pool:
        failures = [f for f in pool.map(ask, shapes) if f is not None]
    assert not [f for f in failures if f.startswith("refused")], failures
    slow = [f for f in failures if '"error":"engine_unavailable"' in f]
    over = [f.split(":")[0].removeprefix("unanswered ") for f in slow]
    summary.append(
        f"{stack.warehouse} plan allowlist: {len(shapes) - len(failures)} of "
        f"{len(shapes)} shapes answered; over the 30 s budget: "
        + (", ".join(over) or "none")
    )
    assert [f for f in failures if f not in slow] == []
    assert len(slow) <= (10 if stack.warehouse == "postgres" else 0), slow


def warning_projection(
    stack: E2eStack, observed: list[list[str]], *, every_field_reaches: bool = False
) -> WarningProjection:
    from metrics_book_runner.catalog.semantic import read_semantic

    nodes = list(read_semantic(CORE_ROOT / "templates/ecommerce").nodes.values())
    metadata = {
        n.name: {
            "relationships": [
                r.attrs
                for r in nodes
                if r.kind == "relationship" and r.dataset == n.name
            ],
            "dimensions": [
                [r.id.removeprefix("dimension:"), r.attrs.get("defined_in_dataset")]
                for r in nodes
                if r.kind == "dimension" and n.name in r.datasets
            ],
        }
        for n in nodes
        if n.kind == "dataset"
    }
    return run_projection(
        lambda stdin, timeout: stack.compose(
            "exec",
            "-T",
            "api",
            "node",
            "--input-type=module",
            "-",
            stdin=stdin,
            timeout=timeout,
        ),
        observed,
        metadata,
        every_field_reaches=every_field_reaches,
    )


def test_warning_oracle(
    stack: E2eStack,
    admin: httpx.Client,
    oracle_budget: Callable[[int], OracleBudget],
    rotation: str,
    summary: list[str],
) -> None:
    summary.append(f"{stack.warehouse} numeric warning rotation: {rotation}")
    state = (
        CORE_ROOT
        / ".metrics_book/state/semantic-oracle"
        / os.environ["MB_E2E_RUN_ID"]
        / stack.group
    )
    state.mkdir(parents=True, exist_ok=True)
    observations: list[list[str | bool | None]] = []
    refusals: list[tuple[str, str, str, str, int, str]] = []
    truncated: list[list[str | int]] = []
    unexplained: list[list[str | bool | None]] = []
    scope_refusals: list[list[object]] = []
    blocks = read_repo(SEMANTIC)
    models = {b.name: b for b in blocks if b.kind == "model"}
    # The counters belong to this disposable stack and its oracle principal.
    budget = oracle_budget(40)
    baseline_lock = threading.Lock()

    def send(
        dataset: str, metrics: list[str], field: str = "", predicate: str = ""
    ) -> tuple[dict[str, Any] | None, int, str]:
        expires = time.monotonic() + 600
        while True:
            response = budget.query(
                {
                    "dataset": dataset,
                    "limit": 50000 if metrics else 1,
                    "page_size": 1000,
                    "aql": (
                        "explore { dimensions { "
                        f"{('c: ' + field) if field else ''} }} "
                        f"measures {{ {', '.join(metrics)} }} filters {{ "
                        "dim_ecommerce_high_level__dates.calendar_date "
                        f"| month() == @2026-08-01 {predicate} }} "
                        f"{('sorts { c asc }') if field else ''} }}"
                    ),
                },
            )
            if response.status_code != 200 or not any(
                w["code"] == "warnings_incomplete" for w in response.json()["warnings"]
            ):
                break
            if time.monotonic() >= expires:
                pytest.fail(
                    f"warning decisions stayed incomplete: {dataset}, {metrics}, "
                    f"{field}, {predicate}"
                )
            time.sleep(1)
        if response.status_code != 200:
            error = response.json()["error"]
            # anfra decides the join; the api only classifies its message.
            assert error != "unrelated_dimensions" or (
                "Relationship not found" in response.json()["detail"]["message"]
            ), response.text
            return None, response.status_code, error
        answer = response.json()
        while answer["next_cursor"]:
            page = budget.page(answer["result_id"], answer["next_cursor"])
            assert page.status_code == 200, page.text
            answer["result"]["records"].extend(page.json()["result"]["records"])
            answer["next_cursor"] = page.json()["next_cursor"]
        if metrics and answer["has_more"]:
            truncated.append(
                [dataset, field, predicate, len(answer["result"]["records"])]
            )
        return answer, 200, ""

    def matrix(
        dataset: str, metrics: list[str], field: str = "", predicate: str = ""
    ) -> dict[str, dict[str, Any] | None]:
        return ask_alone_after_refusal(
            metrics, lambda scope: ask_scope(dataset, scope, field, predicate)
        )

    def ask_scope(
        dataset: str, metrics: list[str], field: str, predicate: str
    ) -> dict[str, dict[str, Any]] | None:
        answer, status, error = send(dataset, metrics, field, predicate)
        if answer is None:
            scope_refusals.append(
                [dataset, tuple(metrics), field, predicate, status, error]
            )
            if len(metrics) == 1:
                refusals.append((dataset, metrics[0], field, predicate, status, error))
            return None
        offset = int(bool(field))
        positions = {
            metric: answer["result"]["fields"].index(metric) for metric in metrics
        }
        return {
            metric: {
                "records": [
                    [*row[:offset], row[positions[metric]]]
                    for row in answer["result"]["records"]
                ],
                "scope": tuple(metrics),
                "warnings": [
                    w for w in answer["warnings"] if w.get("metric") == metric
                ],
                "unchecked": any(
                    w["code"] == "warnings_not_checked" for w in answer["warnings"]
                ),
            }
            for metric in metrics
        }

    every_candidate = warning_candidates(blocks)
    # This stack's datasets: the sweep is cut across stacks by dataset.
    part = set(
        oracle_datasets(stack.group, "test_warning_oracle")
        or {b.name for b in blocks if b.kind == "dataset"}
    )
    candidates = [pair for pair in every_candidate if pair[0] in part]
    selection = oracle_warning_sample(
        blocks, part, stack.warehouse, rotation, full=FULL_WARNING_SWEEP
    )
    anchor, _, _ = send(
        "ecommerce_profit",
        ["total_gross_profit_excl_vat"],
        predicate=", fct_orders_base__returns.return_reason == 'size_too_small'",
    )
    assert anchor is not None
    assert any(w["code"] == "filter_not_applied" for w in anchor["warnings"])
    for block in (b for b in blocks if b.kind == "dataset" and b.name in part):
        dataset = block.name
        metadata = admin.get(f"/api/v1/datasets/{dataset}").json()
        assert not metadata["truncated"]
        metrics = {f.name: f for f in block.fields if f.kind == "metric"}
        names = list(metrics)
        if not names:
            # Warnings belong to a metric, and warning_candidates pairs none
            # with a dataset that has none, such as ecommerce_exchange_rates.
            continue
        fields = {
            f"{model}.{f.name}": f
            for model in block.models
            for f in models[model].fields
            if f.kind == "dimension"
            and (not f.hidden or f"{model}.{f.name}" in COPY_PARENTS)
        }
        all_names = names
        selected = {(m, f) for d, m, f in selection if d == dataset}
        baseline = (
            {tuple(names): matrix(dataset, names)}
            if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
            else {}
        )
        definitions = {
            f"{f.model or b.name}.{f.name}": f for b in blocks for f in b.fields
        }
        definitions.update(metrics)

        def scoped(name: str, definitions: dict[str, AmlField]) -> bool:
            pending, seen = [name], set()
            while pending:
                key = pending.pop()
                if key in seen:
                    continue
                seen.add(key)
                if definitions[key].kind == "dimension":
                    if definitions[key].model is not None:
                        return True
                    continue
                words = {
                    m[0]
                    for m in TOKEN.finditer(definitions[key].definition or "")
                    if m.lastgroup == "word"
                }
                if words & {"dimensionalize", "with_relationships"}:
                    return True
                pending.extend(words & definitions.keys() - seen)
            return False

        unsure = {metric for metric in names if scoped(metric, definitions)}
        grouped_cache: dict[str, dict[str, dict[str, Any] | None]] = {}
        # The metrics each field model's first breakdown refused alone. Its
        # other fields ask the rest as one scope and each of these alone.
        refused_by_model: dict[str, frozenset[str]] = {}
        model_locks = {model: threading.Lock() for model in block.models}

        def grouped_matrix(
            dataset: str,
            names: list[str],
            name: str,
            refused_by_model: dict[str, frozenset[str]] = refused_by_model,
            model_locks: dict[str, threading.Lock] = model_locks,
        ) -> dict[str, dict[str, Any] | None]:
            model = name.split(".")[0]
            ask = partial(ask_scope, dataset, field=name, predicate="")
            with model_locks[model]:
                if model not in refused_by_model:
                    # A guess from the dataset's other models: a metric that
                    # answers costs one request alone, a missed one a refused
                    # scope asked again one metric at a time.
                    guess = frozenset().union(*list(refused_by_model.values()))
                    answers = ask_around_known_refusals(names, guess, ask)
                    refused_by_model[model] = frozenset(
                        metric for metric, answer in answers.items() if answer is None
                    )
                    return answers
            return ask_around_known_refusals(names, refused_by_model[model], ask)

        def check_field(
            name: str,
            field: AmlField,
            # Bound now: the pool finishes with each dataset before the next.
            dataset: str = dataset,
            block: AmlBlock = block,
            all_names: list[str] = all_names,
            selected: set[tuple[str, str]] = selected,
            unsure: set[str] = unsure,
            baseline: dict[tuple[str, ...], dict[str, Any]] = baseline,
            grouped_cache: dict[str, dict[str, dict[str, Any] | None]] = grouped_cache,
        ) -> tuple[list[Row], list[Row]]:
            seen: list[Row] = []
            odd: list[Row] = []
            names = (
                all_names
                if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
                else [m for m in all_names if (m, name) in selected]
            )
            if not names:
                return seen, odd
            use = (
                "both"
                if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
                else warning_use(dataset, name, rotation)
            )
            grouped = None
            answers = []
            if use != "filter":
                if name not in grouped_cache:
                    grouped_cache[name] = grouped_matrix(dataset, names, name)
                grouped = grouped_cache[name]
                answers.append(("breakdown", grouped, 1))
            rows: list[list[Any]] = (
                next((a["records"] for a in grouped.values() if a and a["records"]), [])
                if grouped is not None
                else []
            )
            # A returned breakdown member serves as the filter's value; only a
            # field no breakdown answered asks for one.
            if grouped is None or not rows:
                member, status, error = send(dataset, [], name)
                assert member is not None, (name, status, error)
                rows = member["result"]["records"]
            value = rows[0][0] if rows else None
            literal = (
                "null"
                if value is None
                else str(value).lower()
                if isinstance(value, bool) or field.type == "number"
                else "@" + str(value)[:10]
                if field.type == "date"
                else "@" + str(value)[:7] + "-01"
                if field.type == "datetime"
                else "'" + str(value).replace("'", "\\'") + "'"
            )
            target = name + " | month()" if field.type == "datetime" else name
            equal = f", {target} {'is' if value is None else '=='} {literal}"
            if use != "breakdown":
                filtered = matrix(dataset, names, predicate=equal)
                answers.append(("filter", filtered, 0))
            grouped_scopes = {tuple(names): grouped} if grouped is not None else {}
            # The complement only explains a silent unchanged answer, so it is
            # asked for a scope when one needs it, on every sweep.
            complement_scopes: dict[tuple[str, ...], dict[str, Any]] = {}
            for metric in names:
                grouped_metric = grouped[metric] if grouped is not None else None
                group_rows = grouped_metric["records"] if grouped_metric else []
                for kind, by_metric, offset in answers:
                    answer = by_metric[metric]
                    if answer is None:
                        seen.append(
                            [dataset, metric, name, kind, None, None, "refused"]
                        )
                        continue
                    scope = answer["scope"]
                    with baseline_lock:
                        if scope not in baseline:
                            baseline[scope] = matrix(dataset, list(scope))
                    base = baseline[scope][metric]
                    assert base is not None
                    [total] = base["records"]
                    rows = answer["records"]
                    unchanged = bool(rows) and all(
                        close(total, row[offset:], Decimal("0.000001")) for row in rows
                    )
                    coarse = kind == "filter" and any(
                        w["code"] == "filter_applied_through_relationship"
                        and w["field"] == name
                        for w in answer["warnings"]
                    )
                    warned = coarse or any(
                        w["code"] == f"{kind}_not_applied" and w["field"] == name
                        for w in answer["warnings"]
                    )
                    reason = "shared_key" if coarse else ""
                    if coarse:
                        declared = {
                            f"{left}.{lf} {'>' if op == '>' else '-'} {right}.{rf}"
                            for (
                                left,
                                lf,
                                right,
                                rf,
                                active,
                                direction,
                                op,
                            ) in block.relationships
                            if active and direction == "two_way"
                        }
                        assert all(
                            w["relationship"] in declared
                            for w in answer["warnings"]
                            if w["code"] == "filter_applied_through_relationship"
                            and w["field"] == name
                        )
                    if unchanged and not warned:
                        if grouped is None:
                            grouped = grouped_matrix(dataset, names, name)
                            grouped_cache[name] = grouped
                            grouped_scopes[tuple(names)] = grouped
                        grouped_metric = grouped[metric]
                        group_rows = grouped_metric["records"] if grouped_metric else []
                        same_scope = (
                            grouped_metric is not None
                            and grouped_metric["scope"] == scope
                        )
                        # A scope holding a metric this field's breakdown
                        # refused alone is refused too: asking it again only
                        # repeats a known refusal.
                        scope_refused = any(
                            metric_name in grouped and grouped[metric_name] is None
                            for metric_name in scope
                        )
                        if (
                            not same_scope
                            and grouped_metric is not None
                            and not scope_refused
                        ):
                            if scope not in grouped_scopes:
                                grouped_scopes[scope] = matrix(
                                    dataset, list(scope), name
                                )
                            grouped_metric = grouped_scopes[scope][metric]
                            group_rows = (
                                grouped_metric["records"] if grouped_metric else []
                            )
                            same_scope = (
                                grouped_metric is not None
                                and grouped_metric["scope"] == scope
                            )
                        moved = bool(same_scope) and any(
                            not close(total, row[1:], Decimal("0.000001"))
                            for row in group_rows
                        )
                        # The complement is read only when the breakdown in
                        # the same scope has not already shown the field moves
                        # the metric.
                        counter = None
                        if not moved:
                            if scope not in complement_scopes:
                                complement_scopes[scope] = matrix(
                                    dataset,
                                    list(scope),
                                    predicate=f", {target} != {literal}",
                                )
                            counter = complement_scopes[scope][metric]
                        moved = moved or (
                            counter is not None
                            and counter["scope"] == scope
                            and any(
                                not close(total, row, Decimal("0.000001"))
                                for row in counter["records"]
                            )
                        )
                        if moved:
                            reason = "counterfactual_moved"
                        elif (
                            (
                                total == [None]
                                or close(total, ["0"], Decimal("0.000001"))
                            )
                            and all(
                                close(total, row[1:], Decimal("0.000001"))
                                for row in group_rows
                            )
                            and (
                                counter is None
                                or all(
                                    close(total, row, Decimal("0.000001"))
                                    for row in counter["records"]
                                )
                            )
                        ):
                            reason = "zero_or_null"
                        elif metric in unsure and answer["unchecked"]:
                            reason = "unchecked_scope"
                        elif not same_scope and scope_refused:
                            reason = "refused_grouping"
                        elif same_scope and len(group_rows) == 1:
                            member = group_rows[0][0]
                            member_literal = (
                                "null"
                                if member is None
                                else str(member).lower()
                                if isinstance(member, bool) or field.type == "number"
                                else "@" + str(member)[:10]
                                if field.type == "date"
                                else "@" + str(member)[:7] + "-01"
                                if field.type == "datetime"
                                else "'" + str(member).replace("'", "\\'") + "'"
                            )
                            removed = matrix(
                                dataset,
                                list(scope),
                                predicate=f", {target} != {member_literal}",
                            )[metric]
                            assert removed is not None
                            assert removed["scope"] == scope
                            assert not removed["records"] or any(
                                not close(total, row, Decimal("0.000001"))
                                for row in removed["records"]
                            ), (dataset, metric, name, total, removed["records"])
                            reason = (
                                "one_member"
                                if all(
                                    row == [None]
                                    or close(row, ["0"], Decimal("0.000001"))
                                    for row in removed["records"]
                                )
                                else "counterfactual_moved"
                            )
                        elif (
                            # Both cohort rates read the cohort months model,
                            # which a date reaches only through its month's
                            # acquisition cohort: every day of August repeats
                            # August's cohorts, and a day outside the month
                            # moves the rate. The breakdown applies, at month
                            # grain, so no warning is right. Compiled on the
                            # pinned anfra, a calendar_date filter changes the
                            # SQL of both (6 December 2026). The payback period
                            # reads the acquisition cohorts, which the calendar
                            # joins on the month's start, so it repeats too.
                            metric
                            in {
                                "acquisition_cost_payback_period_in_months",
                                "cohort_retention_rate",
                                "cohort_net_sales_retention_rate",
                            }
                            and name == "dim_ecommerce_high_level__dates.calendar_date"
                            and same_scope
                        ):
                            outside = matrix(
                                dataset,
                                list(scope),
                                predicate=(
                                    ", dim_ecommerce_high_level__dates.calendar_date "
                                    "== @2026-09-01"
                                ),
                            )[metric]
                            assert outside is not None and outside["scope"] == scope
                            assert any(
                                not close(total, row, Decimal("0.000001"))
                                for row in outside["records"]
                            )
                            assert len(group_rows) == 31
                            assert all(
                                close(total, row[1:], Decimal("0.000001"))
                                for row in group_rows
                            )
                            assert kind == "breakdown" or any(
                                w["code"] == "filter_applied_through_relationship"
                                and w["field"] == name
                                for w in answer["warnings"]
                            )
                            reason = "cohort_month_grain"
                        elif (
                            metric == "share_of_net_sales_with_cost_recorded"
                            and close(total, ["1"], Decimal("0.000001"))
                            and same_scope
                            and len(group_rows) > 1
                            and all(
                                close(total, row[1:], Decimal("0.000001"))
                                for row in group_rows
                            )
                            and counter is not None
                            and all(
                                close(total, row, Decimal("0.000001"))
                                for row in counter["records"]
                            )
                        ):
                            reason = "complete_coverage"
                        elif (
                            # In the 0.1 sample a quarter of August's accepted
                            # returns are exchanged at each VAT rate that has
                            # any: 7 of 28 at 25% and 2 of 8 at 19%, 9 of 36 in
                            # all. So every rate and the complement repeat the
                            # total. The marts must show the rate splitting the
                            # returns into groups of different sizes, each with
                            # the total's share, and the breakdown must hold
                            # exactly those rates: one that did not apply would
                            # repeat the total for 21% too (20 December 2026).
                            metric == "share_of_returns_exchanged"
                            and name == "fct_orders_base__order_lines.vat_rate"
                            and same_scope
                            and len(group_rows) > 1
                            and counter is not None
                            and all(
                                close(total, row, Decimal("0.000001"))
                                for row in counter["records"]
                            )
                            and equal_exchange_shares(stack, total, group_rows)
                        ):
                            reason = "equal_shares"
                        else:
                            reason = "unexplained"
                    if (
                        warned
                        and not unchanged
                        and not coarse
                        and approved_empty_count(
                            (dataset, metric, name, kind), total, rows
                        )
                    ):
                        reason = "empty_count"
                    # Metrics asked together can change anfra's join context:
                    # a metric the field does not reach then repeats another
                    # value, such as null new customers by a customer lifetime
                    # field, instead of its total. The warning claims the field
                    # does not filter or split the metric, not which value the
                    # metric takes beside other metrics. So such a pair passes
                    # only when the combined answer itself shows the field's
                    # value selects nothing (a breakdown repeats one value on
                    # two or more rows; a filter answers the same for the
                    # field's other values) and the metric asked alone repeats
                    # its own total, warned. docs/build/test-cuts.md, "Warning
                    # sweep asks a combined scope's warned metric alone".
                    other_context = (
                        warned
                        and not unchanged
                        and not coarse
                        and reason != "empty_count"
                        and len(scope) > 1
                        and len({tuple(row[offset:]) for row in rows}) == 1
                    )
                    if other_context and kind == "breakdown":
                        other_context = len(rows) > 1
                    elif other_context:
                        if scope not in complement_scopes:
                            complement_scopes[scope] = matrix(
                                dataset,
                                list(scope),
                                predicate=f", {target} != {literal}",
                            )
                        others = complement_scopes[scope][metric]
                        other_context = (
                            others is not None
                            and others["scope"] == scope
                            and bool(others["records"])
                            and all(
                                close(rows[0], row, Decimal("0.000001"))
                                for row in others["records"]
                            )
                        )
                    if other_context:
                        alone = matrix(
                            dataset,
                            [metric],
                            name if kind == "breakdown" else "",
                            "" if kind == "breakdown" else equal,
                        )[metric]
                        with baseline_lock:
                            if (metric,) not in baseline:
                                baseline[(metric,)] = matrix(dataset, [metric])
                        own = baseline[(metric,)][metric]
                        if (
                            alone is not None
                            and own is not None
                            and alone["records"]
                            and all(
                                close(
                                    own["records"][0], row[offset:], Decimal("0.000001")
                                )
                                for row in alone["records"]
                            )
                            and any(
                                w["code"] == f"{kind}_not_applied"
                                and w["field"] == name
                                for w in alone["warnings"]
                            )
                        ):
                            reason = "scope_context"
                    if (
                        warned
                        and not unchanged
                        and not coarse
                        and not reason
                        and (dataset, metric, name, kind) in APPROVED_TARGET_BREAKDOWNS
                    ):
                        reason = "target_not_split"
                    seen.append(
                        [dataset, metric, name, kind, unchanged, warned, reason]
                    )
                    if unexplained_observation(seen[-1], coarse):
                        odd.append(seen[-1])
            return seen, odd

        with ThreadPoolExecutor(ORACLE_THREADS) as pool:
            for seen, odd in pool.map(check_field, fields, fields.values()):
                observations.extend(seen)
                unexplained.extend(odd)
        checked = [row for row in observations if row[0] == dataset]
        if stack.warehouse == "postgres":
            assert {row[1] for row in checked} == {m for m, _ in selected}
        else:
            assert {row[1] for row in checked} == set(all_names)
        assert {row[2] for row in checked} == (
            set(fields)
            if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
            else {f for _, f in selected}
        )
        for label, data in [
            ("oracle", observations),
            ("refusals", refusals),
            ("truncated", truncated),
            ("scope-refusals", scope_refusals),
        ]:
            output_label = (
                label
                if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
                else "sample-" + label
            )
            (state / f"{output_label}-{stack.warehouse}.json").write_text(
                json.dumps(data, indent=2)
            )
    assert not unexplained, unexplained
    if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse):
        for dataset in {row[0] for row in observations}:
            require_approved_target_breakdowns(observations, dataset)
    warned = [
        [str(value) for value in row[:4]] for row in observations if row[5] is True
    ]
    anchor_pair = [
        "ecommerce_profit",
        "total_gross_profit_excl_vat",
        "fct_orders_base__returns.return_reason",
        "filter",
    ]
    warned.append(anchor_pair)
    projection = warning_projection(stack, warned)
    require_projection_membership(warned, projection.rows)
    # Mutation: treating every field as reaching its metric hides ignored filters.
    weakened = warning_projection(stack, [anchor_pair], every_field_reaches=True)
    with pytest.raises(AssertionError, match="warning projection") as rejected:
        require_projection_membership([anchor_pair], weakened.rows)
    summary.append(
        f"{stack.warehouse} warning projection membership: {len(warned)} passed, "
        f"{projection.decisions} decisions in {projection.seconds:.1f} s; "
        f"every field reaches its metric rejected: {rejected.value}"
    )
    if stack.warehouse == "postgres":
        assert {(r[0], r[1]) for r in observations} == {(d, m) for d, m, _ in selection}
        assert {r[2] for r in observations} == {f for _, _, f in selection}
    else:
        assert {(r[0], r[1]) for r in observations} == {
            (d, m) for d, m, _ in candidates
        }
        assert {r[2] for r in observations} == {f for _, _, f in candidates}
    # A sample cut by dataset can leave a part without a warned pair; the
    # full sweep warns in every part, and an uncut sample warns somewhere.
    assert any(isinstance(row[5], bool) and row[5] for row in observations) or (
        not full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse)
        and part != {b.name for b in blocks if b.kind == "dataset"}
    )
    refused_groups = {
        (r[0], r[1], r[2], r[4], r[5]) for r in refusals if r[2] and not r[3]
    }
    # anfra 0.24.0 refuses a breakdown by a field whose model no relationship
    # joins to the metric's with "Relationship not found". The api reads that
    # message, classifies it and answers 400 unrelated_dimensions without a
    # retry. Counted by compiling every refused field's metrics alone on the
    # pinned anfra: customers grew from 64 with the two order fields of #694,
    # which cannot split number_of_active_customers; inventory stayed at 517.
    expected_refusals = {
        ("ecommerce_customers", 400, "unrelated_dimensions"): 66,
        ("ecommerce_inventory", 400, "unrelated_dimensions"): 517,
    }
    actual_refusals = Counter((r[0], r[3], r[4]) for r in refused_groups)
    if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse):
        # One observation per candidate and use, refused breakdowns included,
        # so the count follows the template: 10,954 pairs until #694 added
        # late_delivery_rate, two order fields and the city fields of the map,
        # 11,255 until #914 joined the city fields to ecommerce_sales too.
        assert len(every_candidate) == 11411
        assert sorted(tuple(r[:4]) for r in observations) == sorted(
            (d, m, f, kind)
            for d, m, f in candidates
            for kind in ("breakdown", "filter")
        )
        warned_rows = [
            [value for value in row[:4] if isinstance(value, str)]
            for row in observations
            if isinstance(row[5], bool) and row[5]
        ]
        # The pin covers the whole sweep: the last part to finish checks
        # every part's warned rows together.
        parts = [
            group
            for group, tests in ORACLE_DATASETS.items()
            if "test_warning_oracle" in tests
        ]
        if stack.group in parts:
            require_every_part(parts, stack.warehouse, run_groups(GROUP_SECONDS))
        combined = combine_parts(
            state.parent / f"warned-{stack.warehouse}",
            stack.group,
            parts if stack.group in parts else [stack.group],
            warned_rows,
        )
        summary.append(
            f"{stack.warehouse} {stack.group} warned pairs: {len(warned_rows)}, "
            f"SHA-256 {warned_pairs_digest(warned_rows)}"
        )
        if combined is not None:
            # Recorded before the pin is checked, so a failing run names the
            # count and digest a reviewed re-pin would need.
            summary.append(
                f"{stack.warehouse} warned pairs: {len(combined)}, "
                f"SHA-256 {warned_pairs_digest(combined)}"
            )
            require_approved_warning_delta(combined)
        assert {tuple(r[:4]) for r in observations if r[-1] == "empty_count"} == {
            pair for pair in APPROVED_COUNT_BREAKDOWNS if pair[0] in part
        }
        assert actual_refusals == {
            key: count for key, count in expected_refusals.items() if key[0] in part
        }, refusals
    else:
        assert all(
            count <= expected_refusals.get(key, 0)
            for key, count in actual_refusals.items()
        ), refusals
    assert all(r[2] and not r[3] for r in refusals), refusals


def test_parent_copy_oracle(
    stack: E2eStack, admin: httpx.Client, oracle_budget: Callable[[int], OracleBudget]
) -> None:
    blocks = read_repo(SEMANTIC)
    models = {b.name: b for b in blocks if b.kind == "model"}
    records: list[dict[str, Any]] = []
    refused: list[tuple[str, str, str, int, str]] = []
    unanswered: list[list[str]] = []
    different: set[str] = set()
    observed: set[str] = set()
    offered: set[str] = set()
    budget = oracle_budget(40)

    def query(
        dataset: str, metric: str, field: str
    ) -> tuple[list[list[Any]] | None, tuple[str, str, str, int, str] | None]:
        response = budget.query(
            {
                "dataset": dataset,
                "limit": 50000,
                "page_size": 1000,
                "aql": (
                    f"explore {{ dimensions {{ c: {field} }} measures {{ {metric} }} "
                    "filters { dim_ecommerce_high_level__dates.calendar_date "
                    "| month() == @2026-08-01 } }"
                ),
            },
        )
        if response.status_code != 200:
            status, error = response.status_code, response.json()["error"]
            # anfra decides the join; the api only classifies its message.
            assert error != "unrelated_dimensions" or (
                "Relationship not found" in response.json()["detail"]["message"]
            ), response.text
            return None, (dataset, metric, field, status, error)
        answer = response.json()
        while answer["next_cursor"]:
            page = budget.page(answer["result_id"], answer["next_cursor"])
            assert page.status_code == 200, page.text
            answer["result"]["records"].extend(page.json()["result"]["records"])
            answer["next_cursor"] = page.json()["next_cursor"]
        assert not answer["has_more"]
        return ordered(answer["result"]["records"]), None

    # This stack's datasets: the comparison is cut across stacks by dataset.
    # Every dataset's metadata is still read for what the catalog offers.
    part = set(
        oracle_datasets(stack.group, "test_parent_copy_oracle")
        or {b.name for b in blocks if b.kind == "dataset"}
    )
    # A part's sample covers each copy its own datasets offer.
    selection = copy_sample(blocks, full=FULL_WARNING_SWEEP, datasets=part)
    for block in (b for b in blocks if b.kind == "dataset"):
        metadata = admin.get(f"/api/v1/datasets/{block.name}").json()
        assert not metadata["truncated"]
        if block.name == "ecommerce_customers":
            assert any(
                f["name"] == "cohort_month_start_date"
                for m in metadata["models"]
                if m["name"] == "fct_ecommerce_high_level__cohort_months"
                for f in m["fields"]
            )
        offered.update(
            f"{m['name']}.{f['name']}" for m in metadata["models"] for f in m["fields"]
        )
        available = {
            f"{m}.{f.name}"
            for m in block.models
            for f in models[m].fields
            if f.kind == "dimension"
        }
        cache: dict[tuple[str, str], list[list[Any]] | None] = {}
        metrics = [f.name for f in block.fields if f.kind == "metric"]
        pairs = [
            (field, parent, metric)
            for field in COPY_PARENTS
            if field in available
            for parent in [copy_parent(field, available)]
            if parent is not None
            for metric in metrics
            if (block.name, metric, field) in selection
        ]
        # Other requested metrics can change join context. Compare these alone.
        keys = list(dict.fromkeys((m, name) for f, p, m in pairs for name in (f, p)))
        with ThreadPoolExecutor(ORACLE_THREADS) as pool:
            answers = pool.map(
                query, [block.name] * len(keys), *zip(*keys, strict=True)
            )
            for key, (answer, refusal) in zip(keys, answers, strict=True):
                cache[key] = answer
                refused.extend([refusal] if refusal else [])
        for field, parent, metric in pairs:
            before, after = cache[metric, field], cache[metric, parent]
            if before is None or after is None:
                unanswered.append([block.name, metric, field, parent])
                continue
            observed.add(field)
            changed = len(before) != len(after) or any(
                not close(left, right, Decimal("0.000001"))
                for left, right in zip(before, after, strict=True)
            )
            if changed:
                different.add(field)
            records.append(
                {
                    "dataset": block.name,
                    "metric": metric,
                    "field": field,
                    "parent": parent,
                    "changed": changed,
                    "original": before,
                    "canonical": after,
                }
            )
    state = CORE_ROOT / ".metrics_book/state/semantic-oracle"
    state.mkdir(parents=True, exist_ok=True)
    prefix = (
        "" if full_warning_sweep(FULL_WARNING_SWEEP, stack.warehouse) else "sample-"
    )
    for label, data in [
        ("single", records),
        ("refused", refused),
        ("unanswered", unanswered),
    ]:
        name = f"{prefix}copy-{label}-{stack.group}-{stack.warehouse}.json"
        (state / name).write_text(json.dumps(data, indent=2))
    assert records
    assert all((r[3], r[4]) == (400, "unrelated_dimensions") for r in refused), refused
    # Each part sees its datasets' copies; the parts' datasets together are
    # every dataset with a metric (test_warning_sweep_mode.py), so together
    # they see every copy.
    copies = {field for _, _, field in selection}
    everything = {b.name for b in blocks if b.kind == "dataset"}
    assert part != everything or copies == set(COPY_PARENTS)
    assert observed | {r[2] for r in unanswered} == copies
    if FULL_WARNING_SWEEP:
        assert observed == copies
        # Each copy query compiled alone on the pinned anfra 0.24.0: these
        # 115 answer "Relationship not found" (5 are active customers by an
        # order, lifetime or cohort field; 110 are inventory's stock and
        # sell-through metrics by an order line field), every other answers.
        # The same 115 were 502 engine_unavailable while anfra's message was
        # hidden.
        pinned = {"ecommerce_customers": 5, "ecommerce_inventory": 110}
        assert Counter(r[0] for r in refused) == {
            dataset: count for dataset, count in pinned.items() if dataset in part
        }, refused
        assert bool(unanswered) == bool(part & pinned.keys())
    exceptions = {
        "fct_orders_base__orders.customer_id",
        "fct_orders_base__order_lines.sales_channel",
        "fct_orders_base__order_lines.customer_type",
        "fct_orders_base__order_lines.shipping_country_code",
    }
    assert exceptions <= offered
    for record in records:
        if (
            record["field"] == "fct_orders_base__orders.customer_id"
            and record["changed"]
        ):
            assert {row[-1] for row in record["original"]} == {
                row[-1] for row in record["canonical"]
            }
            assert len({row[-1] for row in record["original"]}) == 1
        if (
            record["field"] in exceptions - {"fct_orders_base__orders.customer_id"}
            and record["changed"]
        ):
            assert record["dataset"] == "ecommerce_site"
            assert record["metric"] in {
                "store_conversion_rate",
                "average_net_sales_per_session_excl_vat",
            }
    assert not (different - exceptions) & offered, sorted(
        (different - exceptions) & offered
    )
    if FULL_WARNING_SWEEP:
        # A copy is hidden or offered on its model, for every dataset at once,
        # so one that matches its parent here can still differ in another
        # part's dataset: order line copies match in ecommerce_sales and differ
        # in ecommerce_site. Every copy unchanged in every part must be
        # offered: the last part to finish checks every part's rows together.
        parts = [
            group
            for group, tests in ORACLE_DATASETS.items()
            if "test_parent_copy_oracle" in tests
        ]
        if stack.group in parts:
            require_every_part(parts, stack.warehouse, run_groups(GROUP_SECONDS))
        combined = combine_parts(
            state / os.environ["MB_E2E_RUN_ID"] / f"copies-{stack.warehouse}",
            stack.group,
            parts if stack.group in parts else [stack.group],
            [[field, str(field in different)] for field in sorted(observed)],
        )
        if combined is not None:
            everywhere = {field for field, _ in combined}
            differs = {field for field, changed in combined if changed == "True"}
            assert everywhere == set(COPY_PARENTS), sorted(
                everywhere ^ set(COPY_PARENTS)
            )
            assert everywhere - differs <= offered, sorted(
                everywhere - differs - offered
            )


def test_warning_shapes_oracle(
    stack: E2eStack, oracle_budget: Callable[[int], OracleBudget]
) -> None:
    reason = "fct_orders_base__returns.return_reason"
    channel = "fct_orders_base__orders.sales_channel"
    gross = "total_gross_profit_excl_vat"
    budget = oracle_budget(20)

    def ask(
        measures: str = "",
        dimensions: str = "",
        condition: str = "",
        *,
        aql: str | None = None,
        dataset: str = "ecommerce_profit",
        error: str | None = None,
    ) -> dict[str, Any]:
        expires = time.monotonic() + 600
        while True:
            response = budget.query(
                {
                    "dataset": dataset,
                    "page_size": 1000,
                    "aql": aql
                    or (
                        f"explore {{ dimensions {{ {dimensions} }} "
                        f"measures {{ {measures} }} filters {{ "
                        "dim_ecommerce_high_level__dates.calendar_date "
                        "| month() == @2026-08-01 "
                        f"{', ' + condition if condition else ''} }} }}"
                    ),
                },
            )
            if error:
                status, code = error.split()
                assert response.status_code == int(status), response.text
                assert response.json()["error"] == code, response.text
                answer = response.json()
                assert isinstance(answer, dict)
                return answer
            assert response.status_code == 200, response.text
            answer = response.json()
            assert isinstance(answer, dict)
            if not any(w["code"] == "warnings_incomplete" for w in answer["warnings"]):
                assert answer["next_cursor"] is None and not answer["has_more"]
                return answer
            if time.monotonic() >= expires:
                pytest.fail("warnings stayed incomplete for the requested shape")
            time.sleep(1)

    # A two-field expression can filter through a shared key despite both null probes.
    for expression, total in [
        (
            f"case(when: {channel} == 'web' or {channel} == 'store', "
            f"then: {reason} == VALUE, else: false)",
            "9208.7460",
        ),
        (
            f"case(when: {channel} == 'web', then: {reason} == VALUE, else: false)",
            "6549.2300",
        ),
        (f"concat({channel}, {reason}) == 'webVALUE'", "6549.2300"),
        (
            f"({channel} == 'web' or {channel} == 'store') == ({reason} == VALUE)",
            "13810.7864",
        ),
        (
            f"({channel} == 'web' and {channel} != 'store') != ({reason} == VALUE)",
            "13810.7864",
        ),
        (
            f"concat(fct_orders_base__orders . sales_channel, {reason}) == 'webVALUE'",
            "6549.2300",
        ),
        (
            "case(when: fct_orders_base__orders . sales_channel == 'web', "
            f"then: {reason} == VALUE, else: false)",
            "6549.2300",
        ),
    ]:
        for value in ["no_such_reason", "size_too_small"]:
            condition = expression.replace(
                "VALUE", value if "concat" in expression else repr(value)
            )
            answer = ask(gross, condition=condition)
            assert close(
                answer["result"]["records"][0],
                [
                    (
                        "4602.0404"
                        if ") == (" in expression
                        else "6549.2300"
                        if ") != (" in expression
                        else "0"
                    )
                    if value == "no_such_reason"
                    else total
                ],
                Decimal("0.000001"),
            )
            assert [w["code"] for w in answer["warnings"]] == ["warnings_not_checked"]
    compared = ask(gross, condition=f"{reason} == {channel}")
    assert close(compared["result"]["records"][0], ["0"], Decimal("0.000001"))
    assert [w["code"] for w in compared["warnings"]] == ["warnings_not_checked"]

    for space in [" ", "\n", " // c\n"]:
        answer = ask(
            gross,
            condition=(
                f"fct_orders_base__returns{space}.return_reason == 'size_too_small'"
            ),
        )
        assert close(
            answer["result"]["records"][0], ["13810.7864"], Decimal("0.000001")
        )
        assert [w["code"] for w in answer["warnings"]] == ["warnings_not_checked"]

    for measures in [
        gross,
        "total_expected_contribution_before_marketing_excl_vat, "
        "total_expected_contribution_profit_excl_vat",
        f"{gross}, extra: count(fct_orders_base__orders.order_id)",
    ]:
        baseline = ask(measures, channel)
        split = ask(measures, f"{reason}, {channel}")
        for metric in [m for m in measures.split(", ") if ":" not in m]:
            before = baseline["result"]["fields"].index(metric)
            after = split["result"]["fields"].index(metric)
            totals = {row[0]: row[before] for row in baseline["result"]["records"]}
            assert all(
                close([totals[row[1]]], [row[after]], Decimal("0.000001"))
                for row in split["result"]["records"]
            )
        assert [w["code"] for w in split["warnings"]] == ["warnings_not_checked"]
        if measures == gross:
            row = next(
                row
                for row in split["result"]["records"]
                if row[:2] == ["size_too_small", "web"]
            )
            assert close([row[2]], ["6549.23"], Decimal("0.01"))

    for condition, code, expected in [
        (f"{reason} == 'size_too_small'", "filter_not_applied", "13810.7864"),
        (f"{reason} == 'no_such_reason'", "filter_not_applied", "13810.7864"),
        (f"{channel} == 'web'", None, "6549.2300"),
    ]:
        answer = ask(gross, condition=condition)
        assert close(answer["result"]["records"][0], [expected], Decimal("0.000001"))
        assert [w["code"] for w in answer["warnings"]] == (
            [] if code is None else [code]
        )

    for expression, absent, present in [
        (f"{channel} == 'web' and {reason} == VALUE", "0", "6549.2300"),
        (f"{channel} == 'web' or {reason} == VALUE", "6549.2300", "13810.7864"),
        (
            f"{reason} == VALUE or "
            "dim_ecommerce_high_level__dates.calendar_date == @2026-08-04",
            "663.9760",
            "5501.4888",
        ),
        (f"{channel} == 'web' and VALUE == {reason}", "0", "6549.2300"),
        (f"{channel} == 'web' and {reason} == VALUE == true", "0", "6549.2300"),
        (f"{channel} == 'web' and {reason} is VALUE", "0", "6549.2300"),
        (
            f"{channel} == 'web' and "
            "fct_orders_base__returns.returned_quantity > VALUE",
            "0",
            "6549.2300",
        ),
        (
            f"{channel} == 'web' and "
            "fct_orders_base__returns.return_requested_date >= VALUE",
            "0",
            "6549.2300",
        ),
    ]:
        values = ["'no_such_reason'", "'size_too_small'"]
        if " is VALUE" in expression:
            values = ["null", "not null"]
        elif "> VALUE" in expression:
            values = ["1000", "0"]
        elif ">= VALUE" in expression:
            values = ["@2099-01-01", "@2000-01-01"]
        for value, expected in zip(values, [absent, present], strict=True):
            answer = ask(gross, condition=expression.replace("VALUE", value))
            assert close(
                answer["result"]["records"][0], [expected], Decimal("0.000001")
            )
            assert [w["code"] for w in answer["warnings"]] == ["warnings_not_checked"]

    shapes = json.loads((CORE_ROOT / "stack/e2e/warning_shapes.json").read_text())
    assert len(shapes) == 54
    asked = [
        (shape, variant)
        for shape in shapes
        if stack.warehouse == "duckdb"
        for variant in sorted(
            {
                shape["aql"],
                shape["aql"].replace("size_too_small", "no_such_reason"),
                shape["aql"].replace("no_such_reason", "size_too_small"),
            }
        )
    ]
    with ThreadPoolExecutor(ORACLE_THREADS) as pool:
        answers = pool.map(
            lambda pair: ask(
                aql=pair[1], dataset=pair[0]["dataset"], error=pair[0]["error"]
            ),
            asked,
        )
        for (shape, variant), answer in zip(asked, answers, strict=True):
            aql = shape["aql"]
            if shape["error"]:
                continue
            if variant == aql:
                assert close(
                    answer["result"]["records"][0],
                    [shape["value"]],
                    Decimal("0.000001"),
                ), shape["name"]
            assert sorted(w["code"] for w in answer["warnings"]) == sorted(
                shape["codes"]
            ), (shape["name"], variant, answer["warnings"])

    answer = ask(f"x: {gross} * 1", condition=f"{reason} == 'size_too_small'")
    assert close(answer["result"]["records"][0], ["13810.7864"], Decimal("0.000001"))
    assert [w["code"] for w in answer["warnings"]] == ["warnings_not_checked"]
    before_marketing = ask(
        "total_expected_contribution_before_marketing_excl_vat",
        condition=f"{channel} == 'web'",
    )
    after_marketing = ask(
        "total_expected_contribution_profit_excl_vat", condition=f"{channel} == 'web'"
    )
    cm2 = before_marketing["result"]["records"][0][0]
    cm3 = after_marketing["result"]["records"][0][0]
    assert close([cm3], ["645.5449"], Decimal("0.000001"))
    assert close([Decimal(cm2) - Decimal(cm3)], ["4981.04"], Decimal("0.000001"))
    assert after_marketing["warnings"] == []


def test_fan_out_filter_names_the_relationship(
    stack: E2eStack, admin: httpx.Client
) -> None:
    dates = "dim_ecommerce_high_level__dates"
    cohorts = "fct_ecommerce_high_level__acquisition_cohorts"

    def ask(dataset: str, measure: str, condition: str) -> dict[str, Any]:
        expires = time.monotonic() + 600
        while True:
            response = admin.post(
                "/api/v1/query",
                json={
                    "dataset": dataset,
                    "aql": (
                        f"explore {{ measures {{ {measure} }} "
                        f"filters {{ {condition} }} }}"
                    ),
                },
            )
            assert response.status_code == 200, response.text
            answer = response.json()
            assert isinstance(answer, dict)
            if not any(w["code"] == "warnings_incomplete" for w in answer["warnings"]):
                return answer
            if time.monotonic() >= expires:
                pytest.fail("warnings stayed incomplete for the fan out filter")
            time.sleep(1)

    for condition in [
        f"{dates}.calendar_date == @2026-08-15",
        f"{dates}.calendar_date == @2026-08-20",
        f"{dates}.calendar_date | month() == @2026-08-01",
    ]:
        answer = ask("ecommerce_customers", "cohort_retention_rate", condition)
        assert close(
            answer["result"]["records"][0],
            ["0.61"],
            Decimal("0.000001"),
        )
        assert [
            (w["code"], w["field"], w["relationship"]) for w in answer["warnings"]
        ] == [
            (
                "filter_applied_through_relationship",
                f"{dates}.calendar_date",
                f"{dates}.calendar_month_start_date > "
                f"{cohorts}.cohort_month_start_date",
            )
        ]
    direct = ask(
        "ecommerce_profit",
        "total_gross_profit_excl_vat",
        f"{dates}.calendar_date == @2026-08-15",
    )
    assert direct["warnings"] == []
