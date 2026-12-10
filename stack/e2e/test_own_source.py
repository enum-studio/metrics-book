"""A project's own source survives template removal and builds on both warehouses."""

import json
import shutil
import subprocess
import sys
import uuid
from collections.abc import Iterator
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
import testkit
import yaml
from e2e_support import MB, run
from psycopg.sql import SQL, Identifier
from sqlglot import exp
from templates_support import add_awkward_source, snapshot
from testkit.postgres import PASSWORDS, Database

from metrics_book.dbt_profile import DEV_TARGET, postgres_target, write_profile
from metrics_book.dbt_rules.harness import Harness, dev_harness
from metrics_book.project.warehouse_drops import load_drops
from metrics_book.templates.drops import entry_digest
from metrics_book.templates.fills import FILLS, add_fills, read_fills, render_fills
from metrics_book.templates.lock import DROP_RECORDS

CONTRACT = "stg_orders_base__orders"
FILLER = "stg_orders_base__invented_shop_orders"
FIXTURE = Path(__file__).parent / "fixtures/invented_shop"


def template(root: Path, command: str, *flags: str) -> dict:
    return json.loads(
        run([str(MB), "templates", command, "ecommerce", *flags, "--json"], cwd=root)
    )


def own_source(root: Path) -> None:
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    path = root / FILLS
    path.write_text(
        render_fills(add_fills(read_fills(path.read_text()), {CONTRACT: [FILLER]}))
    )


def check(root: Path) -> dict:
    # semantic_rules is the one check that reads the template lock here: the
    # access and style checks read it only with anonymous.yml or conventions.yml,
    # which this project has neither of. Full-project validation belongs to
    # template_removal.
    result = subprocess.run(
        [str(MB), "check", "--json", "--only", "semantic_rules"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    document = json.loads(result.stdout)
    assert result.returncode == 0, {
        item["name"]: item["output_tail"]
        for item in document["checks"]
        if not item["passed"]
    }
    return document


def test_demo_moves_to_its_own_data(tmp_path: Path) -> None:
    root = testkit.project(
        tmp_path / "project", "acme", template="ecommerce", own_repository=True
    )
    own_source(root)
    template(root, "remove", "--sample-only")
    assert not (root / "pipelines/sample_ecommerce").exists()
    assert (root / "pipelines/invented_shop/__init__.py").is_file()
    drops = root / "warehouse_drops.yml"
    before = drops.read_bytes()
    entries = yaml.safe_load(before)["drops"]
    assert len(entries) == 1
    assert entries[0]["schemas"] == [
        "raw_sample_ecommerce",
        "raw_sample_ecommerce_staging",
    ]
    relations = entries[0]["relations"]
    assert len(relations) == 18
    assert all(
        relation["schema"] == "staging" and "sample_ecommerce" in relation["name"]
        for relation in relations
    )
    template(root, "install")
    assert drops.read_bytes() == before
    assert not (root / "pipelines/sample_ecommerce").exists()
    template(root, "install", "--check")


def test_removing_the_template_after_the_sample_restores_its_files(
    tmp_path: Path,
) -> None:
    root = testkit.project(tmp_path / "project", "acme", own_repository=True)
    before = {
        name: (root / name).read_bytes()
        for name in ("secrets.yml", "transform/packages.yml")
    }
    template(root, "install")
    template(root, "remove", "--sample-only")
    template(root, "remove")
    assert before == {name: (root / name).read_bytes() for name in before}
    assert not (root / FILLS).exists()


def test_a_project_keeps_its_own_source_when_the_template_goes(tmp_path: Path) -> None:
    root = testkit.project(
        tmp_path / "project", "acme", template="ecommerce", own_repository=True
    )
    own_source(root)
    removed = template(root, "remove")
    assert removed["kept_fills"] == [FILLER]
    assert removed["kept_adapter_id_file"] == "transform/macros/adapter_id.sql"
    assert (root / removed["kept_adapter_id_file"]).is_file()
    assert removed["kept_fills_file"]
    assert read_fills((root / FILLS).read_text()) == {CONTRACT: [FILLER]}
    for path in FIXTURE.rglob("*"):
        if path.is_file():
            assert (root / path.relative_to(FIXTURE)).read_bytes() == path.read_bytes()


def test_install_then_remove_restores_every_byte(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "acme", own_repository=True)
    before = snapshot(root)
    template(root, "install")
    template(root, "remove")
    after = snapshot(root)
    after.pop("warehouse_drops.yml")
    lock = yaml.safe_load(after.pop("templates.lock.yml"))
    (entry,) = load_drops(root)
    assert lock == {DROP_RECORDS: {"ecommerce": {entry.id: entry_digest(entry)}}}
    assert after == before


def test_install_then_remove_keep_data_restores_every_byte(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "acme", own_repository=True)
    before = snapshot(root)
    template(root, "install")
    template(root, "remove", "--keep-data")
    assert not (root / "templates.lock.yml").exists()
    assert not (root / "warehouse_drops.yml").exists()
    assert snapshot(root) == before


def test_an_older_project_still_passes(tmp_path: Path) -> None:
    root = testkit.project(
        tmp_path / "project", "acme", template="ecommerce", own_repository=True
    )
    path = root / "templates.lock.yml"
    lock = yaml.safe_load(path.read_text())
    entry = lock["templates"]["ecommerce"]
    fills = [edit for edit in entry["edits"] if edit.startswith("fill:")]
    entry["edits"] = [edit for edit in entry["edits"] if edit not in fills]
    path.write_text(yaml.safe_dump(lock, sort_keys=False))
    original_fills = read_fills((root / FILLS).read_text())
    check(root)
    assert template(root, "install")["written"] == []
    assert set(fills) <= set(
        yaml.safe_load(path.read_text())["templates"]["ecommerce"]["edits"]
    )
    assert read_fills((root / FILLS).read_text()) == original_fills
    check(root)


@pytest.fixture
def build(
    tmp_path: Path, warehouse: str, request: pytest.FixtureRequest
) -> Iterator[Harness]:
    root = testkit.project(
        tmp_path / "project", "acme", template="ecommerce", own_repository=True
    )
    template(root, "remove", "--sample-only", "--keep-data")
    with dev_harness(root / "transform") as base_harness:
        harness = base_harness
        if warehouse == "postgres":
            shared: Database = request.getfixturevalue("testkit_postgres")
            port, server = shared.port, shared.container
            password = PASSWORDS["warehouse"]
            database = f"case_{uuid.uuid4().hex[:12]}"
            run(
                [
                    *("docker", "exec", server, "createdb"),
                    *("--username", "postgres", "--owner", "warehouse", database),
                ]
            )
            request.addfinalizer(
                lambda: run(
                    [
                        "docker",
                        "exec",
                        server,
                        "dropdb",
                        "--username",
                        "postgres",
                        "--force",
                        database,
                    ]
                )
            )
            write_profile(
                harness.state, {**postgres_target(port), "dbname": database}, DEV_TARGET
            )
            harness = replace(
                harness,
                env={
                    **harness.env,
                    "DBT_ENV_SECRET_WAREHOUSE_PASSWORD": password,
                    "WAREHOUSE_DATABASE_URL": f"postgresql://warehouse:{password}@127.0.0.1:{port}/{database}",
                },
            )
        settings = {"duckdb": {"path": str(harness.database)}, "postgres": {}}[
            warehouse
        ]
        stack = root / "stack.yml"
        stack.write_text(
            stack.read_text()
            .replace("type: duckdb", f"type: {warehouse}")
            .replace("settings: {}", "settings: " + json.dumps(settings))
        )
        # The lake sits beside the build file in harness.state, and the runner
        # refuses a marts folder that contains it, so the marts get their own.
        marts = harness.state / "marts"
        marts.mkdir()
        harness = replace(
            harness,
            env={
                **harness.env,
                "MARTS_URI": marts.as_uri(),
                "DLT_DATA_DIR": str(harness.state / "dlt"),
            },
        )
        yield harness


def make_record_tables(harness: Harness) -> None:
    """Make raw_records as the chain's load job does: typed and empty before
    the first budget. A build here runs without the chain, and the template's
    planning models read raw_records.budget as it is."""
    harness.dbt("parse")
    manifest = json.loads((harness.target / "manifest.json").read_text())
    records = {
        key: source
        for key, source in manifest["sources"].items()
        if source["source_name"] == "records"
    }
    assert records, "the template declares no records source"
    url = harness.env.get("WAREHOUSE_DATABASE_URL")
    if url is None:
        harness.create_empty_sources({"sources": records})
        return
    with psycopg.connect(url) as connection:
        for source in records.values():
            schema, table = source["schema"], source["identifier"]
            connection.execute(
                SQL("create schema if not exists {}").format(Identifier(schema))
            )
            columns = SQL(", ").join(
                SQL("{} {}").format(
                    Identifier(name),
                    SQL(
                        exp.DataType.build(column["data_type"], dialect="duckdb").sql(
                            dialect="postgres"
                        )
                    ),
                )
                for name, column in source["columns"].items()
            )
            connection.execute(
                SQL("create table if not exists {} ({})").format(
                    Identifier(schema, table), columns
                )
            )


def dbt_build(harness: Harness) -> None:
    make_record_tables(harness)
    harness.dbt(
        "build", "--select", "path:models", "--exclude", "package:dbt_project_evaluator"
    )


def rows(harness: Harness, query: str) -> list[dict]:
    result = harness.run(
        [
            str(Path(sys.executable).with_name("dbt")),
            "show",
            "--inline",
            query,
            "--output",
            "json",
            "--quiet",
        ],
        what="Read warehouse rows",
    )
    return json.loads(result.stdout)["show"]


def test_empty_contracts_build(build: Harness) -> None:
    dbt_build(build)
    manifest = json.loads((build.target / "manifest.json").read_text())
    assert any(node["name"].startswith("fct_") for node in manifest["nodes"].values())
    result = rows(
        build,
        """
        select {% for node in graph.nodes.values() if node.resource_type == 'model'
        and node.package_name == project_name and node.name.startswith('fct_') %}
        (select count(*) from {{ ref(node.name) }}) + {% endfor %} 0 as row_count
    """,
    )
    assert result == [{"row_count": 0}]


def test_awkward_rows_build_the_same_numbers(build: Harness) -> None:
    add_awkward_source(build.project.parent)
    dbt_build(build)
    sales = rows(
        build,
        "select cast(sum(net_sales_excl_vat_eur) as varchar) as sales "
        "from {{ ref('fct_orders_base__order_lines') }} "
        "where not is_gift_card and not is_cancelled_order",
    )
    spend = rows(
        build,
        "select platform, cast(sum(marketing_spend_excl_vat_eur) as varchar) as spend "
        "from {{ ref('fct_marketing_base__ad_spend') }} group by 1 order by 1",
    )
    assert Decimal(sales[0]["sales"]) == Decimal("228.0000")
    assert [(row["platform"], Decimal(row["spend"])) for row in spend] == [
        ("invented_one", Decimal("12.3400")),
        ("invented_two", Decimal("56.7800")),
    ]


@pytest.mark.parametrize(
    ("entity", "flag", "before", "after"),
    [
        (
            "orders",
            "is_test_order",
            "cast(false as boolean) as is_test_order",
            "cast(null as boolean) as is_test_order",
        ),
        (
            "orders",
            "is_cancelled_order",
            "cast(order_number = 4 as boolean) as is_cancelled_order",
            "cast(null as boolean) as is_cancelled_order",
        ),
        (
            "order_lines",
            "is_gift_card",
            "cast(is_gift_card as boolean) as is_gift_card",
            "cast(null as boolean) as is_gift_card",
        ),
    ],
)
def test_null_filter_flags_fail_on_real_rows(
    build: Harness, entity: str, flag: str, before: str, after: str
) -> None:
    add_awkward_source(build.project.parent)
    filler = (
        build.project
        / "models/orders_base/staging"
        / ("stg_orders_base__awkward_" + entity + ".sql")
    )
    filler.write_text(filler.read_text().replace(before, after))
    contract = "stg_orders_base__" + entity
    result = build.dbt("build", "--select", "+" + contract, check=False)
    assert result.returncode == 1, result.stdout
    results = json.loads((build.target / "run_results.json").read_text())["results"]
    assert any(
        item["unique_id"].startswith("test.")
        and "not_null_" + contract + "_" + flag in item["unique_id"]
        and item["status"] == "fail"
        and item["failures"] > 0
        for item in results
    ), result.stdout


def test_own_pipeline_loads_and_fills_a_contract(build: Harness) -> None:
    root = build.project.parent
    own_source(root)
    build.run(
        [
            sys.executable,
            "-m",
            "pytest",
            str(root / "pipelines/invented_shop/tests"),
            "-q",
        ],
        what="Prove the source declarations and merge behavior",
    )
    for _ in range(2):
        build.run(
            [
                sys.executable,
                "-m",
                "metrics_book_runner.jobs.load",
                "--child",
                "invented_shop",
                "--project-root",
                str(root),
                "--result",
                str(build.state / "load.json"),
            ],
            what="Load invented order headers",
        )
    assert rows(build, "select count(*) as count from raw_invented_shop.orders") == [
        {"count": 2}
    ]
    assert rows(
        build,
        "select numeric_precision, numeric_scale from information_schema.columns "
        "where table_schema = 'raw_invented_shop' and table_name = 'orders' "
        "and column_name = 'total'",
    ) == [{"numeric_precision": 18, "numeric_scale": 4}]
    dbt_build(build)
    totals = rows(
        build,
        "select count(*) as orders, "
        "cast(sum(order_total_incl_vat_eur) as varchar) as total "
        "from {{ ref('fct_orders_base__orders') }}",
    )
    assert totals[0]["orders"] == 2
    assert Decimal(totals[0]["total"]) == Decimal("35.8023")


def test_a_narrow_decimal_is_refused_by_mb_check(build: Harness) -> None:
    add_awkward_source(build.project.parent)
    path = (
        build.project
        / "models/marketing_base/staging"
        / "stg_marketing_base__invented_ads_one_ad_spend.sql"
    )
    path.write_text(
        path.read_text()
        .replace("12.34", "12.345678")
        .replace("decimal(18, 4)", "decimal(18, 2)")
    )
    build.dbt("build", "--select", "stg_marketing_base__invented_ads_one_ad_spend")
    truncated = rows(
        build,
        "select cast(marketing_spend_excl_vat_eur as varchar) as spend "
        "from {{ ref('stg_marketing_base__invented_ads_one_ad_spend') }}",
    )
    assert Decimal(truncated[0]["spend"]) == Decimal("12.35")
    # The build fixture holds this project's dbt packages lock for the whole
    # test, and mb check's SQL checks take that lock too; a copy has its own.
    checked = build.project.parent.parent / "checked"
    shutil.copytree(build.project.parent, checked, symlinks=True)
    result = subprocess.run(
        [str(MB), "check", "--only", "dbt_catalog", "--json"],
        cwd=checked,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1, result.stdout
    checks = json.loads(result.stdout)["checks"]
    failed = [item for item in checks if not item["passed"]]
    assert any(
        "dbt" in item["name"] and "DECIMAL(18,2)" in item["output_tail"]
        for item in failed
    ), failed
