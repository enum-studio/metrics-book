"""The lineage step on a project whose mart is incremental: the SQL a later run
builds reads the mart's own table, and the rows it keeps are an earlier run's
(docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1)."""

import shutil
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
from jobs_support import Runs, served_net_sales, set_net_sales
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner.cli import execute
from metrics_book_runner.warehouses import Warehouse

PIPELINE = Path(__file__).parent / "fixtures" / "pipelines" / "fixture_orders"
COLUMN = "dbt_column:fct_orders.net_sales_excl_vat_eur"
TAGS = "tags:\n" + "".join(
    f"""\
  {name}:
    description: Test values.
    applies_when: A column holds them.
    examples: [example]
    mask: deny
    aggregates: deny
"""
    for name in ("pii", "salary", "health")
)
# Guarded as a project does whose later-run SQL dbt compile must not render.
MART = """\
{{{{ config(materialized="incremental", unique_key="order_id",
    incremental_strategy="delete+insert", on_schema_change="append_new_columns",
    full_refresh={refresh}) }}}}
select order_id, net_sales_excl_vat_eur from {{{{ ref("stg_orders") }}}}
{{% if is_incremental() and flags.WHICH != "compile" %}}
where order_id not in (select order_id from {{{{ this }}}})
{{% endif %}}
"""
STAGING = """\
version: 2
models:
  - name: stg_orders
    columns:
      - {name: order_id, meta: {policy_tags: [pii]}}
      - {name: net_sales_excl_vat_eur}
"""


@pytest.fixture
def chained(
    job_project: Project, built_runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> Project:
    """The project with a pipeline for chain's load to run first."""
    shutil.copytree(PIPELINE, job_project.root / "pipelines" / "fixture_orders")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    built_runs.connection.execute("select pg_advisory_unlock_all()")
    return job_project


def declare(project: Project, sales: str, refresh: str = "none") -> None:
    """order_id carries pii end to end, and the mart's net sales `sales`."""
    models = project.root / "transform" / "models"
    (project.root / "access").mkdir(exist_ok=True)
    (project.root / "access" / "policy_tags.yml").write_text(TAGS)
    (models / "marts" / "fct_orders.sql").write_text(MART.format(refresh=refresh))
    (models / "staging" / "staging.yml").write_text(STAGING)
    (models / "marts" / "marts.yml").write_text(
        "version: 2\nmodels:\n  - name: fct_orders\n"
        # Without a contract, SQL that reads is_incremental() names no column.
        "    config: {contract: {enforced: true}}\n    columns:\n"
        "      - {name: order_id, data_type: text, meta: {policy_tags: [pii]}}\n"
        "      - name: net_sales_excl_vat_eur\n"
        f"        data_type: numeric(18, 4)\n        meta: {sales}\n"
    )


def read_by_a_page(database: Database) -> None:
    """The catalog of a project with a page that reads the mart's net sales."""
    with psycopg.connect(database.url("postgres"), autocommit=True) as owner:
        for id, kind in (
            ("dimension:orders.net_sales", "dimension"),
            ("report:sales", "report"),
        ):
            owner.execute(
                "insert into catalog_node (id, kind, layer, name) "
                "values (%s, %s, 'semantic', %s) on conflict do nothing",
                (id, kind, id),
            )
        for child, parent, edge in (
            ("dimension:orders.net_sales", COLUMN, "reads"),
            ("report:sales", "dimension:orders.net_sales", "uses"),
        ):
            owner.execute(
                "insert into catalog_edge (child_id, parent_id, level, edge_type) "
                "values (%s, %s, 'column', %s) on conflict do nothing",
                (child, parent, edge),
            )


def chain(project: Project, **arguments: object) -> str:
    outcome = execute(project, "chain", trigger="manual", arguments=arguments)
    assert outcome.status == "passed", outcome.error
    return outcome.run_id


def flagged(runs: Runs, run_id: str) -> dict[str, list[str]]:
    rows = runs.connection.execute(
        "select node_id, tags from policy_tag_lineage_flag where run_id = %s",
        (run_id,),
    ).fetchall()
    return {str(id): list(tags) for id, tags in rows}


CLEAR = "{declassify: {pii: A sum}}"


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_later_run_of_an_incremental_mart_locks_only_what_its_rows_may_hold(
    chained: Project, runs: Runs, warehouse: Warehouse
) -> None:
    declare(chained, CLEAR)
    first = chain(chained, full_refresh=True)
    second = chain(chained)
    # 15 December 2026: the second run locked every column with every tag.
    assert flagged(runs, first) == flagged(runs, second) == {}
    assert served_net_sales(warehouse) == [Decimal(1), Decimal(1)]

    # A tag a build declared stays on the rows it left, whatever the YAML says
    # later, a declassify included, until a rebuild drops them.
    declare(chained, "{policy_tags: [salary], declassify: {pii: A sum}}")
    flagged_above = flagged(runs, chain(chained))
    assert COLUMN not in flagged_above
    for meta in (CLEAR, "{declassify: {pii: A sum, salary: Hashed now}}"):
        declare(chained, meta)
        left = flagged(runs, chain(chained))
        assert left[COLUMN] == ["salary"]
        assert all("health" not in tags for tags in left.values())
    assert COLUMN not in flagged(runs, chain(chained, full_refresh=True))
    assert COLUMN not in flagged(runs, chain(chained))


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_run_that_would_lock_a_column_a_page_reads_is_not_published(
    chained: Project, runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    declare(chained, "{}")
    mart = chained.root / "transform" / "models" / "marts" / "fct_orders.sql"
    sql = (
        "select order_id, {} as net_sales_excl_vat_eur from {{{{ ref('stg_orders') }}}}"
    )
    mart.write_text(sql.format("net_sales_excl_vat_eur"))
    served = chain(chained)
    assert COLUMN not in flagged(runs, served)
    read_by_a_page(database)
    # The column now holds what order_id does, and nothing says so.
    mart.write_text(sql.format("length(order_id)::numeric(18, 4)"))
    held = execute(chained, "chain", trigger="manual", arguments={})
    assert held.status == "failed"
    for part in (
        "policy_tags.new_locks_held",
        "fct_orders.net_sales_excl_vat_eur",
        "1 page",
        f"run {served} still serves",
    ):
        assert part in str(held.error)
    assert warehouse.current_run() == served
    assert flagged(runs, held.run_id)[COLUMN] == ["pii"]

    declared = chained.root / "transform" / "models" / "marts" / "marts.yml"
    declared.write_text(declared.read_text().replace("meta: {}", f"meta: {CLEAR}"))
    fixed = chain(chained)
    assert warehouse.current_run() == fixed
    assert COLUMN not in flagged(runs, fixed)


# Later runs read the model's own table and still take every row, so a bad
# value reaches the mart's test.
KEEPS_ROWS = """\
{{{{ config(materialized="incremental", unique_key="order_id",
    incremental_strategy="delete+insert", on_schema_change="append_new_columns") }}}}
{select}
{{% if is_incremental() %}}
where (select count(*) from {{{{ this }}}}) >= 0
{{% endif %}}
"""


# Its first build reads a table it does not depend on, its later runs do not.
BACKFILLED = """\
{{ config(materialized="incremental", on_schema_change="append_new_columns") }}
{% if is_incremental() %}
select cast('new' as text) as note where (select count(*) from {{ this }}) < 0
{% else %}
select cast(table_name as text) as note from information_schema.tables
{% endif %}
"""


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_the_commit_that_fixes_a_failed_build_locks_only_what_that_build_left(
    chained: Project, runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    models = chained.root / "transform" / "models" / "staging"

    def commit(letter: str, sales: str, meta: str = CLEAR) -> None:
        monkeypatch.setenv("GIT_SHA", letter * 40)
        set_net_sales(chained, sales)
        (models / "staging.yml").write_text(
            "version: 2\nmodels:\n  - name: stg_orders\n"
            "    config: {contract: {enforced: true}}\n    columns:\n"
            "      - {name: order_id, data_type: text, meta: {policy_tags: [pii]}}\n"
            "      - name: net_sales_excl_vat_eur\n"
            f"        data_type: numeric(18, 4)\n        meta: {meta}\n"
        )

    def fail(**arguments: object) -> None:
        """dbt writes the models, then a test on net sales fails."""
        outcome = execute(chained, "chain", trigger="manual", arguments=arguments)
        assert outcome.error == "StepFailed: step dbt build exited with code 1"

    declare(chained, CLEAR)
    # The staging table outlives the run that built it, published or not.
    sales = 'cast({{ var("fixture_net_sales") }} as numeric(18, 4))'
    (models / "stg_orders.sql").write_text(
        KEEPS_ROWS.format(
            select=f"select 'o1' as order_id, {sales} as net_sales_excl_vat_eur"
        )
    )
    (models.parent / "marts" / "fct_orders.sql").write_text(
        KEEPS_ROWS.format(
            select="select order_id, net_sales_excl_vat_eur "
            'from {{ ref("stg_orders") }}'
        )
    )
    commit("a", "1")
    assert flagged(runs, chain(chained, full_refresh=True)) == {}

    # dbt skips the mart above a staging model whose test fails.
    (chained.root / "transform" / "tests" / "assert_stg_orders.sql").write_text(
        'select * from {{ ref("stg_orders") }} where net_sales_excl_vat_eur < -5'
    )
    commit("b", "-9")
    fail()
    commit("c", "2")
    # 15 December 2026: every column of both models locked, for salary and health.
    assert flagged(runs, chain(chained)) == {}

    # What the failed build did declare stays on its rows, whatever the fix says.
    commit("d", "-1", "{policy_tags: [salary], declassify: {pii: A sum}}")
    fail()
    commit("e", "3")
    left = flagged(runs, chain(chained))
    assert left["dbt_column:stg_orders.net_sales_excl_vat_eur"] == ["salary"]
    assert all(tags == ["salary"] for tags in left.values())

    # What a first build read outside its dependencies may hold every tag.
    # Compiled again after the failure, the model shows only its later SQL.
    (models / "stg_notes.sql").write_text(BACKFILLED)
    (models / "stg_notes.yml").write_text(
        "version: 2\nmodels:\n  - name: stg_notes\n"
        "    config: {contract: {enforced: true}}\n"
        "    columns: [{name: note, data_type: text}]\n"
    )
    commit("f", "-1")
    fail(full_refresh=True)
    commit("0", "4")
    left = flagged(runs, chain(chained))
    assert left["dbt_column:stg_notes.note"] == ["health", "pii", "salary"]
    assert "dbt_column:stg_orders.net_sales_excl_vat_eur" not in left
