import subprocess
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from types import ModuleType

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.anfra_check.container import AnfraCheckError
from metrics_book.checks.metric_values import Finding, check_root
from metrics_book.checks.registry import checks_for
from metrics_book.cli import app
from metrics_book.project.metric_values import resolve


@pytest.fixture
def semantic(tmp_path: Path, repo_root: Path) -> Path:
    root = tmp_path / "semantic"
    (root / "models").mkdir(parents=True)
    (root / "datasets").mkdir()
    (tmp_path / "stack.yml").write_text("format: 5\n")
    (tmp_path / "compose.yml").write_bytes(
        (repo_root / "stack/compose.yml").read_bytes()
    )
    (root / "models/orders.model.aml").write_text("""
Model orders {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'orders'
  dimension day { label: 'Day' type: 'date' definition: @sql {{ #SOURCE.day }} ;; }
  dimension channel {
    label: 'Channel' type: 'text' definition: @sql {{ #SOURCE.channel }} ;;
  }
  measure count {
    label: 'Count' type: 'number' definition: @aql count(orders.channel) ;;
  }
}
Model channels {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'channels'
  dimension name { label: 'Name' type: 'text' definition: @sql {{ #SOURCE.name }} ;; }
  measure count {
    label: 'Count' type: 'number' definition: @aql count(channels.name) ;;
  }
}
""")
    (root / "datasets/sales.dataset.aml").write_text("""
Dataset sales {
  data_source_name: 'serve'
  models: [orders, channels]
  relationships: []
  metric number_of_orders {
    label: 'Number of orders' type: 'number' definition: @aql orders.count ;;
  }
  metric number_of_returns {
    label: 'Number of returns' type: 'number' definition: @aql orders.count ;;
  }
  metric number_of_visits {
    label: 'Number of visits' type: 'number' definition: @aql orders.count ;;
  }
}
""")
    return root


@pytest.mark.parametrize(
    ("bounds", "field"),
    [
        ({"min": "3.30000000000000000001", "max": "3.3"}, "expected"),
        ({"min": "0", "max": "NaN"}, "expected.max"),
        ({"min": 0.1, "max": "3"}, "expected.min"),
    ],
)
def test_refuses_invalid_expected_ranges(
    semantic: Path, bounds: dict[str, object], field: str
) -> None:
    key = "sales.number_of_orders"
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump({"metrics": {key: {"expected": bounds}}})
    )
    [finding] = check_root(semantic)
    assert finding.code == "metric_values.schema"
    assert finding.field == f"metrics.{key}.{field}"


def test_accepts_exact_expected_range_without_a_query(semantic: Path) -> None:
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump(
            {
                "metrics": {
                    "sales.number_of_orders": {
                        "expected": {"min": "3.3", "max": "3.30000000000000000001"}
                    }
                }
            }
        )
    )
    assert check_root(semantic) == []


@pytest.mark.parametrize(
    ("fragment", "code", "field", "value"),
    [
        (
            {"datasets": {"salse": {}}},
            "unknown_dataset",
            "datasets.salse",
            "salse",
        ),
        (
            {"metrics": {"sales.missing": {}}},
            "unknown_metric",
            "metrics.sales.missing",
            "sales.missing",
        ),
        (
            {"metrics": {"sales.number_of_orders": {"breakdowns": ["country"]}}},
            "unknown_breakdown",
            "metrics.sales.number_of_orders.breakdowns",
            "country",
        ),
        (
            {"value_order": {"orders.chanel": ["web"]}},
            "unknown_breakdown",
            "value_order.orders.chanel",
            "orders.chanel",
        ),
        (
            {"value_tones": {"orders.chanel": {"web": "bad"}}},
            "unknown_field",
            "value_tones.orders.chanel",
            "orders.chanel",
        ),
        # Keep real: NO_SLICE replies do not exercise valid:false errors.
        (
            {"datasets": {"sales": {"date": "orders.missing"}}},
            "unreachable_field",
            "datasets.sales.date",
            "orders.missing",
        ),
        (
            {"datasets": {"sales": {"breakdowns": {"channel": "orders.missing"}}}},
            "unreachable_field",
            "datasets.sales.breakdowns.channel",
            "orders.missing",
        ),
        (
            {"datasets": {"sales": {"breakdowns": {"channel": "channels.name"}}}},
            "unreachable_field",
            "datasets.sales.breakdowns.channel",
            "channels.name",
        ),
        (
            {"defaults": {"period": "7d"}},
            "default_not_offered",
            "defaults.period",
            "7d",
        ),
        (
            {"metrics": {"sales.number_of_orders": {"breakdown": "country"}}},
            "default_not_offered",
            "metrics.sales.number_of_orders.breakdown",
            "country",
        ),
    ],
)
def test_metric_values_refusals(
    check_root: Callable[[Path], list[Finding]],
    semantic: Path,
    fragment: dict,
    code: str,
    field: str,
    value: str,
) -> None:
    document = {
        "defaults": {"periods": ["90d"], "period": "90d"},
        "datasets": {
            "sales": {"date": "orders.day", "breakdowns": {"channel": "orders.channel"}}
        },
    }
    for section, entries in fragment.items():
        for key, entry in entries.items():
            if isinstance(entry, dict):
                document.setdefault(section, {}).setdefault(key, {}).update(entry)
            else:
                document.setdefault(section, {})[key] = entry
    (semantic / "metric_values.yml").write_text(yaml.safe_dump(document))
    findings = check_root(semantic)
    assert [(f.code, f.field, f.value) for f in findings] == [
        (f"metric_values.{code}", field, value)
    ]
    assert len(findings) == 1
    assert findings[0].rule and findings[0].suggestion
    if code == "unknown_dataset":
        assert findings[0].suggestion == "sales"
    if code == "unknown_breakdown":
        assert "channel" in findings[0].suggestion


def test_metric_values_inherit_each_key_and_allow_date_only(semantic: Path) -> None:
    (semantic / "metric_values.yml").write_text("""
defaults: {periods: [7d, 90d], period: 28d, compare: last_year, grain: auto}
datasets:
  sales:
    date: orders.day
    period: 90d
    breakdowns: {channel: channels.name}
    breakdown: channel
metrics:
  sales.number_of_orders: {breakdowns: [], breakdown: none}
  sales.number_of_returns: {breakdowns: [], breakdown: none}
  sales.number_of_visits: {breakdowns: [], breakdown: none}
""")
    assert check_root(semantic) == []
    (semantic / "metric_values.yml").unlink()
    assert check_root(semantic) == []


@pytest.mark.parametrize(
    ("document", "periods", "period"),
    [
        ("datasets: {sales: {periods: [7d, 28d]}}", ["7d", "28d"], "7d"),
        ("defaults: {periods: [12m]}", ["12m"], "12m"),
    ],
)
def test_metric_values_implicit_period_is_offered(
    check_root: Callable[[Path], list[Finding]],
    semantic: Path,
    document: str,
    periods: list[str],
    period: str,
) -> None:
    (semantic / "metric_values.yml").write_text(document)
    assert check_root(semantic) == []
    resolved = resolve(yaml.safe_load(document), "sales", "sales.number_of_orders")
    assert resolved.values["periods"] == periods
    assert resolved.values["period"] == period
    assert resolved.findings == ()


@pytest.mark.parametrize(
    "text",
    [
        "defaults: {compare: invalid}",
        "defaults: {grain: year}",
        "defaults: {periods: []}",
        "datasets: {sales: {breakdowns: [channel]}}",
        "datasets: {BadName: {}}",
        "metrics: {sales.number_of_orders: {breakdowns: {channel: orders.channel}}}",
        "defaults: {date: 'orders.day } measures { missing'}",
    ],
)
def test_metric_values_schema_refuses_bad_shapes(semantic: Path, text: str) -> None:
    (semantic / "metric_values.yml").write_text(text)
    findings = check_root(semantic)
    assert findings and all(f.code == "metric_values.schema" for f in findings)


def test_metric_values_is_registered(repo_root: Path) -> None:
    root = repo_root / "templates/ecommerce/semantic"
    for path in (
        root / "metric_values.yml",
        root / "datasets/ecommerce_sales.dataset.aml",
    ):
        assert "metric_values" in {c.name for c in checks_for([path], all=False)}


def test_metric_values_install_then_check(tmp_path: Path) -> None:
    project = tmp_path / "project"
    runner = CliRunner()
    testkit.project(project, "sample", code_owner="@your-github-handle")
    installed = runner.invoke(
        app, ["templates", "install", "ecommerce", "--project", str(project), "--json"]
    )
    assert installed.exit_code == 0, installed.output
    assert (
        "template: ecommerce@1" in (project / "semantic/metric_values.yml").read_text()
    )
    assert check_root(project / "semantic") == []


@pytest.mark.parametrize(
    ("section", "key", "suggestion"),
    [
        ("metrics", "sales.number_of_order", "sales.number_of_orders"),
        ("metrics", "zzzz", "run `mb catalog metrics`"),
        ("datasets", "sale", "sales"),
        ("datasets", "zzzz", "run `mb catalog datasets`"),
    ],
)
def test_metric_values_unknown_keys_suggest_close_matches(
    check_root: Callable[[Path], list[Finding]],
    semantic: Path,
    section: str,
    key: str,
    suggestion: str,
) -> None:
    (semantic / "metric_values.yml").write_text(yaml.safe_dump({section: {key: {}}}))
    [finding] = check_root(semantic)
    assert suggestion in finding.suggestion.split(", ")
    assert len(finding.suggestion.split(", ")) <= 3


@pytest.mark.parametrize("partial", [False, True])
def test_metric_values_unreachable_suggests_compiled_breakdowns(
    check_root: Callable[[Path], list[Finding]], semantic: Path, partial: bool
) -> None:
    document = {
        "datasets": {
            "sales": {
                "breakdowns": {"country": "channels.name", "channel": "orders.channel"}
            }
        },
        "metrics": {},
    }
    if partial:
        dataset = semantic / "datasets/sales.dataset.aml"
        dataset.write_text(
            dataset.read_text().replace(
                "definition: @aql orders.count", "definition: @aql channels.count", 1
            )
        )
        document["metrics"] = {
            "sales.number_of_orders": {"breakdowns": ["country"]},
            "sales.number_of_returns": {"breakdowns": ["country"]},
        }
    path = semantic / "metric_values.yml"
    path.write_text(yaml.safe_dump(document))
    [finding] = check_root(semantic)
    assert finding.field == "datasets.sales.breakdowns.country"
    if partial:
        edits = yaml.safe_load(finding.suggestion)
        assert edits == {
            "metrics.sales.number_of_returns.breakdowns": [],
            "metrics.sales.number_of_visits.breakdowns": ["channel"],
        }
        for field, offered in edits.items():
            metric = field.removeprefix("metrics.").removesuffix(".breakdowns")
            document["metrics"].setdefault(metric, {})["breakdowns"] = offered
    else:
        assert finding.suggestion == "Remove datasets.sales.breakdowns.country"
        _, dataset_name, _, name = finding.suggestion.removeprefix("Remove ").split(".")
        del document["datasets"][dataset_name]["breakdowns"][name]
    path.write_text(yaml.safe_dump(document))
    assert check_root(semantic) == []


@pytest.mark.parametrize("days", [-1, 731])
def test_metric_values_schema_refuses_maturity_outside_bounds(
    semantic: Path, days: int
) -> None:
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump(
            {"metrics": {"sales.number_of_orders": {"matures_after_days": days}}}
        )
    )
    findings = check_root(semantic)
    assert len(findings) == 1
    assert findings[0].code == "metric_values.schema"
    assert "matures_after_days" in findings[0].field


def test_metric_values_resolves_metric_maturity_and_defaults() -> None:
    document = {"metrics": {"sales.number_of_orders": {"matures_after_days": 14}}}
    assert (
        resolve(document, "sales", "sales.number_of_orders").values[
            "matures_after_days"
        ]
        == 14
    )
    assert (
        resolve(document, "sales", "sales.number_of_returns").values[
            "matures_after_days"
        ]
        == 0
    )


@pytest.mark.parametrize("days", [0, 14, 730])
def test_metric_values_schema_accepts_metric_maturity(
    check_root: Callable[[Path], list[Finding]], semantic: Path, days: int
) -> None:
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump(
            {"metrics": {"sales.number_of_orders": {"matures_after_days": days}}}
        )
    )
    assert check_root(semantic) == []


def test_metric_values_reports_anfra_failing_as_anfra_not_the_field(
    subprocess: ModuleType, semantic: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump(
            {"datasets": {"sales": {"breakdowns": {"channel": "orders.channel"}}}}
        )
    )
    failed = subprocess.CompletedProcess(
        [], 1, "", "Error: rpc aql.compile_to_sql: connection refused"
    )
    monkeypatch.setattr(
        "metrics_book.checks.metric_values.run_anfra", lambda *_: failed
    )
    with pytest.raises(AnfraCheckError, match="connection refused"):
        check_root(semantic)


def test_metric_values_runs_from_a_read_only_project(
    semantic: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The eval grader runs file checks on a read-only bind of the project.
    (semantic / "metric_values.yml").write_text(
        yaml.safe_dump(
            {"datasets": {"sales": {"breakdowns": {"channel": "orders.channel"}}}}
        )
    )
    compiled = subprocess.CompletedProcess([], 0, "", "")

    @contextmanager
    def local_binary(_image: str, repo: Path) -> Iterator[str]:
        yield str(repo)

    monkeypatch.setattr(
        "metrics_book.checks.metric_values.require_image", lambda _image: None
    )
    monkeypatch.setattr("metrics_book.checks.metric_values.serving", local_binary)
    monkeypatch.setattr(
        "metrics_book.checks.metric_values.run_anfra", lambda *_: compiled
    )
    monkeypatch.chdir(semantic.parent)
    semantic.parent.chmod(0o555)
    try:
        assert check_root(semantic) == []
    finally:
        semantic.parent.chmod(0o755)


@pytest.mark.parametrize(
    "metric",
    [
        "repeat_purchase_rate_within_365_days",
        "average_365_day_net_sales_per_new_customer_excl_vat",
    ],
)
def test_template_365_day_values_allow_customers_to_mature(
    repo_root: Path, metric: str
) -> None:
    document = yaml.safe_load(
        (repo_root / "templates/ecommerce/semantic/metric_values.yml").read_text()
    )
    assert (
        resolve(
            document, "ecommerce_customers", f"ecommerce_customers.{metric}"
        ).values["matures_after_days"]
        == 365
    )


def test_freshness_date_is_optional_and_inherits_separately_from_buckets() -> None:
    legacy = resolve(
        {"datasets": {"sales": {"date": "dates.day"}}}, "sales", "sales.net"
    )
    assert "freshness_date" not in legacy.values
    current = resolve(
        {
            "datasets": {
                "sales": {
                    "date": "dates.day",
                    "freshness_date": "orders.day",
                }
            }
        },
        "sales",
        "sales.net",
    )
    assert current.values["date"] == "dates.day"
    assert current.values["freshness_date"] == "orders.day"
    assert current.freshness_field == ("datasets.sales.freshness_date", "orders.day")
    assert all(value != "orders.day" for _, value, _ in current.fields)


def test_freshness_refuses_a_non_date_field(semantic: Path) -> None:
    (semantic / "metric_values.yml").write_text(
        "datasets: {sales: {freshness_date: orders.channel}}\n"
    )
    findings = check_root(semantic)
    assert {finding.code for finding in findings} == {
        "metric_values.freshness_not_date"
    }
    assert all(finding.value == "orders.channel" for finding in findings)


@pytest.mark.parametrize("metadata_refused", [False, True])
def test_freshness_compiles_metadata_separately_from_metric_slices(
    semantic: Path, monkeypatch: pytest.MonkeyPatch, metadata_refused: bool
) -> None:
    from metrics_book.checks import metric_values as checker

    (semantic / "metric_values.yml").write_text(
        "datasets: {sales: {freshness_date: orders.day, "
        "breakdowns: {channel: channels.name}}}\n"
    )
    queries: list[str] = []

    @contextmanager
    def serving(*_args: object) -> Iterator[str]:
        yield "query-construction-only"

    def compile_query(_container: str, *words: str) -> subprocess.CompletedProcess[str]:
        aql = words[-1]
        queries.append(aql)
        refused = metadata_refused and "through: max(" in aql
        return subprocess.CompletedProcess(
            words, int(refused), "", "valid: false" if refused else ""
        )

    monkeypatch.setattr(checker, "anfra_image", lambda _root: "construction-only")
    monkeypatch.setattr(checker, "require_image", lambda _image: None)
    monkeypatch.setattr(checker, "stage", lambda *_args: None)
    monkeypatch.setattr(checker, "serving", serving)
    monkeypatch.setattr(checker, "run_anfra", compile_query)
    findings = checker.check_root(semantic)
    assert queries[:2] == [
        "explore { measures { through: max(orders.day), since: min(orders.day) } }",
        "explore { dimensions { channels.name } measures { "
        "through: max(orders.day), since: min(orders.day) } }",
    ]
    assert all("orders.day" not in query for query in queries[2:])
    if metadata_refused:
        assert [(finding.code, finding.field) for finding in findings] == [
            ("metric_values.unreachable_freshness", "datasets.sales.freshness_date")
        ]
    else:
        assert findings == []
