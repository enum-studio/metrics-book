"""The whole stack on examples/ecommerce, once on duckdb and once on postgres.

mb dev up on a copy of the example, a chain run asked for through mbr request,
then what it recorded, what is served, the numbers, publish and rollback, and
the shape of the running stack. Needs Docker; one warehouse takes many minutes.
"""

import json
import os
import subprocess
import time
from collections.abc import Callable, Mapping
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
from e2e_selection import monthly_metric_sample
from e2e_support import MB, E2eStack, JobRun, make_project, run, running_stack

from metrics_book.commands.budgets import budget_item

TEST_WAREHOUSES = {
    "test_records_publish_join_and_orphan_keys": ("duckdb", "postgres"),
    "test_every_service_is_up_and_serve_init_completed": ("duckdb", "postgres"),
    "test_only_the_api_publishes_a_port": ("duckdb",),
    "test_app_query_data_and_warehouse_are_internal": ("duckdb",),
    "test_no_volume_is_mounted_by_both_api_and_jobs": ("duckdb",),
    "test_the_api_answers_empty_before_any_publish": ("duckdb", "postgres"),
    "test_the_chain_run_passes": ("duckdb", "postgres"),
    "test_the_chain_catalog_matches_the_stacks_git_sha": ("duckdb", "postgres"),
    "test_one_dlt_resource_step_per_sample_resource_with_its_wall_time": (
        "duckdb",
        "postgres",
    ),
    "test_one_dbt_model_step_per_model_with_its_wall_time": ("duckdb", "postgres"),
    "test_the_run_is_served_and_every_served_view_reads": ("duckdb", "postgres"),
    "test_anfra_answers_status_and_show_from_the_query_network": ("duckdb", "postgres"),
    "test_total_net_sales_per_month_matches_the_raw_tables_to_the_cent": (
        "duckdb",
        "postgres",
    ),
    "test_connector_search_query_lineage_and_audit": ("duckdb", "postgres"),
    "test_anfra_answers_total_net_sales_per_month_as_the_raw_tables_sum_it": (
        "duckdb",
        "postgres",
    ),
    "test_every_metric_of_every_dataset_answers_by_month_with_a_value": (
        "duckdb",
        "postgres",
    ),
    "test_removing_the_template_leaves_a_project_that_passes_every_check": (
        "duckdb",
        "postgres",
    ),
    "test_a_saved_target_is_served_before_the_next_chain": ("duckdb", "postgres"),
}

CENT = Decimal("0.01")
INTERNAL_NETWORKS = ("app", "query", "data", "warehouse")
# Two years of history: fewer months means the sums compared nothing.
HISTORY_MONTHS = 24
# The month the summary shows through anfra: the last one closed at the time the
# marts design reconciled it. The sample data runs on past it.
REPORTED_MONTH = 202609
# anfra pages its answers; 25 months is one page, and has_more says if not.
QUERY_PAGE_SIZE = 1000
# Every dataset has the Dates model, which the datasets' descriptions name as
# the way to break down by day or month.
DATES_DAY = "dim_ecommerce_high_level__dates.calendar_date"
ORDER_DAY = "fct_orders_base__order_lines.order_created_date"

MONTHLY_METRICS = """
import json, sys, urllib.error, urllib.request
from typing import Any
def call(operation: str, body: dict[str, object]) -> dict[str, Any]:
    request = urllib.request.Request(
        f"http://anfra:7878/api/core.{operation}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            return {"status": response.status, "answer": json.load(response)}
    except urllib.error.HTTPError as error:
        return {"status": error.code, "answer": json.load(error)}
    except (urllib.error.URLError, TimeoutError) as error:
        return {"status": None, "answer": str(error)}
shown = call("show", {})["answer"]["object"]
metrics = {
    dataset["name"]: [m["name"] for m in dataset["metrics"] if not m["hidden"]]
    for dataset in shown["datasets"]
}
if sys.argv[3] != "all":
    metrics = json.loads(sys.argv[3])
responses = []
for dataset, names in metrics.items():
    for metric in names:
        aql = (
            f"explore {{ measures {{ {metric} }} "
            f"dimensions {{ month: {sys.argv[1]} | month() }} }}"
        )
        response = call("query", {
            "dataset": dataset, "query": aql, "page_size": int(sys.argv[2]),
        })
        responses.append([dataset, metric, aql, response])
print(json.dumps({"metrics": metrics, "responses": responses}))
"""

SAMPLE_RESOURCES = """
import json, sys
sys.path.insert(0, "/project/pipelines")
from sample_ecommerce import source
print(json.dumps(sorted(source(scale=0.01, end_date="2026-10-24").resources)))
"""
# The models a run builds: the manifest's, less dbt_project_evaluator's, which
# a run excludes (jobs/transform.py EVALUATOR_PACKAGE) and mb check builds.
MANIFEST_MODELS = """
import json
manifest = json.load(open("/project/transform/target/manifest.json"))
print(json.dumps(sorted(
    node["unique_id"] for node in manifest["nodes"].values()
    if node["resource_type"] == "model"
    and node["package_name"] != "dbt_project_evaluator"
)))
"""
# The file the manifest names, which is the one anfra opens: the marts as tables.
SERVED_CATALOG = """
import yaml
with open("/data/anfra_config/data_sources.yml") as manifest:
    source = yaml.safe_load(manifest)["data_sources"]["serve"]
served_catalog = source["connection"]["path"].split("?")[0]
"""
SERVED_VIEWS = (
    SERVED_CATALOG
    + """
import duckdb, json
with duckdb.connect(served_catalog, read_only=True) as connection:
    views = [name for (name,) in connection.sql(
        "select table_name from information_schema.tables where table_schema = 'marts'"
    ).fetchall()]
    print(json.dumps({
        view: connection.execute(
            "select count(*) from query_table(?)", ["marts." + view]
        ).fetchone()[0]
        for view in views
    }))
"""
)
SERVED_POSTGRES_VIEWS = """
import json, os, psycopg
from psycopg.sql import SQL, Identifier
with psycopg.connect(
    os.environ["WAREHOUSE_READER_DATABASE_URL"],
    options="-c default_transaction_read_only=on",
) as connection:
    names = connection.execute(
        "select viewname from pg_views where schemaname = %s", ("marts",)
    ).fetchall()
    print(json.dumps({
        name: connection.execute(
            SQL("select count(*) from marts.{}").format(Identifier(name))
        ).fetchone()[0]
        for (name,) in names
    }))
"""
DUCKDB_SUMS = (
    SERVED_CATALOG
    + """
import duckdb, json
def sums(path, query):
    with duckdb.connect(path, read_only=True) as connection:
        rows = connection.sql(query).fetchall()
    return {str(month): str(total) for month, total in rows}
print(json.dumps({
    "served": sums(served_catalog, SERVED),
    "raw": sums("/data/build/build.duckdb", RAW),
}))
"""
)

# Total net sales excl VAT per month of the order's UTC day, from the served
# mart and from the raw tables with the exclusions of docs/design/
# ecommerce_marts.md (Reconciliation). Both run on DuckDB and on Postgres.
SERVED_SUMS = """
select
    cast(extract(year from order_created_date) * 100
         + extract(month from order_created_date) as integer) as month,
    sum(net_sales_excl_vat_eur) - sum(refunds_excl_vat_eur) as total
from marts.fct_orders_base__order_lines
where is_sold_item
group by 1
"""
RAW_SUMS = """
with
    orders as (
        select order_id, cast(created_at at time zone 'UTC' as date) as created_date
        from raw_sample_ecommerce.orders
        where not is_test and cancelled_at is null
    ),

    order_lines as (
        select
            order_lines.order_line_id,
            orders.created_date,
            cast(
                (
                    order_lines.quantity * order_lines.unit_price
                    - order_lines.total_discount
                )
                / (1 + order_lines.vat_rate) as decimal(18, 4)
            ) as net_sales_excl_vat_eur
        from raw_sample_ecommerce.order_lines as order_lines
        inner join orders on order_lines.order_id = orders.order_id
        where not order_lines.is_gift_card
    ),

    refund_lines as (REFUND_LINES),

    refunds as (
        select order_line_id, sum(subtotal - total_tax) as refunds_excl_vat_eur
        from refund_lines
        group by 1
    )

select
    cast(extract(year from order_lines.created_date) * 100
         + extract(month from order_lines.created_date) as integer) as month,
    sum(order_lines.net_sales_excl_vat_eur)
    - coalesce(sum(refunds.refunds_excl_vat_eur), 0) as total
from order_lines
left join refunds on order_lines.order_line_id = refunds.order_line_id
group by 1
"""

# Each refund's lines, a JSON list on the refund, in the warehouse's own SQL
# rather than the dbt macros, so the check stays independent of the models.
REFUND_LINES = {
    "duckdb": """
        select
            element ->> '$.order_line_id' as order_line_id,
            cast(element ->> '$.subtotal' as decimal(18, 4)) as subtotal,
            cast(element ->> '$.total_tax' as decimal(18, 4)) as total_tax
        from raw_sample_ecommerce.refunds
        cross join unnest(json_extract(refunds.refund_lines, '$[*]')) as lines(element)
    """,
    "postgres": """
        select
            element ->> 'order_line_id' as order_line_id,
            cast(element ->> 'subtotal' as decimal(18, 4)) as subtotal,
            cast(element ->> 'total_tax' as decimal(18, 4)) as total_tax
        from raw_sample_ecommerce.refunds
        cross join lateral
            jsonb_array_elements(cast(refunds.refund_lines as jsonb)) as lines(element)
    """,
}


def raw_sums(warehouse: str) -> str:
    return RAW_SUMS.replace("REFUND_LINES", REFUND_LINES[warehouse])


PARQUET_SUMS = """
import json, os, tempfile
from pathlib import Path
import duckdb, psycopg, yaml
from metrics_book.project import load_project

with tempfile.TemporaryDirectory(prefix="mb_e2e_parquet_") as temporary:
    with duckdb.connect() as connection:
        if load_project().stack.warehouse.type == "duckdb":
            config = Path.from_uri(os.environ["ANFRA_CONFIG_URI"])
            source = yaml.safe_load((config / "data_sources.yml").read_text())
            connection_path = source["data_sources"]["serve"]["connection"]["path"]
            # The run's tables are <run>/.serve/serve.duckdb, beside its Parquet.
            run = Path(connection_path.split("?")[0]).parents[1]
            assert run.parent == Path.from_uri(os.environ["MARTS_URI"]).resolve()
            # A mart's files in the generation: <mart>/<n>.parquet, as many as
            # the lake held, the rows the tables anfra opens were made from.
            parquet = run / "fct_orders_base__order_lines" / "*.parquet"
        else:
            # Postgres serves views. Preserve their decimal values in a Parquet
            # snapshot so DuckDB, independently of anfra, computes the reference.
            csv = Path(temporary) / "order_lines.csv"
            parquet = Path(temporary) / "order_lines.parquet"
            with psycopg.connect(
                os.environ["WAREHOUSE_READER_DATABASE_URL"],
                options="-c default_transaction_read_only=on",
            ) as postgres, postgres.cursor() as cursor, csv.open("wb") as output:
                with cursor.copy(
                    "copy (select order_created_date, net_sales_excl_vat_eur, "
                    "refunds_excl_vat_eur, is_sold_item "
                    "from marts.fct_orders_base__order_lines) "
                    "to stdout with (format csv, header true)"
                ) as copied:
                    for block in copied:
                        output.write(block)
            connection.read_csv(str(csv), columns={
                "order_created_date": "DATE",
                "net_sales_excl_vat_eur": "DECIMAL(18,4)",
                "refunds_excl_vat_eur": "DECIMAL(18,4)",
                "is_sold_item": "BOOLEAN",
            }).write_parquet(str(parquet))
        rows = connection.execute(
            "select cast(extract(year from order_created_date) * 100 "
            "+ extract(month from order_created_date) as integer) as month, "
            "sum(net_sales_excl_vat_eur) - sum(refunds_excl_vat_eur) "
            "from read_parquet(?, union_by_name = true) "
            "where is_sold_item group by 1",
            [str(parquet)],
        ).fetchall()
        print(json.dumps({str(month): str(total) for month, total in rows}))
"""


def to_the_cent(totals: Mapping[Any, Any]) -> dict[int, Decimal]:
    return {
        int(month): Decimal(str(total)).quantize(CENT)
        for month, total in totals.items()
    }


def monthly_sums(stack: E2eStack) -> tuple[dict[int, Decimal], dict[int, Decimal]]:
    """Total net sales per month from the served marts, and from the raw tables."""
    if stack.warehouse == "duckdb":
        sums = stack.jobs_python(
            f"SERVED = {json.dumps(SERVED_SUMS)}\n"
            f"RAW = {json.dumps(raw_sums('duckdb'))}\n" + DUCKDB_SUMS
        )
        return to_the_cent(sums["served"]), to_the_cent(sums["raw"])
    served = stack.sql("warehouse_reader", "warehouse", SERVED_SUMS)
    raw = stack.sql("warehouse", "warehouse", raw_sums("postgres"))
    return (
        to_the_cent({row["month"]: row["total"] for row in served}),
        to_the_cent({row["month"]: row["total"] for row in raw}),
    )


def metric_by_month(
    stack: E2eStack, dataset: str, metric: str, day: str
) -> tuple[str, dict[str, Any]]:
    """The AQL, and anfra's response to it, for a metric by month of a date."""
    aql = (
        f"explore {{ measures {{ {metric} }} dimensions {{ month: {day} | month() }} }}"
    )
    body = {"dataset": dataset, "query": aql, "page_size": QUERY_PAGE_SIZE}
    return aql, stack.anfra("query", body)


def net_sales_by_month(stack: E2eStack, day: str) -> dict[int, Decimal]:
    """Total net sales per month, as ecommerce_sales answers it by the date day.

    Months are year * 100 + month, as the raw sums have them.
    """
    _, response = metric_by_month(
        stack, "ecommerce_sales", "total_net_sales_excl_vat", day
    )
    answer = response["answer"]
    assert (response["status"], answer.get("has_more")) == (200, False), answer
    return to_the_cent(
        {
            int(month[:4]) * 100 + int(month[5:7]): total
            for month, total in answer["result"]["records"]
        }
    )


def served_views(stack: E2eStack) -> dict[str, int]:
    """Each view anfra reads, with its row count as anfra's login reads it."""
    if stack.warehouse == "duckdb":
        counts: dict[str, int] = stack.jobs_python(SERVED_VIEWS)
        return counts
    postgres_counts: dict[str, int] = stack.jobs_python(SERVED_POSTGRES_VIEWS)
    return postgres_counts


SERVED_ROWS = (
    SERVED_CATALOG
    + """
import duckdb, json, sys
with duckdb.connect(served_catalog, read_only=True) as connection:
    print(json.dumps(connection.execute(sys.argv[1]).fetchall(), default=str))
"""
)


def served_rows(stack: E2eStack, query: str) -> list[list[Any]]:
    """The rows of a query over the served marts, as anfra's login reads them. On
    duckdb the marts are in the lake, which no session of the warehouse opens: the
    served catalog's views are what readers see."""
    if stack.warehouse == "duckdb":
        rows: list[list[Any]] = stack.jobs_python(SERVED_ROWS, query)
        return rows
    return [
        list(row.values()) for row in stack.sql("warehouse_reader", "warehouse", query)
    ]


def volumes_of(stack: E2eStack, service: str) -> set[str]:
    mounts = json.loads(
        run(
            [
                "docker",
                "inspect",
                "--format",
                "{{json .Mounts}}",
                stack.services()[service]["ID"],
            ]
        )
    )
    return {mount["Name"] for mount in mounts if mount["Type"] == "volume"}


def test_every_service_is_up_and_serve_init_completed(stack: E2eStack) -> None:
    states: dict[str, set[tuple[str, str, int]]] = {}
    containers = stack.containers()
    # The api sends queries to as many anfra processes as mb sizing gave the host.
    processes = stack.compose("exec", "-T", "api", "printenv", "ANFRA_PROCESSES")
    assert [c["Service"] for c in containers].count("anfra") == int(processes)
    for container in containers:
        states.setdefault(container["Service"], set()).add(
            (container["State"], container["Health"], container["ExitCode"])
        )
    expected = {
        "api": ("running", "healthy", 0),
        "postgres": ("running", "healthy", 0),
        "anfra": ("running", "healthy", 0),
        "cerbos": ("running", "healthy", 0),
        # The worker has no healthcheck: it answers nothing. Its runs passing
        # below is what says it works.
        "jobs": ("running", "", 0),
        "serve_init": ("exited", "", 0),
        "restore": ("running", "healthy", 0),
        "restore_sandbox": ("running", "healthy", 0),
    }
    if stack.group == "main":
        expected.update(
            dict.fromkeys(
                (
                    "victoriametrics",
                    "vmalert",
                    "alertmanager",
                    "node_exporter",
                    "postgres_exporter",
                ),
                ("running", "healthy", 0),
            )
        )
        expected["gatus"] = ("running", "", 0)
    assert states == {name: {state} for name, state in expected.items()}


def test_only_the_api_publishes_a_port(stack: E2eStack) -> None:
    publishing = {
        container["Service"]
        for container in stack.containers()
        if any(publisher["PublishedPort"] for publisher in container["Publishers"])
    }
    assert publishing == {"api"}


def test_app_query_data_and_warehouse_are_internal(stack: E2eStack) -> None:
    networks = stack.networks()
    internal = {name: networks[name]["Internal"] for name in INTERNAL_NETWORKS}
    assert internal == dict.fromkeys(INTERNAL_NETWORKS, True)


def test_no_volume_is_mounted_by_both_api_and_jobs(stack: E2eStack) -> None:
    jobs = volumes_of(stack, "jobs")
    assert jobs
    assert volumes_of(stack, "api") & jobs == set()


def test_the_api_answers_empty_before_any_publish(stack: E2eStack) -> None:
    catalog = stack.run_job("catalog")
    assert (catalog.status, catalog.error) == ("passed", None)
    with httpx.Client(
        base_url=stack.url, headers={"Origin": stack.url}, timeout=600
    ) as client:
        signed_in = client.post(
            "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
        )
        assert signed_in.status_code == 200
        response = client.post(
            "/api/v1/query",
            json={
                "dataset": "ecommerce_sales",
                "aql": (
                    "explore { measures { total_net_sales_excl_vat } "
                    "dimensions { month: "
                    "dim_ecommerce_high_level__dates.calendar_date | month() } }"
                ),
                "limit": QUERY_PAGE_SIZE,
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"]["records"] == []
        total = client.post(
            "/api/v1/query",
            json={
                "dataset": "ecommerce_sales",
                "aql": "explore { measures { number_of_orders } }",
                "limit": QUERY_PAGE_SIZE,
            },
        )
        assert total.status_code == 200, total.text
        assert total.json()["result"]["records"] == [["0"]]
    if stack.warehouse == "duckdb":
        check = """
import json, os
from pathlib import Path
config = Path.from_uri(os.environ['ANFRA_CONFIG_URI'])
assert not os.path.lexists(config / 'current')
assert not (config / '.unpublished').exists()
print(json.dumps(True))
"""
        assert stack.jobs_python(check) is True


def test_the_chain_run_passes(first_run: JobRun) -> None:
    assert (first_run.status, first_run.error) == ("passed", None)


def test_records_publish_join_and_orphan_keys(
    stack: E2eStack, first_run: JobRun
) -> None:
    assert first_run.status == "passed", first_run.error
    assert stack.warehouse_sql(
        "select _entity_key,note from raw_records.customer_note order by _entity_key"
    ) == [
        ["cus_000001", "Called the customer"],
        ["customer_missing", "Called the customer"],
    ]
    assert served_rows(
        stack,
        "select number_of_notes from marts.dim_customer_notes_high_level__customers "
        "where customer_id='cus_000001'",
    ) == [[1]]
    (step,) = [s for s in stack.steps(first_run.id) if s["name"] == "records_orphans"]
    assert step["status"] == "passed"
    assert step["detail"]["types"]["customer_note"] == {
        "entity": "dim_customers_base__customers.customer_id",
        "count": 1,
        "keys": ["customer_missing"],
    }
    stack.login("dev@metrics-book.test", "record-reader", write=False)
    status, result = stack.cli("orphans", group="records", identity="record-reader")
    assert status == 0, result["refusals"]
    assert result["data"]["types"]["customer_note"] == {
        "count": 1,
        "keys": ["customer_missing"],
    }


def test_the_chain_catalog_matches_the_stacks_git_sha(
    stack: E2eStack, first_run: JobRun
) -> None:
    steps = stack.steps(first_run.id)
    assert ("dbt docs generate", "lineage", "passed") in {
        (step["name"], step["kind"], step["status"]) for step in steps
    }
    (sync,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select status, git_sha from catalog_sync where run_id = %s",
        (first_run.id,),
    )
    sha = stack.jobs_python("import json, os; print(json.dumps(os.environ['GIT_SHA']))")
    assert sync == {"status": "passed", "git_sha": sha}
    assert sha == run(["git", "rev-parse", "HEAD"], cwd=stack.root).strip()
    (usage,) = stack.sql(
        "jobs_rw", "metrics_book", "select count(*) as calls from embedding_usage"
    )
    assert usage["calls"] == 0


def test_one_dlt_resource_step_per_sample_resource_with_its_wall_time(
    stack: E2eStack, first_run: JobRun
) -> None:
    resources = stack.jobs_python(SAMPLE_RESOURCES)
    steps = [s for s in stack.steps(first_run.id) if s["kind"] == "dlt_resource"]
    assert sorted(step["name"] for step in steps) == [
        "records.budget",
        "records.customer_note",
        *(f"sample_ecommerce.{resource}" for resource in resources),
    ]
    assert [step["name"] for step in steps if step["wall_ms"] < 0] == []
    assert sum(step["wall_ms"] for step in steps) > 0


def test_one_dbt_model_step_per_model_with_its_wall_time(
    stack: E2eStack, first_run: JobRun
) -> None:
    models = stack.jobs_python(MANIFEST_MODELS)
    steps = [s for s in stack.steps(first_run.id) if s["kind"] == "dbt_model"]
    assert sorted(step["name"] for step in steps) == models
    assert [step["name"] for step in steps if step["wall_ms"] < 0] == []
    assert sum(step["wall_ms"] for step in steps) > 0


def test_the_run_is_served_and_every_served_view_reads(
    stack: E2eStack, first_run: JobRun
) -> None:
    assert stack.served_run() == first_run.id
    counts = served_views(stack)
    assert counts["fct_orders_base__order_lines"] > 0


def test_anfra_answers_status_and_show_from_the_query_network(
    stack: E2eStack,
) -> None:
    status = stack.anfra("status", {})
    # With no fqn, core.show answers the repo: the semantic layer anfra loaded.
    show = stack.anfra("show", {})
    assert (status["status"], status["answer"]["server"]["state"]) == (200, "healthy")
    assert (show["status"], show["answer"]["object"]["kind"]) == (200, "repo")


def test_total_net_sales_per_month_matches_the_raw_tables_to_the_cent(
    stack: E2eStack, first_run: JobRun, summary: list[str]
) -> None:
    served, raw = monthly_sums(stack)
    # The last month is the current one, so the one before is the last closed.
    closed = sorted(raw)[-2]
    summary.append(
        f"{stack.warehouse:<8} net sales excl VAT, raw: {len(raw)} months, "
        f"{sum(raw.values())} in all, {raw[closed]} in {closed}"
    )
    assert len(raw) > HISTORY_MONTHS
    assert served == raw


def test_connector_search_query_lineage_and_audit(
    stack: E2eStack,
    connector: tuple[httpx.Client, httpx.Client, str],
    summary: list[str],
) -> None:
    admin, service, key_id = connector
    metric = "metric:ecommerce_sales.total_net_sales_excl_vat"
    searched = service.get("/api/v1/search", params={"q": "net sales"})
    assert searched.status_code == 200
    search = searched.json()
    assert search["mode"] == "words"
    assert metric in [anchor["id"] for anchor in search["anchors"][:3]]

    queried = service.post(
        "/api/v1/query",
        json={
            "dataset": "ecommerce_sales",
            "aql": "explore { measures { total_net_sales_excl_vat } "
            "dimensions { month: dim_ecommerce_high_level__dates.calendar_date "
            "| month() } }",
            "limit": QUERY_PAGE_SIZE,
        },
    )
    assert queried.status_code == 200
    answer = queried.json()
    assert answer["has_more"] is False
    actual = to_the_cent(
        {
            int(month[:4]) * 100 + int(month[5:7]): total
            for month, total in answer["result"]["records"]
        }
    )
    expected = to_the_cent(stack.jobs_python(PARQUET_SUMS))
    assert len(expected) > HISTORY_MONTHS
    assert actual == expected
    summary.append(
        f"{stack.warehouse:<8} API net sales: {len(actual)} months, "
        f"{sum(actual.values())} reconciled to Parquet with DuckDB"
    )

    traced = service.get(
        f"/api/v1/lineage/{metric}",
        params={"direction": "up", "level": "column", "depth": 10},
    )
    assert traced.status_code == 200
    lineage = traced.json()
    nodes = [
        member
        for node in lineage["nodes"]
        for member in (node["members"] if node["kind"] == "group" else [node])
    ]
    assert lineage["truncated"] is False
    assert any(
        node["id"].startswith("raw_column:raw_sample_ecommerce.") for node in nodes
    )

    audited = admin.get(
        "/api/v1/admin/audit", params={"principal": "e2e_connector", "limit": 200}
    )
    assert audited.status_code == 200
    events = audited.json()["events"]
    assert len(events) == 4
    assert {
        (event["resource_kind"], event["resource_id"], event["status"])
        for event in events
    } == {
        ("catalog", "search", "words"),
        ("catalog", metric, "ok"),
        ("dataset", "ecommerce_sales", "decided"),
        ("dataset", "ecommerce_sales", "ok"),
    }
    assert all(
        (event["via"], event["principal_kind"], event["client_id"], event["decision"])
        == ("api", "service_account", f"api_key:{key_id}", "allow")
        for event in events
    )
    query_events = [event for event in events if event["action"] == "query"]
    assert len({event["request_id"] for event in query_events}) == 1


def test_anfra_answers_total_net_sales_per_month_as_the_raw_tables_sum_it(
    stack: E2eStack, first_run: JobRun, summary: list[str]
) -> None:
    _, raw = monthly_sums(stack)
    # By the day of the order, and by the Dates model the datasets name for it.
    by_order_day = net_sales_by_month(stack, ORDER_DAY)
    by_dates = net_sales_by_month(stack, DATES_DAY)
    summary.append(
        f"{stack.warehouse:<8} net sales excl VAT, anfra: {len(by_dates)} months, "
        f"{by_dates[REPORTED_MONTH]} in {REPORTED_MONTH}"
    )
    assert len(raw) > HISTORY_MONTHS
    assert (by_order_day, by_dates) == (raw, raw)


def test_every_metric_of_every_dataset_answers_by_month_with_a_value(
    stack: E2eStack, first_run: JobRun, summary: list[str]
) -> None:
    selection = "all"
    if stack.warehouse == "postgres" and os.environ.get("MB_TEST_ROTATION") != "all":
        shown = stack.anfra("show", {})
        assert shown["status"] == 200, shown
        selection = json.dumps(
            monthly_metric_sample(
                {
                    dataset["name"]: [
                        m["name"] for m in dataset["metrics"] if not m["hidden"]
                    ]
                    for dataset in shown["answer"]["object"]["datasets"]
                }
            )
        )
    result = stack.probe(
        MONTHLY_METRICS,
        DATES_DAY,
        str(QUERY_PAGE_SIZE),
        selection,
        network=stack.networks()["query"]["Name"],
    )
    metrics = result["metrics"]
    # A dataset anfra did not load would otherwise be a dataset not tried.
    on_disk = {
        path.name.removesuffix(".dataset.aml")
        for path in (stack.root / "semantic").rglob("*.dataset.aml")
    }
    assert on_disk
    assert set(metrics) == on_disk
    problems = []
    for dataset, metric, aql, response in result["responses"]:
        answer = response["answer"]
        if response["status"] != 200:
            problems.append(f"{dataset}.{metric}: {aql}\n  {answer}")
        elif all(total is None for _, total in answer["result"]["records"]):
            problems.append(f"{dataset}.{metric}: {aql}\n  no month has a value")
    count = sum(map(len, metrics.values()))
    assert count > 0
    assert len(result["responses"]) == count
    summary.append(
        f"{stack.warehouse:<8} metrics answered by month: {count - len(problems)} "
        f"of {count}, in {len(metrics)} datasets"
    )
    assert problems == []


# Measured on the example on a shared test server, 22 December 2026: 133 s
# from save to served, nearly all of it dbt. The bound catches a save that waits
# for the next chain (over 400 s there); lower it as the build gets faster.
SAVED_TARGET_SECONDS = 240
# On a warehouse that builds the whole project the save waits for the chain:
# longer than the worker's quiet time, gap and idle sleep, nothing is asked.
UNASKED_SECONDS = 15
SAVED_TARGET = (
    "select target_value from marts.fct_planning_base__targets "
    "where metric_name = 'total_net_sales_excl_vat' "
    "and period_start_date = '2027-03-01' and dimension_name is null"
)
REFRESHES = (
    "select r.id::text as id, r.status, r.trigger, q.args from job_request q "
    "left join run r on r.id = q.run_id where q.job = 'records_refresh'"
)


def test_a_saved_target_is_served_before_the_next_chain(
    stack: E2eStack,
    first_run: JobRun,
    record_property: Callable[[str, object], None],
) -> None:
    """Last of the shared stack's readers here: its run publishes a generation."""
    assert first_run.status == "passed", first_run.error
    assert served_rows(stack, SAVED_TARGET) == []
    admin = stack.signed_in_client("dev@metrics-book.test")
    item = budget_item("total_net_sales_excl_vat", "2027-03", "123456.78", None, None)
    saved_at = time.monotonic()
    saved = admin.post(
        "/api/v1/actions/set_budget",
        params={"dry_run": "false"},
        json={"items": [item]},
    )
    assert saved.status_code == 200, saved.text
    if stack.warehouse != "duckdb":
        time.sleep(UNASKED_SECONDS)
        assert stack.sql("jobs_rw", "metrics_book", REFRESHES) == []
        assert served_rows(stack, SAVED_TARGET) == []
        return
    # Waits on Postgres, not on reads of the marts: a read is a uid 1000 process
    # in the jobs container, and publish refuses to switch while one is alive.
    # Past the bound it waits on, so a slow run still says where its time went.
    deadline = saved_at + 3 * SAVED_TARGET_SECONDS
    while time.monotonic() < deadline and not stack.sql(
        "jobs_rw",
        "metrics_book",
        "select 1 from job_request where job = 'records_refresh' "
        "and completed_at is not null",
    ):
        time.sleep(0.5)
    rows = served_rows(stack, SAVED_TARGET)
    print(f"a saved target's run ended {time.monotonic() - saved_at:.1f} s after it")
    # From the save's commit to the end of the switch, by the database's clock.
    (timeline,) = stack.sql(
        "migrator",
        "metrics_book",
        "select extract(epoch from q.requested_at - c.changed_at)::float as asked, "
        "extract(epoch from r.started_at - c.changed_at)::float as started, "
        "extract(epoch from p.started_at + p.wall_ms * interval '1 ms' "
        "- c.changed_at)::float as served, r.status, r.error "
        "from record_publish_change c "
        "join job_request q on q.job = 'records_refresh' "
        "join run r on r.id = q.run_id "
        "left join run_step p on p.run_id = r.id and p.kind = 'publish' "
        "where c.type = 'budget' order by q.requested_at limit 1",
    )
    print(f"a saved target: {timeline}")
    seconds = round(timeline["served"] or 3 * SAVED_TARGET_SECONDS, 1)
    record_property("saved_target_served_seconds", seconds)
    refreshes = stack.sql("jobs_rw", "metrics_book", REFRESHES)
    for refresh in refreshes:
        for step in stack.steps(refresh["id"]) if refresh["id"] else ():
            print(
                f"  {step['kind']:<12} {step['name']:<40} {step['wall_ms']:>7} ms "
                f"{step['status']}"
            )
    assert [[Decimal(str(value)) for value in row] for row in rows] == [
        [Decimal("123456.78")]
    ], seconds
    assert seconds < SAVED_TARGET_SECONDS
    (refresh,) = refreshes
    assert (refresh["status"], refresh["trigger"], refresh["args"]) == (
        "passed",
        "schedule",
        {"type": "budget"},
    )
    # It is no chain: no alert rule is checked against its generation.
    assert stack.sql(
        "migrator",
        "metrics_book",
        "select count(*)::int as checks from alert_check where run_id = $1",
        (refresh["id"],),
    ) == [{"checks": 0}]


def test_removing_the_template_leaves_a_project_that_passes_every_check(
    tmp_path: Path,
) -> None:
    """Once, not per warehouse: no warehouse is started for it."""
    root = make_project(tmp_path, "duckdb", name_containers=False)
    removal = json.loads(
        run(
            [
                str(MB),
                "templates",
                "remove",
                "ecommerce",
                "--project",
                str(root),
                "--json",
            ]
        )
    )
    assert removal["removed"]
    from metrics_book.project.pages import load_shell

    assert load_shell(root)["groups"] == []
    for folder in ("pages", "actions", "records", "alerts", "semantic/areas"):
        assert not list((root / folder).rglob("*.yml")), folder
    # One file may stay: the README mb init wrote for the models folder.
    kept = {
        path.relative_to(root / "transform").as_posix()
        for folder in ("models", "tests", "macros")
        for path in (root / "transform" / folder / "templates").rglob("*")
    }
    assert kept == {"models/templates/README.md"}
    # The project's own dbt files stay: mb init wrote them, not the template.
    assert (root / "transform" / "dbt_project.yml").is_file()
    assert (root / "transform" / "macros" / "generate_schema_name.sql").is_file()
    checked = subprocess.run(
        [str(MB), "check", "--all", "--json"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    document = json.loads(checked.stdout)
    failed = {
        c["name"]: c["output_tail"] for c in document["checks"] if not c["passed"]
    }
    assert (checked.returncode, failed) == (0, {})


def test_a_failed_startup_bootstrap_does_not_stop_jobs_or_the_next_publish() -> None:
    from bootstrap_prepare import prepare

    with running_stack(
        "postgres",
        group="bootstrap_failure",
        startup_manifest="not json",
        prepare=prepare,
    ) as stack:
        catalog = stack.run_job("catalog")
        assert (catalog.status, catalog.error) == ("passed", None)
        assert stack.services()["jobs"]["State"] == "running"
        log = stack.compose("logs", "--no-color", "jobs")
        assert log.count("serving_bootstrap_failed") == 1
        with httpx.Client(
            base_url=stack.url, headers={"Origin": stack.url}, timeout=600
        ) as client:
            signed_in = client.post(
                "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
            )
            assert signed_in.status_code == 200
            question = {
                "dataset": "ecommerce_sales",
                "aql": "explore { measures { number_of_orders } }",
                "limit": QUERY_PAGE_SIZE,
            }
            before = client.post("/api/v1/query", json=question)
            assert before.status_code == 400, before.text
            refused = before.json()
            # anfra's own cause, redacted by the api: what went wrong stays,
            # where the marts live does not.
            engine = refused.pop("detail")
            assert engine["code"] == "query_failed", engine
            assert engine["message"].strip(), engine
            assert "/srv/" not in engine["message"], engine
            assert "/var/" not in engine["message"], engine
            assert refused == {
                "error": "engine_query_failed",
                "message": (
                    "The data source failed to run the query; "
                    "the AQL itself was accepted."
                ),
                "field": "dataset",
                "value": None,
                "rule": (
                    "A query runs only against marts the warehouse has built "
                    "and can read."
                ),
                "suggestion": (
                    "Check the warehouse and the dataset's models with "
                    "mb ops doctor --json and mb ops run --json, then retry."
                ),
            }
            chain = stack.run_job("chain")
            assert (chain.status, chain.error) == ("passed", None)
            after = client.post("/api/v1/query", json=question)
            assert after.status_code == 200, after.text
            assert int(after.json()["result"]["records"][0][0]) > 0
        assert (
            stack.compose("logs", "--no-color", "jobs").count(
                "serving_bootstrap_failed"
            )
            == 1
        )
