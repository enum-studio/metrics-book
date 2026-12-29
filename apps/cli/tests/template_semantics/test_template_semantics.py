"""Template proofs with recorded replies and retained real parser coverage."""

import importlib.util
import json
import shutil
import uuid
from collections.abc import Callable
from pathlib import Path
from subprocess import CompletedProcess
from types import ModuleType, SimpleNamespace

import duckdb
import pytest
import testkit
import yaml
from cli_support import minimal_compose

from metrics_book import lake
from metrics_book.template_semantics.__main__ import main
from metrics_book.template_semantics.check import check_semantic, query_error
from metrics_book.template_semantics.tree import read_tree
from metrics_book_runner.warehouses import ddl
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

REPO = Path(__file__).resolve().parents[4]
DEV_ANFRA = REPO / "templates/ecommerce/semantic/scripts/dev_anfra.py"
MODEL = """\
Model daily {
  label: 'Daily'
  type: 'table'
  data_source_name: 'serve'
  table_name: '"marts"."daily"'
  dimension day { label: 'Day' type: 'date' primary_key: true }
  dimension orders { label: 'Orders' type: 'number' }
  dimension gross { label: 'Gross' type: 'number' }
  dimension discounts { label: 'Discounts' type: 'number' }
}
"""
VISITS = """\
Model visits {
  label: 'Visits'
  type: 'table'
  data_source_name: 'serve'
  table_name: '"marts"."visits"'
  dimension day { label: 'Day' type: 'date' primary_key: true }
  dimension visits { label: 'Visits' type: 'number' }
  dimension orders { label: 'Orders' type: 'number' }
}
"""
# A second dataset, so an edge can run across two.
TRAFFIC = """\
Dataset traffic {
  label: 'Traffic'
  data_source_name: 'serve'
  models: [visits]
  relationships: []
  metric number_of_visits { label: 'Visits' type: 'number'
    definition: @aql sum(visits.visits) ;; }
  metric orders_per_visit { label: 'Orders per visit' type: 'number'
    definition: @aql safe_divide(sum(visits.orders), sum(visits.visits)) ;; }
}
"""
# metric | definition | tags
METRICS = """\
total_gross_sales | sum(daily.gross) | unit:money
total_discounts | sum(daily.discounts) | unit:money
total_net_sales | total_gross_sales - total_discounts | tier:north_star unit:money
number_of_orders | sum(daily.orders) | tier:driver
average_order_value | total_gross_sales / number_of_orders | tier:driver
discount_rate | safe_divide(total_discounts, total_gross_sales) |
"""
TREE = """\
roots: [total_net_sales]
edges:
  - parent: total_net_sales
    operator: sum
    children: [{metric: total_gross_sales}, {metric: total_discounts, sign: -1}]
  - parent: total_gross_sales
    operator: product
    children: [{metric: number_of_orders}, {metric: average_order_value}]
  - parent: total_net_sales
    operator: influences
    children: [{metric: discount_rate}]
  - parent: discount_rate
    operator: ratio
    children: [{metric: total_discounts}, {metric: total_gross_sales}]
  - parent: orders_per_visit
    operator: ratio
    children: [{metric: number_of_orders}, {metric: number_of_visits}]
"""
GOLDEN = """\
- question: What did the shop sell, net, each month?
  dataset: shop
  aql: >-
    explore { dimensions { month: daily.day | month() }
    measures { total_net_sales } sorts { month asc } }
  expected:
    - ["2026-01-01", "139.0000"]
    - ["2026-02-01", "0.0000"]
    - ["2026-03-01", "74.7500"]
- question: How many orders did the shop get in all?
  dataset: shop
  aql: explore { measures { number_of_orders } }
  expected: [["4"]]
"""
SUMMARY = (
    "4 arithmetic edges: 11 months rebuilt, 1 skipped where a divisor is zero "
    "or a value is missing; 2 golden queries run"
)
# Stands in for the template's scripts/dev_anfra.py: `build --state DIR` builds
# the marts and notes the folder, `database --state DIR` names the file that
# serves them once it has, and `mounts --state DIR` the folders anfra needs for
# it, one per line.
DEV_SCRIPT = """\
import sys
from collections.abc import Callable
from pathlib import Path

built = Path(__file__).with_name("built")
if sys.argv[1:3] == ["build", "--state"] and len(sys.argv) == 4:
    built.write_text(sys.argv[3])
elif sys.argv[1:] == ["database", "--state", built.read_text()]:
    print("{database}")
elif sys.argv[1:] == ["mounts", "--state", built.read_text()]:
    print("{mounts}")
else:
    sys.exit(1)
"""


def shop_dataset(metrics: str = METRICS) -> str:
    dataset = "Dataset shop {\n  label: 'Shop'\n  data_source_name: 'serve'\n"
    dataset += "  models: [daily]\n  relationships: []\n"
    for line in metrics.splitlines():
        name, definition, tags = (part.strip() for part in line.split("|"))
        dataset += "".join(f"  @tag('{tag}')\n" for tag in tags.split())
        dataset += f"  metric {name} {{ label: '{name}' type: 'number'\n"
        dataset += f"    definition: @aql {definition} ;; }}\n"
    return dataset + "}\n"


def write_template(base: Path, files: dict[str, str] | None = None) -> Path:
    """The template under base, with files (path under semantic/ to text) over its own.
    Returns its semantic root."""
    (base / "stack").mkdir(parents=True)
    (base / "stack/compose.yml").write_text(yaml.safe_dump(minimal_compose()))
    (base / "templates/shop").mkdir(parents=True)
    (base / "templates/shop/template.yml").write_text("id: shop\n")
    root = base / "templates/shop/semantic"
    shop = {
        "models/daily.model.aml": MODEL,
        "models/visits.model.aml": VISITS,
        "datasets/shop.dataset.aml": shop_dataset(),
        "datasets/traffic.dataset.aml": TRAFFIC,
        "metric_tree.yml": TREE,
        "golden_queries/shop.yml": GOLDEN,
    }
    for relative, text in {**shop, **(files or {})}.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    shutil.copy(REPO / "templates/ecommerce/semantic" / "metric_tree.schema.json", root)
    return root


def write_marts(base: Path) -> tuple[Path, list[Path]]:
    """Orders in January and March, and in February one worth nothing, served as the
    dev build serves them: a catalog in base/anfra_config of views over Parquet files
    in base/marts, which the views name by path. Returns the catalog and the two
    folders anfra needs."""
    config, parquet_folder = base / "anfra_config", base / "marts"
    config.mkdir()
    parquet_folder.mkdir()
    marts = {
        "daily": (
            "SELECT * FROM (VALUES "
            "(DATE '2026-01-05', 1, 100::DECIMAL(18, 4), 10::DECIMAL(18, 4)), "
            "(DATE '2026-01-20', 1, 50.5, 1.5), (DATE '2026-02-10', 1, 0, 0), "
            "(DATE '2026-03-03', 1, 80, 5.25)) "
            "AS t(day, orders, gross, discounts)"
        ),
        "visits": (
            "SELECT * FROM (VALUES "
            "(DATE '2026-01-05', 10, 1), (DATE '2026-01-20', 5, 1), "
            "(DATE '2026-02-10', 2, 1), (DATE '2026-03-03', 4, 1)) "
            "AS t(day, visits, orders)"
        ),
    }
    catalog = config / f"serve-{uuid.uuid4()}.duckdb"
    with duckdb.connect(str(catalog)) as connection:
        ddl.create_schema(connection, "marts")
        for name, query in marts.items():
            parquet = parquet_folder / f"{name}.parquet"
            connection.sql(query).write_parquet(str(parquet))
            ddl.create_view_over_parquet(connection, "marts", name, parquet)
    # anfra reads them as its image's own user.
    for folder in (config, parquet_folder):
        for path in folder.iterdir():
            path.chmod(0o644)
        folder.chmod(0o755)
    return catalog, [config, parquet_folder]


def run(base: Path, files: dict[str, str] | None = None) -> tuple[list[str], str]:
    root = write_template(base, files)
    return check_semantic(root, lambda: write_marts(base))


@pytest.fixture(name="run")
def real_template(docker_engine: None) -> Callable[..., tuple[list[str], str]]:
    return run


@pytest.fixture(name="main")
def real_entry(docker_engine: None) -> Callable[..., int]:
    return main


def test_a_right_tree_and_right_answers_pass(
    run: Callable[..., tuple[list[str], str]], tmp_path: Path
) -> None:
    assert run(tmp_path) == ([], SUMMARY)


TWO_DATES = {
    "datasets/traffic.dataset.aml": TRAFFIC.replace("[visits]", "[visits, daily]")
}


def test_a_dataset_with_two_date_keys_needs_the_tree_to_name_the_month_dimension(
    tmp_path: Path,
) -> None:
    problems, _ = run(tmp_path, TWO_DATES)

    assert problems == [
        "orders_per_visit = ratio(number_of_orders, number_of_visits): traffic has 2 "
        "date dimensions that are keys; name month_dimension in metric_tree.yml"
    ]


def test_the_trees_month_dimension_settles_a_dataset_with_two_date_keys(
    tmp_path: Path,
) -> None:
    tree = "month_dimension: visits.day\n" + TREE

    result = run(tmp_path, {**TWO_DATES, "metric_tree.yml": tree})

    assert result == ([], SUMMARY)


def test_a_month_dimension_that_is_no_date_key_of_the_dataset_is_named_in_the_problem(
    tmp_path: Path,
) -> None:
    tree = "month_dimension: elsewhere.day\n" + TREE

    [problem], _ = run(tmp_path, {**TWO_DATES, "metric_tree.yml": tree})

    assert problem.endswith(
        "traffic has 2 date dimensions that are keys, and month_dimension "
        "elsewhere.day is not one of them"
    )


def test_a_wrong_edge_fails_with_its_month_and_both_numbers(tmp_path: Path) -> None:
    wrong = TREE.replace("total_discounts, sign: -1", "total_discounts")

    problems, _ = run(tmp_path, {"metric_tree.yml": wrong})

    edge = "total_net_sales = sum(total_gross_sales, total_discounts)"
    assert problems == [
        f"{edge}: 2026-01-01: total_net_sales is 139.0000, its children give 162.0000",
        f"{edge}: 2026-03-01: total_net_sales is 74.7500, its children give 85.2500",
    ]


def test_a_wrong_golden_answer_fails_unless_within_its_tolerance(
    tmp_path: Path,
) -> None:
    wrong = GOLDEN.replace('"139.0000"', '"139.5000"')

    problems, _ = run(tmp_path / "exact", {"golden_queries/shop.yml": wrong})

    assert problems == [
        'golden_queries/shop.yml: "What did the shop sell, net, each month?": '
        "row 1: expected ['2026-01-01', '139.5000'], "
        "got ['2026-01-01T00:00:00Z', '139.0000']"
    ]
    near = wrong.replace("  expected:\n", "  tolerance: 0.5\n  expected:\n", 1)
    assert run(tmp_path / "near", {"golden_queries/shop.yml": near})[0] == []


def test_a_golden_answer_with_the_wrong_number_of_rows_fails(tmp_path: Path) -> None:
    short = GOLDEN.replace('    - ["2026-02-01", "0.0000"]\n', "")

    problems, _ = run(tmp_path, {"golden_queries/shop.yml": short})

    assert problems == [
        'golden_queries/shop.yml: "What did the shop sell, net, each month?": '
        "expected 2 rows, got 3"
    ]


NET = "total_gross_sales - total_discounts"
DISCOUNT_RATE = "safe_divide(total_discounts, total_gross_sales)"
MONTHS = ["2026-01-01", "2026-02-01", "2026-03-01"]


@pytest.mark.parametrize(
    ("parent", "definition", "off", "wrong_in"),
    [
        ("total_net_sales", NET, "0.005", []),
        ("total_net_sales", NET, "0.02", MONTHS),
        ("discount_rate", DISCOUNT_RATE, "0.0000005", []),
        # February has no rate: nothing sold.
        ("discount_rate", DISCOUNT_RATE, "0.000002", [MONTHS[0], MONTHS[2]]),
    ],
)
def test_a_parent_is_right_to_a_cent_for_money_and_a_millionth_for_a_rate(
    tmp_path: Path, parent: str, definition: str, off: str, wrong_in: list[str]
) -> None:
    metrics = METRICS.replace(f"| {definition} |", f"| {definition} + {off} |")
    files = {"datasets/shop.dataset.aml": shop_dataset(metrics)}

    problems, _ = run(tmp_path, {**files, "golden_queries/shop.yml": "[]"})

    assert [p.split(": ")[1] for p in problems] == wrong_in
    assert all(p.startswith(f"{parent} = ") for p in problems)


def test_a_ratio_that_answers_zero_on_a_zero_divisor_is_skipped_and_counted(
    tmp_path: Path,
) -> None:
    metrics = METRICS.replace(DISCOUNT_RATE, f"coalesce({DISCOUNT_RATE}, 0)")

    result = run(tmp_path, {"datasets/shop.dataset.aml": shop_dataset(metrics)})

    assert result == ([], SUMMARY)


@pytest.mark.parametrize(
    "children", ["[{metric: a}]", "[{metric: a}, {metric: b}, {metric: c}]"]
)
def test_a_ratio_has_two_children_and_no_more_or_fewer(
    tmp_path: Path, children: str
) -> None:
    root = write_template(tmp_path)
    tree = (
        f"roots: [a]\nedges: [{{parent: a, operator: ratio, children: {children}}}]\n"
    )
    (root / "metric_tree.yml").write_text(tree)

    _, [problem] = read_tree(root)

    assert problem.startswith("metric_tree.yml: $.edges[0].children: ")


def test_a_tree_the_schema_refuses_is_reported_before_any_query(
    tmp_path: Path,
) -> None:
    [problem], summary = run(tmp_path, {"metric_tree.yml": TREE.replace("sum", "add")})

    assert problem.startswith("metric_tree.yml: $.edges[0].operator: 'add' is not")
    assert summary == "stopped before the queries"


def test_a_tree_that_does_not_hold_together_is_reported_before_any_query(
    tmp_path: Path,
) -> None:
    broken = """\
roots: [total_gross_sales]
edges:
  - {parent: total_gross_sales, operator: influences, children: [{metric: nope}]}
  - {parent: total_discounts, operator: influences, children: [{metric: discount_rate}]}
  - {parent: discount_rate, operator: influences, children: [{metric: total_discounts}]}
"""

    problems, _ = run(tmp_path, {"metric_tree.yml": broken})

    assert [p.split(": ", 1)[-1] for p in problems] == [
        "nope is no metric of the template",
        "a cycle runs through or below discount_rate, total_discounts",
        "average_order_value is a driver and no root leads to it",
        "number_of_orders is a driver and no root leads to it",
        "total_net_sales is a north star and no root of the tree",
    ]


def test_mb_check_builds_the_dev_data_then_proves_the_template(
    main: Callable[..., int], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    database, mounts = write_marts(tmp_path)
    script = DEV_SCRIPT.format(database=database, mounts="\\n".join(map(str, mounts)))
    root = write_template(tmp_path, {"scripts/dev_anfra.py": script})

    assert main([str(root / "metric_tree.yml")]) == 0
    assert capsys.readouterr().out == f"shop: {SUMMARY}\n"
    # Its own folder, never the dev one a running preview serves.
    built = (root / "scripts/built").read_text()
    assert built == str(tmp_path.resolve() / ".metrics_book/state/template-check/shop")


def test_the_dev_script_builds_into_another_state_folder_and_no_other(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script = load_dev_script()
    monkeypatch.setattr(script, "STATE", tmp_path / "state/dev/semantic")
    state = tmp_path / "state/template-check/ecommerce"
    run = publish_and_serve(state)

    assert script.main(["database", "--state", str(state)]) == 0
    served = state.resolve() / "build/marts" / run / ".serve/serve.duckdb"
    assert capsys.readouterr().out.strip() == str(served)
    assert script.main(["mounts", "--state", str(state)]) == 0
    folders = [state.resolve() / "anfra_config", state.resolve() / "build/marts"]
    assert capsys.readouterr().out.splitlines() == list(map(str, folders))
    for outside in (tmp_path / "state", script.CHECKOUT / "templates"):
        for command in ("build", "database", "mounts"):
            assert script.main([command, "--state", str(outside)]) == 2


@pytest.mark.parametrize(
    ("stderr", "said"),
    [
        (
            "---\nerror:\n  message: Table orders\n    not found\n",
            "Table orders not found",
        ),
        ("Error: IO Error: Cannot open database\n", "IO Error: Cannot open database"),
        ("---\nerror: [unclosed\n", "error: [unclosed"),
        ("---\na: 1\n---\nb: 2\n", "a: 1"),
        ("", "anfra said nothing"),
    ],
)
def test_an_anfra_reply_becomes_one_line_even_when_it_is_not_one_yaml_document(
    stderr: str, said: str
) -> None:
    assert query_error(stderr) == said


@pytest.fixture(name="check_semantic")
def parquet_reader(docker_engine: None) -> Callable[..., tuple[list[str], str]]:
    return check_semantic


@pytest.mark.parametrize(
    ("mounted", "said"),
    [
        # Keep real: the successful proofs do not parse anfra error YAML.
        ("anfra_config", 'IO Error: No files found that match the pattern "'),
        ("marts", 'IO Error: Cannot open database "'),
    ],
)
def test_a_check_that_mounts_only_one_of_the_two_folders_fails_every_query(
    check_semantic: Callable[..., tuple[list[str], str]],
    tmp_path: Path,
    mounted: str,
    said: str,
) -> None:
    root = write_template(tmp_path)
    catalog, folders = write_marts(tmp_path)
    only = [folder for folder in folders if folder.name == mounted]

    problems, _ = check_semantic(root, lambda: (catalog, only))

    assert len(problems) == 6
    assert all(said in problem for problem in problems), problems


def test_a_template_with_no_tree_and_no_golden_queries_is_not_built(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = write_template(tmp_path)
    (root / "metric_tree.yml").unlink()
    (root / "golden_queries/shop.yml").unlink()

    assert main([str(root / "models/daily.model.aml")]) == 0
    assert capsys.readouterr().out == "shop: nothing to run\n"


def load_dev_script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("dev_anfra", DEV_ANFRA)
    assert spec and spec.loader
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    return script


def test_the_dev_build_serves_sales_plan_and_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    script = load_dev_script()
    state = testkit.semantic()
    monkeypatch.setattr(script, "STATE", state)
    monkeypatch.setattr(script, "BUILD", state / "build")
    monkeypatch.setattr(script, "MARTS", state / "build/marts")
    monkeypatch.setattr(script, "ANFRA_CONFIG", state / "anfra_config")

    with duckdb.connect(str(script.served_file()), read_only=True) as connection:
        assert connection.execute(
            "SELECT count(*) FROM marts.fct_orders_base__orders "
            "WHERE NOT is_cancelled_order"
        ).fetchone() == (8152,)
        assert connection.execute(
            "SELECT count(*) > 0 FROM marts.fct_planning_base__daily_targets"
        ).fetchone() == (True,)
        assert connection.execute(
            "SELECT count(*) > 0 FROM marts.fct_web_analytics_base__daily_sessions"
        ).fetchone() == (True,)


def publish_and_serve(base: Path) -> str:
    """What the dev script's build does once dbt has written its marts: publish the
    run, then prepare serving for anfra into base/anfra_config. Returns the run."""
    run = str(uuid.uuid4())
    marts = base / "build/marts"
    marts.mkdir(parents=True)
    # dbt writes a mart as a table of the lake beside the build file (format 4).
    folder = lake.folder_of(base / "build/build.duckdb")
    lake.prepare(folder)
    with lake.connect(folder) as connection:
        connection.execute("create table lake.marts.daily as select 7 as orders")
    lake.maintain(folder)
    mart = {
        "resource_type": "model",
        "package_name": "shop",
        "alias": "daily",
        "fqn": ["shop", "marts", "daily"],
        "config": {"materialized": "table"},
        "columns": {"orders": {"name": "orders", "data_type": "bigint"}},
    }
    manifest = {"metadata": {"project_name": "shop"}, "nodes": {"daily": mart}}
    (base / "build/manifest.json").write_text(json.dumps(manifest))
    warehouse = DuckdbWarehouse(
        build_path=base / "build/build.duckdb",
        marts=marts,
        anfra_config=base / "anfra_config",
    )
    warehouse.publish(run, export_models=(), manifest=manifest)
    warehouse.prepare_serving(base / "build/manifest.json", base / "anfra_config")
    return run


def test_the_dev_script_names_the_file_the_manifest_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script = load_dev_script()
    monkeypatch.setattr(script, "ANFRA_CONFIG", tmp_path / "anfra_config")
    run = publish_and_serve(tmp_path)

    assert script.main(["database"]) == 0

    named = capsys.readouterr().out.strip()
    assert named == str(
        tmp_path.resolve() / "build/marts" / run / ".serve/serve.duckdb"
    )
    manifest = yaml.safe_load((tmp_path / "anfra_config/data_sources.yml").read_text())
    assert manifest["data_sources"]["serve"]["connection"]["path"] == (
        f"{named}?access_mode=read_only&disabled_optimizers=statistics_propagation"
    )
    with duckdb.connect(named, read_only=True) as connection:
        assert connection.execute("SELECT orders FROM marts.daily").fetchall() == [(7,)]


@pytest.mark.parametrize("command", ["database", "mounts"])
def test_the_dev_script_without_a_build_says_to_build_first(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    command: str,
) -> None:
    script = load_dev_script()
    monkeypatch.setattr(script, "ANFRA_CONFIG", tmp_path / "anfra_config")

    assert script.main([command]) == 1

    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == "no dev build yet: run dev_anfra.py build first\n"


def serve_in(
    base: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[ModuleType, dict[str, Path]]:
    """The dev script pointed at base, and a build published there."""
    script = load_dev_script()
    monkeypatch.setattr(script, "ANFRA_CONFIG", base / "anfra_config")
    monkeypatch.setattr(script, "MARTS", base / "build/marts")
    publish_and_serve(base)
    return script, {"config": base / "anfra_config", "marts": base / "build/marts"}


def test_the_dev_script_prints_the_folders_of_the_manifest_and_of_what_it_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script, folders = serve_in(tmp_path, monkeypatch)

    assert script.main(["mounts"]) == 0

    assert capsys.readouterr().out.splitlines() == [
        str(folders["config"]),
        str(folders["marts"]),
    ]
    assert script.served_file().is_relative_to(folders["marts"].resolve())
    # The views that answer when the tables cannot name the marts by the same path.
    (catalog,) = folders["config"].glob("serve-*.duckdb")
    with duckdb.connect(str(catalog), read_only=True) as connection:
        [(view,)] = connection.execute(
            "SELECT sql FROM duckdb_views() WHERE view_name = 'daily'"
        ).fetchall()
    assert str(folders["marts"].resolve()) in view


def test_the_dev_script_runs_anfra_with_each_folder_it_prints_as_mounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    script, _ = serve_in(tmp_path, monkeypatch)
    commands: list[list[str]] = []

    def record(command: list[str], check: bool) -> CompletedProcess[str]:
        commands.append(command)
        return CompletedProcess(command, 0)

    monkeypatch.setattr(script, "subprocess", SimpleNamespace(run=record))
    script.main(["mounts"])
    printed = capsys.readouterr().out.splitlines()

    assert script.main(["anfra", "status"]) == 0

    [command] = commands
    volumes = [command[n + 1] for n, word in enumerate(command) if word == "--volume"]
    assert volumes[1:] == [f"{folder}:{folder}:ro" for folder in printed]


def test_a_tree_with_a_key_twice_is_refused_naming_the_file(tmp_path: Path) -> None:
    root = write_template(tmp_path, {"metric_tree.yml": TREE + "roots: []\n"})

    tree, problems = read_tree(root)

    assert tree is None
    assert problems[0].startswith("metric_tree.yml: line ")
