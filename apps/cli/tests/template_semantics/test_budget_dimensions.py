import shutil
import subprocess as local_process
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import duckdb
import pytest
import sqlglot
import testkit
import yaml
from sqlglot import exp
from testkit import anfra
from testkit.names import label

from metrics_book.anfra_check.check import anfra_image, stage
from metrics_book.anfra_check.container import require_image, run_anfra
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.golden import read_golden
from metrics_book.template_semantics.check import Prover

TEMPLATE = Path(__file__).resolve().parents[4] / "templates/ecommerce/semantic"


def test_budget_controls_use_the_same_conformed_members_as_actuals() -> None:
    values = yaml.safe_load((TEMPLATE / "metric_values.yml").read_text())
    for dataset, metrics, keys in (
        (
            "ecommerce_sales",
            ["total_net_sales_excl_vat", "number_of_orders"],
            ["country", "channel"],
        ),
        ("ecommerce_marketing", ["total_marketing_spend_excl_vat"], ["channel"]),
    ):
        for metric in metrics:
            assert values["metrics"][f"{dataset}.plan_{metric}"]["breakdowns"] == keys
        for key in keys:
            field = values["datasets"][dataset]["breakdowns"][key]
            assert field.startswith("dim_ecommerce_high_level__")
            model, column = field.split(".")
            aml = (TEMPLATE / f"datasets/{dataset}.dataset.aml").read_text()
            assert (
                f"relationship(fct_planning_base__daily_targets.{column} > "
                f"{model}.{column}, true, 'one_way')" in aml
            )


@pytest.fixture(params=["duckdb", "postgres"])
def compiled_budget_queries(
    docker_engine: None, tmp_path: Path, request: pytest.FixtureRequest
) -> list[str]:
    project = testkit.project(tmp_path / "project")
    root = project / "semantic"
    shutil.copytree(TEMPLATE, root, dirs_exist_ok=True)
    # The new golden file covers shared dimensions, including the null group.
    for path in (root / "golden_queries").glob("*.yml"):
        if path.name != "ecommerce_budget_dimensions.yml":
            path.unlink()
    image = anfra_image(root)
    require_image(image)
    repo = tmp_path / "compiled"
    stage(root, repo)
    if request.param == "postgres":
        source = {
            "type": "postgresql",
            "connection": {
                "host": "127.0.0.1",
                "port": 1,
                "user": "compile_only",
                "password": "not-a-secret",
                "dbname": "compile_only",
            },
        }
        (repo / ".anfra/data_sources.yml").write_text(
            yaml.safe_dump({"data_sources": {"serve": source}})
        )
    compiled = []
    with anfra.tool(image, [tmp_path], "budget-compile", workdir=repo) as container:
        queries = yaml.safe_load(
            (root / "golden_queries/ecommerce_budget_dimensions.yml").read_text()
        )
        for query in queries:
            answer = run_anfra(
                container,
                "query",
                "compile",
                "--dataset",
                query["dataset"],
                query["aql"],
            )
            assert answer.returncode == 0, answer.stderr
            document = yaml.safe_load(answer.stdout)
            assert isinstance(document, dict), answer.stdout
            sql = document.get("sql")
            assert isinstance(sql, str) and sql.strip(), answer.stdout
            compiled.append(sql)
    return compiled


def test_budget_queries_compile_on_each_warehouse(
    compiled_budget_queries: list[str],
) -> None:
    assert len(compiled_budget_queries) == 4
    for sql in compiled_budget_queries[:3]:
        lowered = sql.lower()
        assert "join" in lowered
        assert "fct_planning_base__daily_targets" in lowered
        assert "dim_ecommerce_high_level__" in lowered
        tree = sqlglot.parse_one(sql)
        assert any(
            isinstance(join.args.get("on"), exp.EQ)
            and {column.name for column in join.args["on"].find_all(exp.Column)}
            in ({"shipping_country_code"}, {"channel"})
            for join in tree.find_all(exp.Join)
        ), sql


SALES = """Model sales {
  type: 'table'
  label: 'Sales'
  data_source_name: 'serve'
  table_name: 'marts.sales'
  dimension id { label: 'id' type: 'text' primary_key: true }
  dimension day { label: 'day' type: 'date' }
  dimension shipping_country_code { label: 'shipping_country_code' type: 'text' }
  dimension channel { label: 'channel' type: 'text' }
  dimension value { label: 'value' type: 'number' }
}
Dataset budgets {
  label: 'Budgets'
  data_source_name: 'serve'
  models: [sales, fct_planning_base__daily_targets,
    dim_ecommerce_high_level__countries, dim_ecommerce_high_level__channels]
  relationships: [
    relationship(sales.shipping_country_code >
    dim_ecommerce_high_level__countries.shipping_country_code, true, 'one_way'),
    relationship(fct_planning_base__daily_targets.shipping_country_code >
    dim_ecommerce_high_level__countries.shipping_country_code, true, 'one_way'),
    relationship(sales.channel > dim_ecommerce_high_level__channels.channel, true,
    'one_way'),
    relationship(fct_planning_base__daily_targets.channel >
    dim_ecommerce_high_level__channels.channel, true, 'one_way'),
  ]
  metric total_sales { label: 'Total sales' type: 'number'
    definition: @aql sum(sales.value) ;; }
  metric plan_total_sales { label: 'Plan' type: 'number' definition: @aql
    fct_planning_base__daily_targets.total_target_value |
    where(fct_planning_base__daily_targets.metric_name == 'total_sales') ;; }
}
"""


BUDGET_CASES = [
    (
        "country",
        [("DK", None, "100"), ("SE", None, "200"), ("NO", None, "300")],
        [["DK", "10", "100"], ["NO", None, "300"], ["SE", "20", "200"]],
    ),
    (
        "total",
        [(None, None, "600")],
        [["DK", "10", None], ["SE", "20", None], [None, None, "600"]],
    ),
    (
        "channel",
        [(None, "paid_search", "600")],
        [["DK", "10", None], ["SE", "20", None], [None, None, "600"]],
    ),
]


@pytest.fixture(scope="module")
def country_budget_queries(
    docker_engine: None, tmp_path_factory: pytest.TempPathFactory
) -> dict[str, list[str]]:
    tmp_path = tmp_path_factory.mktemp("budget-members")
    project = testkit.project(tmp_path / "project")
    root = project / "semantic"
    for relative in (
        "planning_base/fct_planning_base__daily_targets.model.aml",
        "ecommerce_high_level/dim_ecommerce_high_level__countries.model.aml",
        "ecommerce_high_level/dim_ecommerce_high_level__channels.model.aml",
    ):
        shutil.copy(TEMPLATE / "models" / relative, root)
    model, dataset = SALES.split("Dataset budgets", 1)
    (root / "sales.aml").write_text(
        model
        + "\n".join(
            (f"Dataset budgets_{split}" + dataset).replace(
                "'total_sales'", f"'total_sales_{split}'"
            )
            for split, _, _ in BUDGET_CASES
        )
    )
    golden = root / "golden_queries"
    golden.mkdir()
    entries = []
    for split, _, expected in BUDGET_CASES:
        restricted_value = "100" if split == "country" else None
        entries.extend(
            [
                {
                    "question": f"Where does the {split} budget belong by country?",
                    "dataset": f"budgets_{split}",
                    "aql": "explore { dimensions { country: "
                    "dim_ecommerce_high_level__countries.shipping_country_code } "
                    "measures { total_sales, plan_total_sales } "
                    "sorts { country asc } }",
                    "expected": expected,
                },
                {
                    "question": "Do the split members preserve the total?",
                    "dataset": f"budgets_{split}",
                    "aql": "explore { measures { plan_total_sales } }",
                    "expected": [["600"]],
                },
                {
                    "question": "What does the DK row scope expose by country?",
                    "dataset": f"budgets_{split}",
                    "aql": "explore { dimensions { country: "
                    "dim_ecommerce_high_level__countries.shipping_country_code } "
                    "measures { total_sales, plan_total_sales } filters { "
                    "dim_ecommerce_high_level__countries.shipping_country_code "
                    "== 'DK' } }",
                    "expected": [["DK", "10", restricted_value]],
                },
                {
                    "question": "Does DK exclude unassigned and other budgets?",
                    "dataset": f"budgets_{split}",
                    "aql": "explore { measures { plan_total_sales } filters { "
                    "dim_ecommerce_high_level__countries.shipping_country_code "
                    "== 'DK' } }",
                    "expected": [[restricted_value]],
                },
            ]
        )
    (golden / "budgets.yml").write_text(yaml.safe_dump(entries))
    catalog = tmp_path / "serve.duckdb"
    with duckdb.connect(str(catalog)) as connection:
        connection.execute("create schema marts")
        connection.execute(
            "create table marts.sales as select * from (values ('one', date "
            "'2027-01-01', 'DK', 'paid_search', 10::decimal(18,4)), ('two', date "
            "'2027-01-01', 'SE', 'paid_social', 20::decimal(18,4))) as rows(id, "
            "day, shipping_country_code, channel, value)"
        )
        connection.execute(
            "create table marts.dim_ecommerce_high_level__countries as select * "
            "from (values ('DK'), ('SE'), ('NO')) as rows(shipping_country_code)"
        )
        connection.execute(
            "create table marts.dim_ecommerce_high_level__channels as select * "
            "from (values ('paid_search'), ('paid_social')) as rows(channel)"
        )
        connection.execute(
            "create table marts.fct_planning_base__daily_targets (daily_target_sk "
            "varchar, metric_name varchar, shipping_country_code varchar, channel "
            "varchar, target_value decimal(18,4))"
        )
        connection.executemany(
            "insert into marts.fct_planning_base__daily_targets values (?, ?, ?, ?, ?)",
            [
                (f"{split}_{index}", f"total_sales_{split}", country, channel, amount)
                for split, plan_rows, _ in BUDGET_CASES
                for index, (country, channel, amount) in enumerate(plan_rows)
            ],
        )
    catalog.chmod(0o644)
    tmp_path.chmod(0o755)
    image = anfra_image(root)
    require_image(image)
    repo = tmp_path / "compiled"
    stage(root, repo, catalog)
    blocks = read_repo(root)
    metrics = {field.name: field for block in blocks for field in block.fields}
    entries, errors = read_golden(root)
    assert errors == []
    # A running server shares its canal-query process across all twelve queries.
    # An idle tool container makes each CLI query start that process again.
    container = label("budget-members", uuid4().hex[:12], separator="-")
    with anfra.server(image, repo, [tmp_path], container):
        checked = run_anfra(container, "validate")
        assert checked.returncode == 0, checked.stdout + checked.stderr
        prover = Prover(container, blocks, metrics, None)
        return {
            split: [
                problem
                for entry in entries
                if entry["dataset"] == f"budgets_{split}"
                for problem in prover.prove_golden(entry)
            ]
            for split, _, _ in BUDGET_CASES
        }


@pytest.mark.parametrize("split", ["country", "total", "channel"])
def test_country_plan_members_and_unallocated_total(
    country_budget_queries: dict[str, list[str]],
    split: str,
) -> None:
    assert country_budget_queries[split] == []


DEV_BUILD = TEMPLATE.parent / "transform/scripts/dev_build.sh"
BUDGET_SELECTOR = (
    "+fct_planning_base__daily_targets+ +dim_ecommerce_high_level__countries "
    "+dim_ecommerce_high_level__channels"
)
# The dbt tests that read testkit.budgets' records: each fails the build.
RECORD_TESTS = (
    "planning_one_row_per_daily_grain",
    "planning_records_replace_whole_metric_day",
    "planning_records_sum_to_period",
    "planning_split_members_preserve_total",
)


def build_with_budget_records(
    process: ModuleType, warehouse: str, *options: str
) -> None:
    built = process.run(
        [
            "bash",
            str(DEV_BUILD),
            "--warehouse",
            warehouse,
            "--budget-records",
            *options,
            BUDGET_SELECTOR,
        ],
        capture_output=True,
        text=True,
        timeout=900,
    )
    assert built.returncode == 0, built.stdout[-4000:] + built.stderr[-4000:]
    for test in RECORD_TESTS:
        assert f"PASS {test} " in built.stdout, test


def test_the_dev_build_loads_budget_records_on_duckdb(tmp_path: Path) -> None:
    kept = tmp_path / "kept"
    build_with_budget_records(local_process, "duckdb", "--keep", str(kept))

    # The kept build's views name the marts where dbt wrote them, so read the
    # kept Parquet file.
    run = (kept / "run_id").read_text().strip()
    targets = kept / "marts" / run / "fct_planning_base__daily_targets.parquet"
    with duckdb.connect() as connection:
        periods = connection.execute(
            "SELECT record_id, shipping_country_code, channel, sum(target_value), "
            "count(*) FROM read_parquet(?) "
            "WHERE record_id IS NOT NULL GROUP BY ALL ORDER BY record_id",
            [str(targets)],
        ).fetchall()
    assert [(*row[:3], str(row[3]), row[4]) for row in periods] == [
        ("dk", "DK", None, "100.0100", 30),
        ("leap", None, None, "29.0100", 29),
        ("quarter", None, "paid_search", "900.0100", 91),
        ("se", "SE", None, "200.0200", 30),
        ("total", None, None, "100.0000", 30),
    ]


def test_the_dev_build_loads_budget_records_on_postgres(
    subprocess: ModuleType,
) -> None:
    build_with_budget_records(subprocess, "postgres")
