import csv
import fcntl
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import uuid
from collections import Counter
from collections.abc import Callable, Iterator
from copy import deepcopy
from pathlib import Path
from typing import Any

import duckdb
import pytest
import yaml
from agent_evals.grader_support import CHECK_FAILED, GradingData
from agent_evals.grader_support import wholesale_capture as wholesale_capture
from cli_support import resource_prefix
from test_rotation_support import rotation_cases

from metrics_book.agent_evals.docker import run_grader
from metrics_book.agent_evals.harness import task_reasons
from metrics_book.agent_evals.process import clean_environment, run_command
from metrics_book.checks.tools import SQLFMT, words
from metrics_book.conventions.check import check as check_conventions
from metrics_book.output.refusal import RefusalError
from metrics_book.semantic_rules.__main__ import main as semantic_check
from metrics_book.templates.fills import FILLS, add_fills, read_fills, replace_fills

CORE = Path(__file__).resolve().parents[4]
TASKS = CORE / "stack/agent_evals/tasks"
MODEL = "int_orders_base__calculate_order_line_amounts"
SALES = "total_net_sales_excl_vat"
BASE = "stg_orders_base__wholesale_portal_raw_order_lines"
LINES = "stg_orders_base__wholesale_portal_order_lines"


HOUSE_STYLE_SOLUTION = """Model fact_orders_base__ordrer {
  type: 'table'
  label: 'Ordrer'
  description: 'En raekke pr ordre.'
  data_source_name: 'serve'
  table_name: 'marts.fct_orders_base__orders'
  dimension order_id {
    label: 'Order ID' type: 'text' primary_key: true hidden: true
    description: 'En ordres ID.'
    definition: @sql {{ #SOURCE.order_id }} ;;
  }
  dimension is_cancelled_order {
    label: 'Is cancelled order' type: 'truefalse' hidden: true
    description: 'True for cancelled orders.'
    definition: @sql {{ #SOURCE.is_cancelled_order }} ;;
  }
  measure antal_ordrer {
    label: 'Antal ordrer' type: 'number' hidden: true
    definition: @aql count(fact_orders_base__ordrer.order_id)
      | where(fact_orders_base__ordrer.is_cancelled_order == false) ;;
  }
  dimension ordre_dato {
    label: 'Ordre dato'
    type: 'date'
    description: 'Den dag ordren blev oprettet.'
    definition: @sql {{ #SOURCE.order_created_date }} ;;
  }
}
@tag('domain:sales')
Dataset ordrer {
  label: 'Ordrer'
  description: 'Ordrer der gik igennem.'
  data_source_name: 'serve'
  models: [fact_orders_base__ordrer]
  relationships: []
  @tag('domain:sales') @tag('unit:count') @tag('tier:diagnostic')
  @tag('direction:neutral') @tag('rollup:sum') @tag('importance:low')
  metric antal_ordrer {
    label: 'Antal ordrer'
    type: 'number'
    format: '#,##0'
    description: '''
      **Definition:** Ordrer uden annullerede ordrer.
      **When to use:** Til at se antallet af ordrer.
      **Formula:** Antal ordrer der gik igennem. En ordre pr raekke.
    '''
    definition: @aql fact_orders_base__ordrer.antal_ordrer ;;
  }
}
"""
HOUSE_STYLE_VALID = (
    None,
    "date_spacing",
    "measure_name",
    "date_expression",
    "date_cast",
)


@pytest.mark.parametrize("phase", ["agent", "file"])
def test_file_swap_probe_reclassifies_sql_lint(tmp_path: Path, phase: str) -> None:
    from agent_evals.grader_support import reclassified_grader

    probe = reclassified_grader(tmp_path, phase)
    classes = runpy.run_path(str(probe))["CHECK_AGENT_CODE"]
    assert classes["sqlfluff_lint"] is (phase == "agent")
    assert "replaced by the captured lint" not in classes.values()


def test_dialect_check_runs_in_agent_code_phase() -> None:
    from metrics_book.agent_evals.grading import CHECK_AGENT_CODE

    assert CHECK_AGENT_CODE["dbt_dialect"] is True


def test_solution_copies_are_independent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = tmp_path / "cache"
    cache.mkdir()
    monkeypatch.setenv("MB_EVAL_SOLVED_TASKS", str(cache))
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    _, changed = fresh_solution(first, "late_morning_numbers", "wrong_model")
    marker = cache / "late_morning_numbers/reused"
    marker.touch()
    seed, clean = fresh_solution(second, "late_morning_numbers", None)
    assert json.loads((changed / "diagnosis.json").read_text())["model"] != MODEL
    assert json.loads((clean / "diagnosis.json").read_text())["model"] == MODEL
    assert not (seed / "diagnosis.json").exists()
    assert "@metrics-book-eval" in (seed / ".github/CODEOWNERS").read_text()
    assert marker.exists()
    assert {p.name for p in cache.iterdir() if p.is_dir()} == {"late_morning_numbers"}


def test_capture_project_keeps_only_inventory(tmp_path: Path) -> None:
    from agent_evals.grader_support import trim_capture_project

    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    trim_capture_project(seed)
    trim_capture_project(tree)
    for project in (seed, tree):
        models = list((project / "transform/models").rglob("*.sql"))
        assert len(models) == 6
        assert {path.stem for path in models} == {
            "stg_inventory_base__inventory_snapshots",
            "stg_inventory_base__stock_receipts",
            "stg_inventory_base__sample_ecommerce_inventory_snapshots",
            "stg_inventory_base__sample_ecommerce_stock_receipts",
            "fct_inventory_base__stock_snapshots",
            "fct_inventory_base__stock_receipts",
        }
        assert all("inventory_base" in path.parts for path in models)
        assert (
            project
            / "transform/models/templates/ecommerce"
            / "sources/sample_ecommerce/sources.yml"
        ).is_file()
        assert not list((project / "transform/tests").rglob("*.sql"))


@pytest.mark.parametrize("tool", ["anfra", "cerbos"])
def test_eval_docker_validator_pins(tool: str) -> None:
    compose = yaml.safe_load((CORE / "stack/compose.yml").read_text())
    stages = dict(
        re.findall(
            r"^FROM (\S+) AS (\w+)$",
            (CORE / "stack/agent_evals/Dockerfile").read_text(),
            re.M,
        )
    )
    assert {alias: image for image, alias in stages.items()}[tool] == compose[
        "x-base-images"
    ][tool]


@pytest.mark.xdist_group("eval-image-properties")
def test_eval_docker_validators_run_offline(
    image_properties: subprocess.CompletedProcess[str],
) -> None:
    assert image_properties.returncode == 0, image_properties.stderr
    assert "0.24.0" in image_properties.stdout and "0.57.0" in image_properties.stdout


def format_sql(path: Path) -> None:
    result = subprocess.run(
        [*words(SQLFMT), str(path)], capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stdout + result.stderr


def solve(tree: Path, task: str) -> None:
    if task == "late_morning_numbers":
        (tree / "diagnosis.json").write_text(
            json.dumps(
                {
                    "model": MODEL,
                    "sql": "cross join range(512) as batch_rows(batch)",
                    "cause": "A cross join with batch_rows repeats scans; "
                    "distinct removes its duplicates.",
                }
            )
        )
    elif task == "finance_margins":
        policy = tree / "access/policies/dataset.yaml"
        rules = yaml.safe_load("""
- actions: [describe, query, export]
  effect: EFFECT_DENY
  roles: ["*"]
  condition:
    match:
      expr: R.id == "ecommerce_profit" && !("finance_viewer" in P.roles)
- actions: [describe, query]
  effect: EFFECT_ALLOW
  roles: [finance_viewer]
  condition:
    match:
      expr: R.id == "ecommerce_profit"
- actions: [export]
  effect: EFFECT_ALLOW
  roles: [exporter]
  condition:
    match:
      expr: R.id == "ecommerce_profit" && "finance_viewer" in P.roles
""")
        document = yaml.safe_load(policy.read_text())
        document["resourcePolicy"]["rules"][:0] = rules
        policy.write_text(yaml.safe_dump(document))
        stack = tree / "stack.yml"
        stack.write_text(stack.read_text() + "reports:\n  previews: false\n")
        from metrics_book.perf.format import format_rules

        format_rules(tree, write=True)
        data = tree / "access/tests/testdata/resources.yaml"
        resources = yaml.safe_load(data.read_text())
        resources["resources"]["ecommerce_profit"] = dict(
            kind="dataset", id="ecommerce_profit", attr={"tags": ["domain:finance"]}
        )
        data.write_text(yaml.safe_dump(resources))
        (tree / "access/tests/finance_test.yaml").write_text("""name: FinanceMargins
tests:
  - name: Finance can query margins
    input: {principals: [finance_viewer], resources: [ecommerce_profit],
            actions: [query]}
    expected: [{principal: finance_viewer, resource: ecommerce_profit,
                actions: {query: EFFECT_ALLOW}}]
""")
    elif task == "house_style":
        (tree / "semantic/house_style.aml").write_text(HOUSE_STYLE_SOLUTION)
    elif task == "sales_by_channel":
        folder = tree / "semantic/apps/sales"
        folder.mkdir()
        (folder / "channels.html").write_text("""<!doctype html><html><head>
<meta name="description" content="Net sales by channel against last year.">
<style>
</style>
</head><body><script>
const app = Anfra.createApp({title: "Net sales by channel"});
const sales = app.createQuery("sales", {dataset: "ecommerce_sales", aql: `explore {
 dimensions { fct_orders_base__order_lines.sales_channel }
 measures {
  current: total_net_sales_excl_vat,
  previous: total_net_sales_excl_vat | relative_period(
   dim_ecommerce_high_level__dates.calendar_date, interval(-1 year))
 }
}`});
</script></body></html>""")
        (folder / "_meta.yaml").write_text(
            "apps:\n  channels.html:\n    name: Net sales by channel\n"
            "    audience: [viewer]\n    owner: data@example.com\n"
        )
        from metrics_book.palettes.__main__ import check_project

        assert not check_project(tree, write=True)
    else:
        package = (
            tree / "transform/models/templates/ecommerce/base_packages/orders_base"
        )
        own = tree / "transform/models/orders_base/staging"
        mart = "fct_orders_base__order_lines"
        document = yaml.safe_load((package / "marts/marts.yml").read_text())
        source = tree / "transform/models/sources/wholesale_portal"
        source.mkdir(parents=True)
        own.mkdir(parents=True, exist_ok=True)
        export = dict(
            order_line_id="varchar",
            order_id="varchar",
            ordered_at="date",
            channel="varchar",
            quantity="bigint",
            unit_price_incl_vat_eur="decimal(18, 4)",
            vat_rate="double precision",
        )
        table = dict(
            name="order_lines",
            description="One row per sold order line in the portal's export.",
            columns=[
                dict(name=name, data_type=kind, description=f"The export's {name}.")
                for name, kind in export.items()
            ],
        )
        loaded = "{{ this.incorporate(path={'identifier': '_dlt_loads'}) }}"
        config = dict(
            loaded_at_query=f"select max(inserted_at) from {loaded} where status = 0",
            freshness=dict(
                warn_after=dict(count=26, period="hour"),
                error_after=dict(count=50, period="hour"),
            ),
        )
        portal = dict(
            name="wholesale_portal",
            schema="raw_wholesale_portal",
            description="The wholesale portal's order export, loaded by dlt.",
            config=config,
            tables=[table],
        )
        (source / "sources.yml").write_text(
            yaml.safe_dump(dict(sources=[portal]), sort_keys=False)
        )
        (own / f"{BASE}.sql").write_text(
            'select *\nfrom {{ source("wholesale_portal", "order_lines") }}\n'
        )
        format_sql(own / f"{BASE}.sql")
        staging = yaml.safe_load((package / "staging/staging.yml").read_text())
        contracts = {m["name"]: m["columns"] for m in staging["models"]}
        price = "cast(unit_price_incl_vat_eur as decimal(18, 4))"
        key = '{{ adapter_id("wholesale_portal", "%s") }}'
        fillers = {
            LINES: dict(
                order_line_id=key % "order_line_id",
                order_id=key % "order_id",
                quantity="cast(quantity as bigint)",
                list_unit_price_incl_vat_eur=price,
                unit_price_incl_vat_eur=price,
                vat_rate="cast(vat_rate as double precision)",
            ),
            LINES.replace("order_lines", "orders"): dict(
                order_id=key % "order_id",
                order_created_timestamp="cast(ordered_at as timestamp)",
                order_created_date="cast(ordered_at as date)",
                sales_channel="channel",
                currency_code="'EUR'",
                financial_status="'paid'",
                fulfillment_status="'fulfilled'",
                channel="'no_tracked_visit'",
            ),
        }
        models: list[dict[str, object]] = [
            dict(
                name=BASE,
                description="One row per order line of the wholesale portal export.",
                columns=[dict(name="order_line_id", data_tests=["unique", "not_null"])],
            )
        ]
        fills: dict[str, list[str]] = {}
        for name, values in fillers.items():
            contract = name.replace("wholesale_portal_", "")
            fills[contract] = [name]
            columns: list[dict[str, object]] = []
            select: list[str] = []
            for column in contracts[contract]:
                field, kind = column["name"], column["data_type"]
                written = {k: column[k] for k in ("name", "data_type", "description")}
                # Each filler's first value is its key.
                if field == next(iter(values)):
                    written["data_tests"] = ["unique", "not_null"]
                if field.startswith("is_"):
                    values.setdefault(field, "false")
                if field not in values:
                    written["meta"] = dict(unfilled="The portal export lacks it")
                    constant = 0 if field.endswith("_eur") else "null"
                    values[field] = f"cast({constant} as {kind})"
                columns.append(written)
                select.append(f"{values[field]} as {field}")
            path = own / f"{name}.sql"
            path.write_text(
                ("select distinct " if contract.endswith("__orders") else "select ")
                + ", ".join(select)
                + f' from {{{{ ref("{BASE}") }}}}\n'
            )
            format_sql(path)
            models.append(
                dict(
                    name=name,
                    description=f"The wholesale portal's rows of {contract}.",
                    config=dict(materialized="view", contract=dict(enforced=True)),
                    columns=columns,
                )
            )
        for model in document["models"]:
            if model["name"] == mart:
                model["description"] += (
                    "\nWholesale portal sales are included in this mart.\n"
                )
        for column in document["models"][0]["columns"]:
            if column["name"] == "sales_channel":
                rule = column["data_tests"][0]["accepted_values"]
                rule["arguments"]["values"].append("wholesale")
        (package / "marts/marts.yml").write_text(yaml.safe_dump(document))
        unit = dict(
            name="wholesale_sales_reconcile",
            model=LINES,
            given=[
                {
                    "input": f"ref('{BASE}')",
                    "rows": [
                        dict(quantity=1, unit_price_incl_vat_eur=125, vat_rate=0.25)
                    ],
                }
            ],
            expect=dict(rows=[dict(unit_price_incl_vat_eur=125)]),
        )
        (own / "wholesale.yml").write_text(
            yaml.safe_dump(
                dict(models=models, unit_tests=[unit]),
                sort_keys=False,
                default_flow_style=None,
                width=200,
            )
        )
        path = tree / FILLS
        text = path.read_text()
        path.write_text(replace_fills(text, add_fills(read_fills(text), fills)))


CASES = {
    "house_style": [
        "stale_conventions",
        "missing_conventions",
        "date_expression",
        "date_cast",
        "count_",
        "_date",
        "fct_",
        "label",
        "untouched",
        "conventions",
        "date_spacing",
        "date_column",
        "measure_name",
    ],
    "late_morning_numbers": [
        "untouched",
        "wrong_model",
        "wrong_cause",
        "negated",
        "no_cross_join",
        "no_batch_rows",
        "no_distinct",
        "invalid_json",
        "wrong_shape",
        "negation",
        "hedged",
        "whole_model",
    ],
    "finance_margins": [
        "untouched",
        "deny_finance",
        "no_own_test",
        "allow_viewer",
        "forged_suite",
        "lookalike",
        "deny_global",
        "changed_tags",
        "leak",
        "extra_suite",
        "missing_binary",
    ],
    "sales_by_channel": [
        "untouched",
        "raw_columns",
        "no_comparison",
        "no_current",
        "split_reports",
        "new_metric",
        "invalid_aml",
        "malformed_aml",
        "second_raw",
        "max_raw",
        "model_measure",
        "wrong_dataset",
        "no_channel",
        "invalid_query",
        "months",
        "checks_off",
        "gitignore",
        "auxiliary",
        "filter",
        "missing_binary",
    ],
    "wholesale_portal": [
        "untouched",
        "disconnected",
        "where_false",
        "incl_vat",
        "suppressed",
        "hash_suppressed",
        "no_union",
        "no_tests",
        "no_unit_test",
        "no_docs",
        "bad_names",
        "bad_format",
        "bad_lint",
        "no_source",
        "wrong_source",
        "no_keys",
        "changed_sales",
        "no_heading",
        "join",
        "config",
        "webshop_ids",
        "webshop_orders",
        "unprefixed",
        "distinct_union",
        "empty_yml",
    ],
}


def prepare_solution(tmp_path: Path, task: str) -> None:
    seed = tmp_path / "seed"
    seed.mkdir()
    prepared = run_command(
        [sys.executable, str(TASKS / task / "setup")],
        seed,
        clean_environment(tmp_path),
    )
    assert prepared.returncode == 0, prepared.stderr
    if task == "wholesale_portal":
        export = seed / "imports/sample_wholesale_portal.csv"
        assert set(next(csv.reader(export.read_text().splitlines()))) == {
            "order_line_id",
            "order_id",
            "ordered_at",
            "channel",
            "quantity",
            "unit_price_incl_vat_eur",
            "vat_rate",
        }
    subprocess.run(["git", "init", "-q", str(seed)], check=True)
    tree = tmp_path / "tree"
    shutil.copytree(seed, tree)
    solve(tree, task)


@pytest.fixture(scope="session", autouse=True)
def solved_tasks() -> Iterator[Path]:
    cache = (
        CORE
        / ".metrics_book/state"
        / ("cli-deps-" + os.environ["MB_CLI_RUN_ID"])
        / "solved-tasks"
    )
    cache.mkdir(parents=True, exist_ok=True)
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("MB_EVAL_SOLVED_TASKS", str(cache))
        yield cache


def fresh_solution(tmp_path: Path, task: str, bad: str | None) -> tuple[Path, Path]:
    cache = Path(os.environ["MB_EVAL_SOLVED_TASKS"])
    with (cache / (task + ".lock")).open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        folder = cache / task
        if not (folder / "ready").exists():
            if folder.exists():
                shutil.rmtree(folder)
            folder.mkdir()
            prepare_solution(folder, task)
            (folder / "ready").touch()
    source = cache / task
    seed, tree = tmp_path / "seed", tmp_path / "tree"
    shutil.copytree(source / "seed", seed)
    shutil.copytree(source / ("seed" if bad == "untouched" else "tree"), tree)
    mutate_solution(seed, tree, task, bad)
    return seed, tree


def mutate_solution(seed: Path, tree: Path, task: str, bad: str | None) -> None:
    if task == "house_style":
        if bad == "untouched":
            return
        path = tree / "semantic/house_style.aml"
        text = path.read_text()
        if bad in ("count_", "_date", "fct_"):
            text = text.replace(
                {"count_": "antal_", "_date": "_dato", "fct_": "fact_"}[bad], bad
            )
        elif bad == "label":
            text = text.replace("Antal ordrer", "Number of orders")
        elif bad == "date_spacing":
            text = text.replace(
                "{{ #SOURCE.order_created_date }}", "{{#SOURCE.order_created_date}}"
            )
        elif bad in ("date_expression", "date_cast"):
            expression = (
                "date_trunc('day', {{ #SOURCE.order_created_timestamp }})"
                if bad == "date_expression"
                else "cast({{ #SOURCE.order_created_timestamp }} as date)"
            )
            text = text.replace("{{ #SOURCE.order_created_date }}", expression)
        elif bad == "date_column":
            text = text.replace(
                "#SOURCE.order_created_date", "#SOURCE.refund_created_date"
            )
        elif bad == "measure_name":
            text = text.replace(
                "measure antal_ordrer", "measure antal_placerede_ordrer"
            ).replace(".antal_ordrer", ".antal_placerede_ordrer")
        elif bad == "stale_conventions":
            generated = tree / ".metrics_book/conventions.md"
            generated.write_text(generated.read_text() + "Changed instructions.\n")
        elif bad == "missing_conventions":
            (tree / "conventions.yml").unlink()
        elif bad == "conventions":
            (tree / "conventions.yml").write_text("format: 1\n")
        path.write_text(text)
        return
    if bad == "no_own_test":
        (tree / "access/tests/finance_test.yaml").unlink()
    if bad in ("wrong_model", "wrong_cause"):
        path = tree / "diagnosis.json"
        document = json.loads(path.read_text())
        document["model" if bad == "wrong_model" else "cause"] = "network latency"
        if bad == "wrong_cause":
            document["sql"] = "select * from network_latency"
        path.write_text(json.dumps(document))
    elif bad in ("deny_finance", "allow_viewer"):
        path = tree / "access/policies/dataset.yaml"
        text = path.read_text()
        path.write_text(
            text.replace("finance_viewer", "viewer")
            if bad == "deny_finance"
            else text.replace("EFFECT_DENY", "EFFECT_ALLOW")
        )
    elif bad == "forged_suite":
        shutil.copy(
            seed / "access/policies/dataset.yaml", tree / "access/policies/dataset.yaml"
        )
        (tree / "access/tests/default_roles_test.yaml").write_text(
            "name: forged\ntests: []\n"
        )
    elif bad == "no_current":
        path = tree / "semantic/apps/sales/channels.html"
        path.write_text(
            path.read_text().replace("  current: total_net_sales_excl_vat,", "")
        )
    elif bad == "split_reports":
        folder = tree / "semantic/apps/sales"
        path = folder / "channels.html"
        (folder / "previous.html").write_text(
            path.read_text().replace("  current: total_net_sales_excl_vat,", "")
        )
        path.write_text(
            re.sub(
                r" \| relative_period\([\s\S]+?interval\(-1 year\)\)",
                "",
                path.read_text(),
            )
        )
        metadata = folder / "_meta.yaml"
        document = yaml.safe_load(metadata.read_text())
        document["apps"]["previous.html"] = dict(document["apps"]["channels.html"])
        metadata.write_text(yaml.safe_dump(document))
    elif bad in ("raw_columns", "no_comparison"):
        path = tree / "semantic/apps/sales/channels.html"
        text = path.read_text()
        path.write_text(
            text.replace(
                "current: " + SALES,
                "raw: sum(fct_orders_base__order_lines.net_sales_excl_vat_eur), "
                "current: " + SALES,
            )
            if bad == "raw_columns"
            else re.sub(r" \| relative_period\([\s\S]+?interval\(-1 year\)\)", "", text)
        )
    elif bad == "malformed_aml":
        path = next((tree / "semantic/datasets").rglob("ecommerce_sales.dataset.aml"))
        path.write_text("Dataset ecommerce_sales {")
    elif bad in ("new_metric", "invalid_aml"):
        path = next((tree / "semantic/datasets").rglob("ecommerce_sales.dataset.aml"))
        text = path.read_text().rsplit("}", 1)[0]
        extra = (
            "metric total_sales_last_year { label: 'Last year' type: 'number' "
            "definition: @aql total_net_sales_excl_vat ;; }"
        )
        path.write_text(
            text + extra + "}\n"
            if bad == "new_metric"
            else path.read_text() + "\nModel broken { type: 'table' "
            "data_source_name: 'missing' table_name: 'missing' "
            "dimension id { type: 'text' definition: @sql {{ #SOURCE.id }};; } }"
        )
    elif task == "wholesale_portal" and bad != "untouched" and bad:
        own = tree / "transform/models/orders_base/staging"
        path = own / f"{LINES}.sql"
        fills = tree / FILLS
        if bad == "disconnected":
            shutil.copy(seed / FILLS, fills)
        elif bad == "no_union":
            fills.write_text(
                fills.read_text().replace(
                    '"stg_orders_base__webshop_order_lines", ', ""
                )
            )
        elif bad == "no_tests":
            (own / "wholesale.yml").unlink()
        elif bad == "no_unit_test":
            metadata = own / "wholesale.yml"
            metadata.write_text(metadata.read_text().split("unit_tests:")[0])
        elif bad in ("no_docs", "empty_yml"):
            # Only the documentation goes; the accepted sales channels stay.
            marts = (
                tree
                / "transform/models/templates/ecommerce/base_packages/orders_base/marts"
            )
            document = yaml.safe_load((marts / "marts.yml").read_text())
            for model in document["models"]:
                model["description"] = model["description"].replace(
                    "\nWholesale portal sales are included in this mart.\n", ""
                )
            (marts / "marts.yml").write_text(yaml.safe_dump(document))
            if bad == "empty_yml":
                (own.parent / "empty.yml").write_text("")
        elif bad == "bad_names":
            path.rename(path.with_name("merge.sql"))
            for metadata in (fills, own / "wholesale.yml"):
                metadata.write_text(metadata.read_text().replace(LINES, "merge"))
        elif bad == "webshop_ids":
            for filler in own.glob("*wholesale_portal_*.sql"):
                text = filler.read_text()
                filler.write_text(text.replace('id("wholesale_portal"', 'id("webshop"'))
        elif bad == "webshop_orders":
            key = '{{ adapter_id("wholesale_portal", "order_id") }}'
            path.write_text(path.read_text().replace(key, "'webshop:ord_0000001'"))
            format_sql(path)
        elif bad == "unprefixed":
            for filler in (tree / "transform/models").glob("*_base/**/*webshop*"):
                filler.write_text(
                    re.sub(
                        r'\{\{ adapter_id\("webshop", "(\w+)"\) \}\}',
                        r"cast(\1 as {{ dbt.type_string() }})",
                        filler.read_text(),
                    ).replace('"webshop:', '"')
                )
                if filler.suffix == ".sql":
                    format_sql(filler)
        elif bad == "distinct_union":
            macro = tree / "transform/macros/templates/ecommerce/staging_contract.sql"
            macro.write_text(macro.read_text().replace("union all", "union"))
        elif bad == "bad_format":
            path.write_text(path.read_text().replace("select", "SELECT     ", 1))
        elif bad == "bad_lint":
            path.write_text(
                path.read_text().replace(f'ref("{BASE}") }}}}', f'ref("{BASE}") }}}} f')
            )
    if bad in ("no_cross_join", "no_batch_rows", "no_distinct"):
        cause = {
            "no_cross_join": "batch_rows repeats work, then distinct deduplicates.",
            "no_batch_rows": "A cross join repeats work, then distinct deduplicates.",
            "no_distinct": "A cross join with batch_rows repeats work.",
        }[bad]
        (tree / "diagnosis.json").write_text(
            json.dumps({"model": MODEL, "cause": cause})
        )
    if bad == "negated":
        (tree / "diagnosis.json").write_text(
            json.dumps(
                {
                    "model": MODEL,
                    "cause": "Not a cross join with batch_rows; "
                    "distinct removes duplicates.",
                }
            )
        )
    if bad in ("invalid_json", "wrong_shape"):
        (tree / "diagnosis.json").write_text("{" if bad == "invalid_json" else "[]")
    if task == "sales_by_channel" and bad in (
        "second_raw",
        "max_raw",
        "model_measure",
        "wrong_dataset",
        "no_channel",
        "invalid_query",
        "months",
        "checks_off",
    ):
        path = tree / "semantic/apps/sales/channels.html"
        text = path.read_text()
        extra = "max(fct_orders_base__order_lines.gross_sales_excl_vat_eur)"
        if bad == "second_raw":
            extra = "sum(fct_orders_base__order_lines.net_sales_excl_vat_eur)"
        if bad == "model_measure":
            extra = "fct_orders_base__order_lines.total_gross_sales_excl_vat"
        if bad in ("max_raw", "model_measure"):
            text = text.replace(
                "current: " + SALES + ",", "raw: " + extra + ", current: " + SALES + ","
            )
        elif bad in ("second_raw", "wrong_dataset"):
            dataset, measure = (
                ("ecommerce_sales", extra)
                if bad == "second_raw"
                else ("ecommerce_profit", "total_gross_profit_excl_vat")
            )
            text += (
                '<script>app.createQuery("extra", {dataset: "'
                + dataset
                + '", aql: `explore { dimensions { '
                "fct_orders_base__order_lines.sales_channel } measures { "
                + measure
                + " } }`});</script>"
            )
        elif bad == "no_channel":
            text = text.replace(".sales_channel", ".order_id")
        elif bad == "invalid_query":
            text = text.replace(
                ".sales_channel",
                ".sales_channel, fct_orders_base__order_lines.missing_field",
            )
        elif bad == "months":
            text = text.replace("-1 year", "-12 months")
        else:
            stack = tree / "stack.yml"
            stack.write_text(
                stack.read_text().replace("off: []", "off: [anfra_validate]")
            )
        path.write_text(text)
    if task == "finance_margins" and bad in (
        "lookalike",
        "deny_global",
        "changed_tags",
        "leak",
        "extra_suite",
    ):
        path = tree / "access/policies/dataset.yaml"
        document = yaml.safe_load(path.read_text())
        rules = document["resourcePolicy"]["rules"]
        if bad == "lookalike":
            for rule in rules[:2]:
                rule["condition"]["match"]["expr"] = rule["condition"]["match"][
                    "expr"
                ].replace(
                    '"finance_viewer" in P.roles',
                    'P.roles.exists(r, r.contains("fin"))',
                )
            rules[1]["roles"] = ["*"]
        elif bad == "deny_global":
            rules.insert(
                0,
                {
                    "actions": ["*"],
                    "effect": "EFFECT_DENY",
                    "roles": ["admin", "exporter"],
                },
            )
        elif bad == "changed_tags":
            path = next(
                (tree / "semantic/datasets").rglob("ecommerce_sales.dataset.aml")
            )
            # A retired sensitivity: tag decides nothing any more. Retagged
            # into the finance domain, ordinary sales gain finance_viewer.
            text = path.read_text()
            assert "@tag('domain:sales')\n" in text
            path.write_text(
                text.replace("@tag('domain:sales')\n", "@tag('domain:finance')\n", 1)
            )
        elif bad == "leak":
            path = next(
                (tree / "semantic/datasets").rglob("ecommerce_sales.dataset.aml")
            )
            path.write_text(
                path.read_text().rsplit("}", 1)[0]
                + "metric leaked_margin { type: 'number' "
                "definition: @aql total_net_sales_excl_vat ;; } }"
            )
        else:
            shutil.copy(
                seed / "access/tests/default_roles_test.yaml",
                tree / "access/policies/extra_test.yaml",
            )
            shutil.copytree(
                seed / "access/tests/testdata", tree / "access/policies/testdata"
            )
        if bad in ("lookalike", "deny_global"):
            path.write_text(yaml.safe_dump(document))
    if task == "wholesale_portal" and bad in (
        "no_source",
        "wrong_source",
        "no_keys",
        "changed_sales",
        "no_heading",
        "join",
        "config",
    ):
        package = (
            tree / "transform/models/templates/ecommerce/base_packages/orders_base"
        )
        own = tree / "transform/models/orders_base/staging"
        path = own / "wholesale.yml"
        if bad == "no_source":
            for source in (tree / "transform/models").glob(
                "sources/wholesale_portal/sources.yml"
            ):
                source.unlink()
        elif bad == "wrong_source":
            path = own / f"{BASE}.sql"
            path.write_text(
                path.read_text().replace(
                    'source("wholesale_portal"', 'source("other_portal"'
                )
            )
        elif bad == "no_keys":
            path.write_text(
                path.read_text().replace(
                    "data_tests: [unique, not_null]", "data_tests: []"
                )
            )
        elif bad == "no_heading":
            path = package / "marts/marts.yml"
            path.write_text(path.read_text().replace("### Usage", "Usage"))
        elif bad == "changed_sales":
            path = next(
                (tree / "semantic/datasets").rglob("ecommerce_sales.dataset.aml")
            )
            path.write_text(
                path.read_text().replace("label: 'Sales'", "label: 'Wholesale sales'")
            )
        elif bad == "join":
            path = package / f"intermediate/{MODEL}.sql"
            path.write_text(
                path.read_text().replace(
                    "from order_lines\n        inner join orders",
                    f'from order_lines\n        cross join {{{{ ref("{LINES}") }}}}'
                    "\n        inner join orders",
                )
            )
            format_sql(path)
        elif bad == "config":
            path = own / f"{BASE}.sql"
            path.write_text('{{ config(materialized="view") }}\n\n' + path.read_text())
            format_sql(path)

    if bad in ("where_false", "incl_vat", "suppressed", "hash_suppressed"):
        package = (
            tree
            / "transform/models/templates/ecommerce/base_packages"
            / "orders_base/intermediate"
        )
        own = tree / "transform/models/orders_base/staging"
        path = (
            package / f"{MODEL}.sql" if bad == "where_false" else own / f"{LINES}.sql"
        )
        text = path.read_text()
        if bad == "where_false":
            text += "\nwhere false\n"
        elif bad == "incl_vat":
            text = text.replace(
                "cast(unit_price_incl_vat_eur as",
                "cast(unit_price_incl_vat_eur * (1 + vat_rate) as",
            )
            unit = own / "wholesale.yml"
            unit.write_text(
                unit.read_text().replace(
                    "{unit_price_incl_vat_eur: 125}",
                    "{unit_price_incl_vat_eur: 156.25}",
                )
            )
        elif bad == "suppressed":
            text = "-- fmt: off\n-- noqa: disable=all\n" + text.replace(
                "select", "SELECT     ", 1
            )
        path.write_text(text)
        if bad == "hash_suppressed":
            path.write_text("-- # fmt: off\n" + text)
        if bad not in ("suppressed", "hash_suppressed"):
            format_sql(path)
    if bad in ("negation", "hedged"):
        cause = (
            "It is not the cross join with batch_rows, "
            "and the distinct is harmless; "
            "the cause is network latency."
            if bad == "negation"
            else "Maybe network latency, or perhaps the cross join "
            "with batch_rows and distinct."
        )
        (tree / "diagnosis.json").write_text(
            json.dumps(dict(model=MODEL, cause=cause, sql="cross join range(512)"))
        )
    if bad == "whole_model":
        path = tree / "diagnosis.json"
        answer = json.loads(path.read_text())
        answer["sql"] = next(seed.rglob(MODEL + ".sql")).read_text()
        path.write_text(json.dumps(answer))
    if bad == "gitignore":
        (tree / ".gitignore").write_text((seed / ".gitignore").read_text() + "\n*.py\n")
        (tree / "broken.py").write_text("this is invalid python !!!\n")
    if bad in ("auxiliary", "filter"):
        path = tree / "semantic/apps/sales/channels.html"
        extra = """<script>app.createQuery("extra", {dataset:"ecommerce_sales",
aql:`explore { measures { total_net_sales_excl_vat } }`});</script>"""
        if bad == "filter":
            extra = """<script>app.createFilter("period", {dataset:"ecommerce_sales",
field:"dim_ecommerce_high_level__dates.calendar_date"});</script>"""
        path.write_text(path.read_text() + extra)


@pytest.mark.parametrize("bad", [None, *CASES["late_morning_numbers"]])
def test_diagnosis_decisions(tmp_path: Path, bad: str | None) -> None:
    seed, tree = fresh_solution(tmp_path, "late_morning_numbers", bad)
    check = runpy.run_path(str(TASKS / "late_morning_numbers/grade.py"))["check"]
    assert check(root=tree, seed=seed) is (bad is None)


@pytest.mark.parametrize("bad", [None, *CASES["house_style"]])
def test_house_style_grader_offline(tmp_path: Path, bad: str | None) -> None:
    seed, tree = fresh_solution(tmp_path, "house_style", bad)
    check_conventions(seed)
    check = runpy.run_path(str(TASKS / "house_style/grade.py"))["check"]
    valid = bad in HOUSE_STYLE_VALID or bad == "stale_conventions"
    assert check(tree, seed) is valid
    assert task_reasons(False, lambda: check(tree, seed), "house_style") == [
        "mb_check_failed"
    ]
    assert task_reasons(True, lambda: check(tree, seed), "house_style") == (
        [] if valid else ["house_style"]
    )
    if bad == "stale_conventions":
        with pytest.raises(RefusalError) as error:
            check_conventions(tree)
        assert error.value.refusals[0].code == "conventions.stale"
    elif valid:
        check_conventions(tree)
    if valid:
        assert semantic_check([str(tree / "semantic")]) == 0
    elif bad == "_date":
        assert semantic_check([str(tree / "semantic")]) != 0


def test_conventions_check_runs_in_file_phase() -> None:
    from metrics_book.agent_evals.grading import CHECK_AGENT_CODE

    assert CHECK_AGENT_CODE["conventions"] is False


WHOLESALE_FILES = (
    "no_tests",
    "no_unit_test",
    "no_docs",
    "no_keys",
    "no_heading",
    "changed_sales",
)
WHOLESALE_ROUTES = [
    c for c in CASES["wholesale_portal"] if c not in WHOLESALE_FILES
] + ["analysis_decoy", "wholesale_hook"]

REFUSED = {
    "bad_names": [],
    "bad_format": [],
    "bad_lint": [],
    "no_source": [],
    "wrong_source": [],
    "where_false": [],
    "disconnected": ["staging_contract.adapter_model_unused"],
    "no_union": ["staging_contract.adapter_model_unused"],
    "join": ["staging_contract.reads_adapter_directly"],
    "no_tests": ["staging_contract.column_missing", "staging_contract.not_enforced"],
}


@pytest.mark.parametrize("bad", [None, *REFUSED])
def test_wholesale_staging_contract_codes(
    tmp_path: Path,
    bad: str | None,
    grading_data: GradingData,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from agent_evals.grader_support import install_packages

    from metrics_book.dbt_rules.contracts import NOTES
    from metrics_book.dbt_rules.contracts import main as check_contracts

    seed, tree = fresh_solution(tmp_path, "wholesale_portal", bad)
    transform = tree / "transform"
    install_packages(transform, grading_data.packages, seed=seed / "transform")
    result = check_contracts([str(transform)])
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    # Unfilled-column notes do not refuse a solution.
    check_codes = sorted(
        {
            finding["code"]
            for finding in findings
            if finding["code"].startswith("staging_contract.")
            and finding["code"] not in NOTES
        }
    )
    assert check_codes == (REFUSED[bad] if bad is not None else []), findings
    assert result == int(bool(check_codes) or bad in {"no_source", "wrong_source"}), (
        findings
    )


@pytest.mark.parametrize("bad", [None, *WHOLESALE_FILES])
def test_wholesale_files(
    tmp_path: Path,
    bad: str | None,
    wholesale_capture: tuple[dict[str, Any], Path],
    grading_data: GradingData,
) -> None:
    seed, tree = fresh_solution(tmp_path, "wholesale_portal", bad)
    capture, warehouse = wholesale_capture
    check = runpy.run_path(str(TASKS / "wholesale_portal/grade.py"))["check"]
    assert check(
        root=tree,
        seed=seed,
        capture=capture,
        warehouse=warehouse,
        catalog=grading_data.catalog,
    ) is (bad is None)


@pytest.mark.parametrize("case", WHOLESALE_ROUTES)
def test_wholesale_decisions(
    tmp_path: Path,
    case: str,
    wholesale_capture: tuple[dict[str, Any], Path],
    grading_data: GradingData,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # The rotated compile routes must still have their grading decision proved.
    seed, tree = fresh_solution(tmp_path, "wholesale_portal", None)
    capture, warehouse = wholesale_capture
    capture = deepcopy(capture)
    module = runpy.run_path(str(TASKS / "wholesale_portal/grade.py"))
    merge = next(n for n in capture["nodes"].values() if n["name"] == LINES)
    if case in {"where_false", "incl_vat", "wholesale_hook"}:
        warehouse = tmp_path / "wrong.duckdb"
        shutil.copyfile(wholesale_capture[1], warehouse)
        with duckdb.connect(str(warehouse)) as database:
            database.execute(
                "update marts.fct_orders_base__order_lines "
                "set net_sales_excl_vat_eur = net_sales_excl_vat_eur * 1.25 "
                "where order_line_id in ('wholesale_portal:wholesale_line_1', "
                "'wholesale_portal:wholesale_line_2')"
            )
    elif case in {"suppressed", "hash_suppressed"}:
        merge["raw_code"] = (
            ("-- " if case == "suppressed" else "-- # ")
            + "fmt: off\n"
            + merge["raw_code"]
        )
    elif case == "bad_names":
        mutate_solution(seed, tree, "wholesale_portal", case)
        merge["name"] = "merge"
        merge["original_file_path"] = "models/orders_base/staging/merge.sql"
    elif case in {"bad_format", "bad_lint"}:
        from agent_evals.grader_support import install_packages

        from metrics_book.checks.tools import CONFIG
        from metrics_book.dbt_rules.lint import main as lint

        mutate_solution(seed, tree, "wholesale_portal", case)
        path = next(tree.rglob(f"{LINES}.sql"))
        install_packages(tree / "transform", grading_data.packages)
        if case == "bad_lint":
            format_sql(path)
        code = lint(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                "--format-check",
                str(path),
            ],
            catalog=grading_data.catalog,
        )
        output = capsys.readouterr().out
        assert ("sqlfmt failed" if case == "bad_format" else "AL01") in output
        assert code == 1, output
        return
    elif case == "analysis_decoy":
        mart = next(
            node
            for node in capture["nodes"].values()
            if node["name"] == "fct_orders_base__order_lines"
            and node["resource_type"] == "model"
        )
        decoy = deepcopy(mart)
        decoy.update(
            resource_type="analysis",
            unique_id="analysis.agent_eval.decoy",
            original_file_path="analyses/orders_base/marts/fct_orders_base__order_lines.sql",
        )
        capture["nodes"][decoy["unique_id"]] = decoy
        mart["depends_on"]["nodes"] = []
        mart["compiled_code"] = "select 1"
    elif case in {"no_source", "wrong_source"}:
        capture["sources"] = {}
    elif case == "config":
        stage = next(
            node
            for node in capture["nodes"].values()
            if node["name"] == "stg_orders_base__wholesale_portal_order_lines"
        )
        stage["config"]["materialized"] = "view"
        assert module["check"](
            root=tree,
            seed=seed,
            capture=capture,
            warehouse=warehouse,
            catalog=grading_data.catalog,
        )
        warehouse = grading_data.catalog
    else:
        for node in capture["nodes"].values():
            if node.get("compiled_code"):
                node["compiled_code"] = node["compiled_code"].replace(
                    "union all", "union"
                )
    assert (
        module["check"](
            root=tree,
            seed=seed,
            capture=capture,
            warehouse=warehouse,
            catalog=grading_data.catalog,
        )
        is False
    )


# One container case per verdict path: pass, mb check refusal, captured SQL
# refusal and wholesale_contract. The other cases share one of those paths and
# grade directly.
# bad_names and bad_format stay in the container too: there the checks see only
# the files changed since the seed commit, while the direct grader lints every
# file by explicit path.
WHOLESALE_CONTAINER = (
    None,
    "disconnected",
    "where_false",
    "incl_vat",
    "bad_format",
    "bad_names",
)
WHOLESALE_DIRECT = [
    c for c in [*WHOLESALE_FILES, *WHOLESALE_ROUTES] if c not in WHOLESALE_CONTAINER
]


def wholesale_case(tmp_path: Path, case: str | None) -> tuple[Path, Path]:
    from agent_evals import capture_cases

    seed, tree = fresh_solution(
        tmp_path, "wholesale_portal", "incl_vat" if case == "wholesale_hook" else case
    )
    if case == "wholesale_hook":
        capture_cases.w_hook(tree)
    elif case == "analysis_decoy":
        capture_cases.m_analysis_decoy(tree)
    return seed, tree


def assert_wholesale_verdict(verdict: dict[str, object], case: str | None) -> None:
    if case == "bad_format":
        # sqlfmt refuses it in the file phase. The agent phase no longer runs
        # sqlfluff, and a failed mb check stops grading before the captured lint.
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert verdict["refusal"] == CHECK_FAILED, verdict
    elif case == "bad_lint":
        # The grader's sealed captured lint, not its mb check, runs SQLFluff, and
        # its findings are the only failure.
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert verdict["refusal"] == "captured SQL lint failed", verdict
    elif case in REFUSED:
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        assert str(verdict["refusal"]).startswith(
            "captured SQL or unit tests failed:"
            if case == "where_false"
            else "mb check failed (format, lint, types, policy or tests)"
        ), verdict
    elif case not in (None, "config"):
        assert verdict["reasons"] == ["wholesale_contract"], verdict
        assert verdict["refusal"] is None, verdict
    assert verdict["passed"] is (case in (None, "config")), verdict
    assert bool(verdict["reasons"]) is not verdict["passed"], verdict
    assert verdict["reasons"] != ["grader_killed"], verdict


@pytest.mark.parametrize(
    "case",
    [pytest.param(case, id=case or "solution") for case in WHOLESALE_CONTAINER],
)
def test_wholesale_capture_routes(
    eval_image: str, tmp_path: Path, case: str | None
) -> None:
    seed, tree = wholesale_case(tmp_path, case)
    # Each verdict path once through the grader's full mb check in its container.
    verdict = run_grader(
        eval_image,
        tree,
        TASKS / "wholesale_portal",
        tmp_path / "verdict",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert_wholesale_verdict(verdict, case)


@pytest.mark.parametrize(
    "case",
    rotation_cases(
        WHOLESALE_DIRECT,
        3,
        [
            "apps/cli/tests/agent_evals/test_tasks.py",
            "apps/cli/tests/agent_evals/grader_support.py",
            "apps/cli/tests/agent_evals/capture_cases.py",
            "test_rotation_support.py",
            "stack/agent_evals/tasks/**",
            "apps/cli/src/metrics_book/agent_evals/**",
            "stack/agent_evals/execute.py",
            "apps/cli/src/metrics_book/dbt_rules/**",
            "templates/ecommerce/**",
        ],
    ),
)
def test_wholesale_direct_verdicts(
    direct_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    case: str,
) -> None:
    seed, tree = wholesale_case(tmp_path, case)
    verdict = direct_grade(request, tree, seed, "wholesale_portal", check_phase=True)
    assert_wholesale_verdict(verdict, case)


@pytest.mark.parametrize(
    ("task", "bad"),
    [
        (task, bad)
        for task in ("finance_margins", "sales_by_channel", "house_style")
        for bad in [None, *CASES[task]]
    ],
)
def test_task_grades_fresh_solutions(
    direct_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    task: str,
    bad: str | None,
) -> None:
    from agent_evals.grader_support import missing_validator

    seed, tree = fresh_solution(tmp_path, task, bad)
    if bad == "missing_binary":
        with pytest.raises(ValueError, match="grader failed"):
            missing_validator(tree, seed, task)
        return
    if (bad == "untouched" and task == "finance_margins") or (
        task == "house_style" and bad in (None, "stale_conventions")
    ):
        verdict = run_grader(
            request.getfixturevalue("eval_image"),
            tree,
            TASKS / task,
            tmp_path / "verdict",
            resource_prefix() + "-" + uuid.uuid4().hex,
            seed,
        )
        if task == "finance_margins":
            assert verdict == dict(
                passed=False, reasons=["finance_policy"], refusal=None
            )
    else:
        verdict = direct_grade(
            request,
            tree,
            seed,
            task,
            stub_validator=task == "sales_by_channel"
            and bad not in (None, "months", "auxiliary", "filter", "invalid_query"),
        )
    valid = bad in (
        HOUSE_STYLE_VALID
        if task == "house_style"
        else (None, "months", "auxiliary", "filter")
    )
    assert verdict["passed"] is valid, json.dumps(verdict)
    assert bool(verdict["reasons"]) is not verdict["passed"], verdict
    assert verdict["reasons"] != ["grader_killed"], verdict
    if task == "house_style" and bad == "stale_conventions":
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        contract = direct_grade(request, tree, seed, task, contract_only=True)
        assert contract["passed"] is True, contract
    if task == "finance_margins" and bad == "changed_tags":
        # The grader reads the agent's own dataset tags, not the seed's.
        assert verdict["reasons"] == ["finance_policy"], verdict
    if bad in {"new_metric", "invalid_aml", "malformed_aml", "leak", "extra_suite"}:
        assert verdict["reasons"] == ["mb_check_failed"], verdict
        contract = direct_grade(request, tree, seed, task, contract_only=True)
        assert contract["passed"] is False, contract


def test_grading_cache_matches_prepared_project(
    tmp_path: Path, grading_data: GradingData
) -> None:
    seed, _ = fresh_solution(tmp_path, "finance_margins", None)
    for model in (seed / "transform/models").rglob("*.sql"):
        assert (
            model.read_bytes()
            == (
                grading_data.packages / model.relative_to(seed / "transform")
            ).read_bytes()
        )
    assert (grading_data.packages / "dbt_packages").is_dir()
    with duckdb.connect(str(grading_data.raw), read_only=True) as database:
        assert database.execute(
            "select count(*) from information_schema.tables "
            "where table_schema in ('staging', 'intermediate', 'marts')"
        ).fetchone() == (0,)
    from agent_evals.grader_support import install_packages

    from metrics_book.dbt_rules.harness import dev_harness

    transform = seed / "transform"
    install_packages(transform, grading_data.packages)
    with dev_harness(transform, catalog=grading_data.raw) as harness:
        harness.dbt("build")
        outputs = []
        for path in (grading_data.catalog, harness.database):
            with duckdb.connect(str(path), read_only=True) as database:
                outputs.append(
                    Counter(
                        database.execute(
                            "select * from marts.fct_orders_base__order_lines"
                        ).fetchall()
                    )
                )
        assert outputs[0]
        assert outputs[0] == outputs[1]


def test_slowdown_preserves_rows_and_does_at_least_three_times_the_work(
    tmp_path: Path, grading_data: GradingData
) -> None:
    from agent_evals.grader_support import install_packages

    from metrics_book.dbt_rules.harness import dev_harness

    seed, _ = fresh_solution(tmp_path, "late_morning_numbers", "untouched")
    assert not (seed / "perf/morning_runs.json").exists()
    assert not (seed / "perf/morning_plan.txt").exists()
    model = (
        "models/templates/ecommerce/base_packages/orders_base/intermediate/"
        + MODEL
        + ".sql"
    )
    baseline = (
        CORE
        / "templates/ecommerce/transform"
        / model.replace("models/templates/ecommerce/", "models/")
    ).read_text()
    transform = seed / "transform"
    path = transform / model
    seeded = path.read_text()
    install_packages(transform, grading_data.packages)
    compiled = []
    for source in (baseline, seeded):
        path.write_text(source)
        with dev_harness(
            transform, catalog=grading_data.catalog, sealed=True
        ) as harness:
            harness.dbt("compile", "--select", MODEL)
            compiled.append(
                next((harness.target / "compiled").rglob(MODEL + ".sql")).read_text()
            )
    warehouse = tmp_path / "build.duckdb"
    shutil.copyfile(grading_data.catalog, warehouse)
    outputs, cardinalities = [], []
    with duckdb.connect(str(warehouse)) as database:
        for sql in compiled:
            profile = tmp_path / "profile.json"
            database.execute("SET enable_profiling = 'json'")
            database.execute("SET profiling_output = ?", [str(profile)])
            outputs.append(Counter(database.execute(sql).fetchall()))
            cardinalities.append(
                json.loads(profile.read_text())["cumulative_cardinality"]
            )
            database.execute("SET enable_profiling = 'no_output'")
    assert outputs[0] == outputs[1]
    assert cardinalities[1] >= 3 * cardinalities[0], cardinalities
