"""An average or a sum of ratios, averages and medians is refused."""

from pathlib import Path

import pytest

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.output import codes
from metrics_book.semantic_rules import average_of_averages
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.average_of_averages import check_average_of_averages
from metrics_book.semantic_rules.rules import Problem

MODELS = """Model orders {
  dimension country_code { type: 'text' }
  dimension amount { type: 'number' }
  dimension units { type: 'number' }
  dimension vat_rate { type: 'number' }
  dimension unit_price {
    type: 'number'
    definition: @aql orders.amount / orders.units ;;
  }
  dimension allocated {
    type: 'number'
    definition: @aql orders.discount * orders.amount / orders.basket ;;
  }
  dimension sql_price {
    type: 'number'
    definition: @sql {{ #SOURCE.amount }} / {{ #SOURCE.units }};;
  }
  dimension sql_price_guarded {
    type: 'number'
    definition: @sql COALESCE(
      CAST({{ #SOURCE.amount }} AS decimal(18, 4)) / nullif(units, 0), 0
    );;
  }
  dimension sql_price_typed {
    type: 'number'
    definition: @sql {{ #SOURCE.amount }}::decimal(18, 4) / {{ #orders.units }};;
  }
  dimension sql_cents {
    type: 'number'
    definition: @sql {{ #SOURCE.amount }} / 100;;
  }
  dimension sql_converted {
    type: 'number'
    definition: @sql {{ #SOURCE.amount }} / {{ #SOURCE.exchange_rate }};;
  }
  dimension sql_longer {
    type: 'number'
    definition: @sql {{ #SOURCE.amount }} / {{ #SOURCE.units }} + 1;;
  }
  measure total { definition: @aql sum(orders.amount) ;; }
  measure typical { definition: @aql median(orders.amount) ;; }
  measure price { definition: @aql total / sum(orders.units) ;; }
}
Model exchange_rates {
  dimension rate { type: 'number' }
}
"""
TABLE = "orders | group(orders.country_code)"
TOTALS = "safe_divide(sum(orders.amount), sum(orders.units))"


def metric(name: str, definition: str, *, rollup: str = "sum") -> str:
    return (
        f"  @tag('rollup:{rollup}')\n"
        f"  metric {name} {{\n    definition: @aql {definition} ;;\n  }}\n"
    )


def findings(
    tmp_path: Path, *metrics: str, exceptions: Exceptions | None = None
) -> list[Problem]:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "models.aml").write_text(MODELS)
    (root / "sales.dataset.aml").write_text(
        "Dataset sales {\n  models: [orders]\n" + "".join(metrics) + "}\n"
    )
    return list(check_average_of_averages(root, read_repo(root), exceptions=exceptions))


@pytest.mark.parametrize(
    "definition",
    [
        "avg(orders.amount / orders.units)",
        "average(orders.amount / orders.units)",
        "sum(orders.amount / orders.units)",
        "sum(orders, orders.amount / orders.units)",
        "avg(safe_divide(orders.amount, orders.units))",
        "avg(orders.unit_price)",
        "avg(orders.price)",
        "sum(orders.typical)",
        "avg(round(orders.amount / orders.units, 2))",
        "avg(abs(orders.amount / orders.units))",
        "avg(coalesce(orders.amount / orders.units, 0))",
        "avg(nullif(orders.amount / orders.units, 0))",
        "avg(orders.amount / orders.units * 100)",
        "avg(100 * safe_divide(orders.amount, orders.units))",
        "avg(1 - orders.amount / orders.units)",
        "avg(case(when: orders.units > 0, then: orders.amount / orders.units))",
        "avg(case(when: orders.units > 0, then: 1, else: orders.unit_price))",
        f"{TABLE} | select(x: {TOTALS}) | avg(x)",
        f"{TABLE} | select(x: avg(orders.amount)) | avg(x)",
        f"{TABLE} | select(x: median(orders.amount)) | sum(x)",
        f"{TABLE} | select(x: orders.price) | avg(x)",
        f"{TABLE} | select(x: sum(orders.amount) / sum(orders.units)) | "
        "select(y: round(x)) | avg(y)",
        "avg(orders.unit_price) | where(orders.country_code == 'DK')",
        "avg(orders.unit_price) | relative_period(orders.day, interval(-1 year))",
        "coalesce(avg(orders.unit_price), 0) + 1",
        "avg(orders.unit_price) | where(orders.day < coalesce(orders.to, @9999-12-31))",
        # Without an argument, the last column of the select is the value.
        f"{TABLE} | select(r: orders.price) | avg()",
        f"{TABLE} | select(r: orders.amount / orders.units) | sum()",
        "unique(orders.country_code) | select(orders.price) | avg()",
        "unique(orders.country_code) | select(orders.country_code, r: orders.price)"
        " | avg()",
        f"{TABLE} | select(r: orders.price) | filter(r > 1) | avg()",
        f"{TABLE} | select(r: orders.price) | where(orders.units > 1) | avg()",
        f"{TABLE} | select(r: orders.price) | select(s: round(r)) | avg()",
        # A constant is no weight, and an average of shares weighs none of them.
        "sum(100 * orders.amount / orders.units)",
        "sum(cast(100, 'float') * orders.amount / orders.units)",
        "avg(100 * orders.amount / orders.units)",
        "avg(orders.discount * orders.amount / orders.basket)",
        "avg(orders.allocated)",
        "sum(orders.amount / (1 + orders.units))",
        "sum(orders.amount / (orders.basket - orders.vat_rate))",
        # A price per unit in another currency or with tax is still one.
        "sum(orders.amount * exchange_rates.rate / orders.units)",
        "sum(orders.amount * (1 + orders.vat_rate) / orders.units)",
        "sum(safe_divide(orders.amount * exchange_rates.rate, orders.units))",
        "sum(orders.amount / orders.conversion_rate)",
        # Over the rows of a window.
        "window_avg(orders.price, order: orders.day)",
        "window_sum(orders.price, ..0, order: orders.day | desc())",
        "orders.price | window_avg(-2..2, order: orders.day)",
        f"{TABLE} | select(x: window_avg(orders.total, order: orders.day)) | avg(x)",
        "avg(cast(orders.amount / orders.units, 'float'))",
        "avg(trunc(orders.amount / orders.units, 2))",
        "avg(div(orders.amount, orders.units))",
        # Dates, and what follows a pipe.
        "avg(orders.unit_price) | where(orders.day matches @(last 7 days))",
        "avg(orders.unit_price) | where(orders.day match @2026-08-01 - 2026-08-31)",
        "avg(orders.unit_price) | where(orders.day > @(yesterday))",
        "avg(orders.unit_price) | where(orders.day > @2026-09-01 10:00:00)",
        "avg(orders.unit_price) | where(orders.day | year() == 2023)",
        "avg(orders.unit_price) | where(2023 == orders.day | year() and orders.paid)",
        f"{TABLE} | select(r: orders.price) | avg(r) * 100",
        f"{TABLE} | select(r: orders.price) | avg(r) - orders.total / 2",
        # A dimension in SQL that is one division of two columns.
        "avg(orders.sql_price)",
        "avg(orders.sql_price_guarded)",
        "sum(orders.sql_price_typed)",
    ],
)
def test_refuses_an_average_or_a_sum_of_quotients(
    tmp_path: Path, definition: str
) -> None:
    [found] = findings(tmp_path, metric("checked", definition))
    assert found.code == codes.SEMANTIC_AVERAGE_OF_AVERAGES
    assert found.severity == "error"
    assert found.name == "sales.checked"
    assert "safe_divide(sum(<top>), sum(<bottom>))" in found.suggestion


@pytest.mark.parametrize(
    "definition",
    [
        TOTALS,
        "sum(orders.amount) / sum(orders.units)",
        "avg(orders.amount)",
        "sum(orders.total)",
        "avg(orders.amount / 100)",
        "sum(orders.amount / (60 * 60))",
        "avg(safe_divide(orders.amount, 100))",
        "sum(orders.amount * orders.units)",
        "sum(orders.amount / exchange_rates.rate)",
        f"{TABLE} | select(x: orders.total) | avg(x)",
        f"{TABLE} | select(x: sum(orders.amount)) | sum(x)",
        "sum(case(when: orders.amount / orders.units > 0.5, then: 1))",
        "count_if(orders.unit_price > 10)",
        "max(orders.unit_price)",
        "min(orders.price)",
        "median(orders.amount / orders.units)",
        f"{TABLE} | select(x: {TOTALS}) | max(x)",
        f"{TABLE} | select(x: {TOTALS}) | percentile_cont(x, 0.9)",
        f"{TABLE} | select(t: orders.total) | avg()",
        f"{TABLE} | select(r: orders.price, t: orders.total) | avg()",
        f"{TABLE} | select(r: orders.price) | max()",
        # Money shared out per row adds up again.
        "sum(orders.discount * orders.amount / orders.basket)",
        "sum(orders.discount / orders.basket * orders.amount)",
        "sum(safe_divide(orders.discount * orders.amount, orders.basket))",
        "sum(orders.allocated)",
        # A rate one row is valued at: VAT, tax or a currency's.
        "sum(orders.amount / (1 + orders.vat_rate))",
        "sum(orders.amount / (1 + coalesce(orders.vat_rate, 0) / 100))",
        "sum(orders.amount / (1 + 0.01 * orders.vat_rate))",
        "sum(orders.amount / nullif(1 - orders.tax_rate, 0))",
        "sum(orders.amount * orders.vat_rate / (100 + orders.vat_rate))",
        "avg(orders.amount / (1 + orders.vat_rate))",
        "sum(orders.amount / nullif(exchange_rates.rate, 0))",
        "sum(orders.amount / round(coalesce(exchange_rates.rate, 1), 4))",
        "sum(safe_divide(orders.amount, orders.currency_conversion_rate))",
        "window_avg(orders.total, -6..0, order: orders.day)",
        "window_sum(orders.total, order: orders.price)",
        "running_total(orders.price, orders.day)",
        "avg(div(orders.amount, 60))",
        "avg(orders.amount / cast(100, 'float'))",
        "orders.total | where(orders.day | year() == 2023) - avg(orders.amount)",
        "avg(orders.sql_cents)",
        "avg(orders.sql_converted)",
        "avg(orders.sql_longer)",
        # Forms the reader cannot read say nothing.
        "avg(orders.amount::float / orders.units)",
        "avg({{ #orders.amount }} / orders.units)",
        "sum(unknown_name)",
    ],
)
def test_lets_the_right_forms_through(tmp_path: Path, definition: str) -> None:
    assert findings(tmp_path, metric("checked", definition)) == []


@pytest.mark.parametrize("rollup", ["ratio", "average", "median"])
def test_follows_a_metric_by_its_rollup_tag(tmp_path: Path, rollup: str) -> None:
    [found] = findings(
        tmp_path,
        metric("stored", "sum(orders.amount)", rollup=rollup),
        metric("checked", f"{TABLE} | select(x: stored) | avg(x)"),
    )
    assert found.name == "sales.checked"
    assert f"rollup:{rollup}" in found.what


def test_follows_a_measure_in_another_file_through_a_metric(tmp_path: Path) -> None:
    [found] = findings(
        tmp_path,
        metric("price_now", "round(orders.price, 2)"),
        metric("checked", f"{TABLE} | select(x: price_now) | avg(x)"),
    )
    assert found.name == "sales.checked"
    assert found.what == (
        "metric checked: avg() over metric price_now, which is measure price, "
        "which is a division"
    )


def test_a_name_that_reads_itself_ends(tmp_path: Path) -> None:
    assert (
        findings(
            tmp_path,
            metric("first", "sum(second)"),
            metric("second", "sum(first)"),
            metric("itself", "sum(itself)"),
        )
        == []
    )


def test_a_definition_too_deep_to_walk_says_nothing(tmp_path: Path) -> None:
    long = " + ".join(["orders.unit_price"] * 3000)
    [found] = findings(
        tmp_path,
        metric("long", long),
        metric("through_it", "avg(long)"),
        metric("checked", "avg(orders.unit_price)"),
    )
    assert found.name == "sales.checked"


def test_each_definition_is_read_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    read: list[str] = []

    def counted(definition: str) -> average_of_averages.Node | None:
        read.append(definition)
        return parse(definition)

    parse = average_of_averages.parse
    monkeypatch.setattr(average_of_averages, "parse", counted)
    nested = [
        metric(f"m{level}", f"coalesce(m{level - 1}, m{level - 1}, {level})")
        for level in range(1, 12)
    ]
    assert (
        findings(
            tmp_path,
            metric("m0", "sum(orders.units)"),
            *nested,
            metric("total", "sum(m11)"),
            metric("typical", "avg(m11)"),
        )
        == []
    )
    assert len(read) == len(set(read))


def test_a_named_exception_waives_one_metric(tmp_path: Path) -> None:
    allowed = Exceptions(
        (
            ExceptionRecord(
                "semantic.average_of_averages", "Weighed alike", name="sales.meant"
            ),
        )
    )
    [found] = findings(
        tmp_path,
        metric("meant", "avg(orders.unit_price)"),
        metric("checked", "avg(orders.unit_price)"),
        exceptions=allowed,
    )
    assert found.name == "sales.checked"


def test_mb_check_runs_the_rule(tmp_path: Path) -> None:
    findings(tmp_path, metric("checked", "avg(orders.unit_price)"))
    assert codes.SEMANTIC_AVERAGE_OF_AVERAGES in {
        found.code for found in run_rules(tmp_path / "semantic")
    }
