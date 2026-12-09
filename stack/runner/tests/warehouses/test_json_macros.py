"""The JSON macros every project gets (transform/macros/json_values.sql, which
mb init writes), on data dlt loads with max_table_nesting=0: lists and objects
land as JSON columns, and dbt unpacks them the same way on each warehouse."""

import json
import os
import uuid
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
import pytest
import yaml
from lake_support import prepare
from testkit.dbt import run_dbt

from metrics_book.assets import ASSETS
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.postgres import PostgresWarehouse

ORDERS = [
    {
        "order_id": "o1",
        "shipping_address": {"country_code": "DK", "lines": {"city": "Aarhus"}},
        "tags": ["sale", "gift"],
        "discount_codes": [
            {"code": "SPRING", "amount": Decimal("1.2500"), "is_stackable": True},
            {
                "code": "VIP",
                "amount": Decimal("12345678901234.1234"),
                "uses": 3,
                "note": None,
            },
        ],
    },
    {
        "order_id": "o2",
        "shipping_address": {"country_code": "SE"},
        "tags": [],
        "discount_codes": [],
    },
    {"order_id": "o3", "shipping_address": None, "tags": None, "discount_codes": None},
]

# The columns dlt loads as JSON, each read by one of the models below.
JSON_COLUMNS = ("shipping_address", "tags", "discount_codes")

MODELS = {
    "discount_codes": """
with
    orders as (select * from raw_shop.orders),
    codes as ({{ unnest_json_array("orders", "discount_codes", ["order_id"]) }})
select
    order_id,
    element_position,
    {{ json_value_text("element", "code") }} as discount_code,
    {{ json_value_text("element", "amount") }} as amount_text,
    cast(
        cast({{ json_value_text("element", "amount") }} as decimal(18, 4))
        as {{ dbt.type_string() }}
    ) as amount_cast,
    cast({{ json_value_text("element", "uses") }} as bigint) as uses,
    {{ json_value_text("element", "is_stackable") }} as is_stackable,
    {{ json_value_text("element", "note") }} as note,
    {{ json_value_text("element", "missing.key") }} as missing
from codes
""",
    "order_tags": """
with
    orders as (select * from raw_shop.orders),
    tags as ({{ unnest_json_array("orders", "tags", ["order_id"]) }})
select order_id, element_position, {{ json_value_text("element") }} as tag
from tags
""",
    "addresses": """
select
    order_id,
    {{ json_value_text("shipping_address", "country_code") }} as country_code,
    {{ json_value_text("shipping_address", "lines.city") }} as city
from raw_shop.orders
""",
}

Warehouse = DuckdbWarehouse | PostgresWarehouse

# The project's own schema and database macros, as the transform fixture of the
# job tests keeps them: dbt attaches the lake the runner prepared and sends only
# models of a marts folder to it (docs/specs/2026-12-09-ducklake-marts.md, D8).
PROJECT_MACROS = (
    Path(__file__).parents[1]
    / "jobs/fixtures/transform/macros/generate_schema_name.sql"
)


def start_build(warehouse: DuckdbWarehouse) -> None:
    """The build file's folder and the prepared lake a real build starts from, in
    their own folders, with the extension folder the autouse fixture sets."""
    warehouse.build_path.parent.mkdir(parents=True)
    prepare(warehouse)


@pytest.fixture(params=["duckdb_warehouse", "postgres_warehouse"])
def warehouse(request: pytest.FixtureRequest) -> Warehouse:
    value: Warehouse = request.getfixturevalue(request.param)
    if isinstance(value, DuckdbWarehouse):
        start_build(value)
    return value


def write_project(
    tmp_path: Path, target: dict[str, object], models: dict[str, str]
) -> Path:
    """A dbt project with the shipped macro file, the models and a profile
    holding target."""
    project = tmp_path / "transform"
    (project / "macros").mkdir(parents=True)
    (project / "models").mkdir()
    (project / "macros/json_values.sql").write_text(
        (ASSETS / "project/json_values.sql").read_text()
    )
    (project / "macros/generate_schema_name.sql").write_text(PROJECT_MACROS.read_text())
    for name, sql in models.items():
        (project / "models" / f"{name}.sql").write_text(sql)
    (project / "dbt_project.yml").write_text(
        yaml.safe_dump(
            {
                "name": "json_macros",
                "version": "1.0.0",
                "config-version": 2,
                "profile": "json_macros",
            }
        )
    )
    profiles = {"json_macros": {"target": "run", "outputs": {"run": target}}}
    (project / "profiles.yml").write_text(yaml.safe_dump(profiles))
    return project


def dbt(warehouse: Warehouse, project: Path, *arguments: str) -> Any:
    return run_dbt(
        *arguments,
        "--project-dir",
        str(project),
        "--profiles-dir",
        str(project),
        environment={
            **os.environ,
            **warehouse.dbt_environment(str(uuid.uuid4())),
        },
        check=False,
    )


def dbt_rows(warehouse: Warehouse, project: Path, model: str) -> list[dict[str, Any]]:
    """The model's rows, by dbt show on the warehouse's own dbt target."""
    completed = dbt(
        warehouse,
        project,
        "--quiet",
        "show",
        "--select",
        model,
        "--output",
        "json",
        "--limit",
        "100",
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    rows: list[dict[str, Any]] = json.loads(completed.stdout)["show"]
    return sorted(
        rows, key=lambda row: (row["order_id"], row.get("element_position", 0))
    )


def test_json_macros_unpack_lists_and_objects_dlt_loads_as_json(
    warehouse: Warehouse, tmp_path: Path
) -> None:
    @dlt.source(name="shop", max_table_nesting=0)
    def shop() -> Any:
        yield dlt.resource(ORDERS, name="orders", primary_key="order_id")

    pipeline = dlt.pipeline(
        pipeline_name="shop",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_shop",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run(shop()).raise_on_failed_jobs()
    # Nothing nested became a child table: each list stayed a JSON column.
    assert pipeline.default_schema.data_table_names() == ["orders"]
    columns = pipeline.default_schema.get_table_columns("orders")
    assert {name: columns[name].get("data_type") for name in JSON_COLUMNS} == (
        dict.fromkeys(JSON_COLUMNS, "json")
    )
    project = write_project(tmp_path, warehouse.dbt_target(), MODELS)

    assert dbt_rows(warehouse, project, "discount_codes") == [
        {
            "order_id": "o1",
            "element_position": 1,
            "discount_code": "SPRING",
            "amount_text": "1.2500",
            "amount_cast": "1.2500",
            "uses": None,
            "is_stackable": "true",
            "note": None,
            "missing": None,
        },
        {
            "order_id": "o1",
            "element_position": 2,
            "discount_code": "VIP",
            "amount_text": "12345678901234.1234",
            "amount_cast": "12345678901234.1234",
            "uses": 3,
            "is_stackable": None,
            "note": None,
            "missing": None,
        },
    ]
    assert dbt_rows(warehouse, project, "order_tags") == [
        {"order_id": "o1", "element_position": 1, "tag": "sale"},
        {"order_id": "o1", "element_position": 2, "tag": "gift"},
    ]
    assert dbt_rows(warehouse, project, "addresses") == [
        {"order_id": "o1", "country_code": "DK", "city": "Aarhus"},
        {"order_id": "o2", "country_code": "SE", "city": None},
        {"order_id": "o3", "country_code": None, "city": None},
    ]


def test_json_value_text_refuses_a_path_it_cannot_read_alike_everywhere(
    duckdb_warehouse: DuckdbWarehouse, tmp_path: Path
) -> None:
    start_build(duckdb_warehouse)
    project = write_project(
        tmp_path,
        duckdb_warehouse.dbt_target(),
        {"quoted": """select {{ json_value_text("'{}'", "a'b") }} as value"""},
    )
    completed = dbt(duckdb_warehouse, project, "compile")
    # dbt exits 2 when a model fails to parse.
    assert completed.returncode == 2, completed.stdout + completed.stderr
    assert "needs plain keys joined by dots" in completed.stdout


@pytest.mark.parametrize(
    "raw_json",
    ['{"code": "SPRING"}', '"SPRING"', "3", "null"],
    ids=["object", "string", "number", "json_null"],
)
def test_unnest_json_array_fails_on_json_that_is_not_an_array(
    warehouse: Warehouse, tmp_path: Path, raw_json: str
) -> None:
    """A SQL null or an empty array gives no rows (o2 and o3 above); JSON that
    is not an array fails the query and names the problem on every warehouse.
    dlt loads a JSON null as a SQL null, so the bad value is written to the
    loaded column the way a source's own JSON would arrive."""

    @dlt.source(name="shop", max_table_nesting=0)
    def shop() -> Any:
        rows = [
            {"order_id": "o1", "discount_codes": [{"code": "A"}]},
            {"order_id": "o2", "discount_codes": []},
        ]
        yield dlt.resource(rows, name="orders", primary_key="order_id")

    pipeline = dlt.pipeline(
        pipeline_name="shop",
        destination=warehouse.dlt_destination(),
        dataset_name="raw_shop",
        pipelines_dir=str(tmp_path / "dlt"),
    )
    pipeline.run(shop()).raise_on_failed_jobs()
    json_type = "jsonb" if isinstance(warehouse, PostgresWarehouse) else "json"
    with pipeline.sql_client() as client:
        client.execute_sql(
            "update raw_shop.orders set discount_codes = "
            f"cast('{raw_json}' as {json_type}) where order_id = 'o2'"
        )
    project = write_project(
        tmp_path, warehouse.dbt_target(), {"codes": MODELS["discount_codes"]}
    )
    completed = dbt(warehouse, project, "--quiet", "show", "--select", "codes")
    output = (completed.stdout + completed.stderr).lower()
    assert completed.returncode != 0, output
    assert "unnest_json_array: " in output, output
    assert "orders.discount_codes holds json " in output, output
    assert ", not an array" in output, output
