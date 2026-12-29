"""The lineage step on a project whose mart is incremental: the SQL a later run
builds reads the mart's own table, and the rows it keeps are an earlier run's
(docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1)."""

import shutil
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
from jobs_support import Runs, served_net_sales, set_net_sales, steps
from testkit.postgres import Database

from metrics_book.project import Project
from metrics_book_runner import records
from metrics_book_runner.cli import execute
from metrics_book_runner.jobs import chain as chain_job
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


# What a chain does once its run serves. It writes no record that a later run's check
# reads (KEPT_BUILDS, KEPT_TAGS), only the catalog that says which pages read a column.
AFTER_PUBLISH = ("catalog", "prune")


@pytest.fixture
def cataloged(
    job_project: Project, built_runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> Project:
    """The project with a pipeline whose rows are loaded. No model reads them."""
    shutil.copytree(PIPELINE, job_project.root / "pipelines" / "fixture_orders")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    built_runs.connection.execute("select pg_advisory_unlock_all()")
    loaded = execute(job_project, "load", trigger="manual", arguments={})
    assert loaded.status == "passed", loaded.error
    return job_project


@pytest.fixture
def chained(cataloged: Project, monkeypatch: pytest.MonkeyPatch) -> Project:
    """The same, for tests of what a run locks and serves: their chains end at
    publish. No project here has a page, so no run is held for one. Whole chains whose
    columns are locked are in incremental_chain_security_test.py."""
    kept = tuple(name for name in chain_job.JOBS if name not in AFTER_PUBLISH)
    assert kept[-1] == "publish"
    monkeypatch.setattr(chain_job, "JOBS", kept)
    return cataloged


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
    """A chain that passes, on the rows the fixture loaded unless it says otherwise."""
    arguments = {"skip_load": True, **arguments}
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
    cataloged: Project, runs: Runs, warehouse: Warehouse, database: Database
) -> None:
    declare(cataloged, "{}")
    mart = cataloged.root / "transform" / "models" / "marts" / "fct_orders.sql"
    sql = (
        "select order_id, {} as net_sales_excl_vat_eur from {{{{ ref('stg_orders') }}}}"
    )
    mart.write_text(sql.format("net_sales_excl_vat_eur"))
    served = chain(cataloged)
    assert COLUMN not in flagged(runs, served)
    read_by_a_page(database)
    # The column now holds what order_id does, and nothing says so.
    mart.write_text(sql.format("length(order_id)::numeric(18, 4)"))
    held = execute(cataloged, "chain", trigger="manual", arguments={})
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

    declared = cataloged.root / "transform" / "models" / "marts" / "marts.yml"
    declared.write_text(declared.read_text().replace("meta: {}", f"meta: {CLEAR}"))
    fixed = chain(cataloged)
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


ORDER_ID, STAGED_ID = "dbt_column:fct_orders.order_id", "dbt_column:stg_orders.order_id"
RAW_STAGING = "select 'o1' as order_id, cast(1 as numeric(18, 4)) as {sales}"
HASHED = ("order_id,", "md5(order_id) as order_id,")


class Files:
    """A staging model and a mart over it, as one commit after another has them."""

    def __init__(self, project: Project, monkeypatch: pytest.MonkeyPatch) -> None:
        self.models = project.root / "transform" / "models"
        self.monkeypatch, self.commits = monkeypatch, 0
        (project.root / "access").mkdir(exist_ok=True)
        (project.root / "access" / "policy_tags.yml").write_text(TAGS)

    def commit(self, staging: str, mart: str, staged_meta: str, mart_meta: str) -> None:
        self.commits += 1
        self.monkeypatch.setenv("GIT_SHA", f"{self.commits:040x}")
        for layer, name, sql, meta in (
            ("staging", "stg_orders", staging, staged_meta),
            ("marts", "fct_orders", mart, mart_meta),
        ):
            (self.models / layer / f"{name}.sql").write_text(sql)
            (self.models / layer / f"{name}.yml").write_text(
                f"version: 2\nmodels:\n  - name: {name}\n"
                "    config: {contract: {enforced: true}}\n    columns:\n"
                f"      - {{name: order_id, data_type: text, meta: {meta}}}\n"
                "      - {name: net_sales_excl_vat_eur, data_type: 'numeric(18, 4)'}\n"
            )


@pytest.fixture
def files(chained: Project, monkeypatch: pytest.MonkeyPatch) -> Files:
    return Files(chained, monkeypatch)


PII, HASHED_META = "{policy_tags: [pii]}", "{declassify: {pii: Hashed}}"
STAGING_SQL = RAW_STAGING.format(sales="net_sales_excl_vat_eur")
MART_SQL = 'select order_id, net_sales_excl_vat_eur from {{ ref("stg_orders") }}'


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_mart_no_run_has_rebuilt_keeps_its_earlier_tags(
    chained: Project, files: Files, runs: Runs, warehouse: Warehouse
) -> None:
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    assert flagged(runs, chain(chained)) == {}
    # A mart that did not change comes out as before, whatever was left out.
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    nothing = {"select": "state:modified,stg_orders"}
    for left_out in (nothing, {"exclude": "fct_orders"}, {"select": "fct_orders"}):
        assert flagged(runs, chain(chained, **left_out)) == {}, left_out

    assert flagged(runs, chain(chained)) == {}
    files.commit(STAGING_SQL, MART_SQL.replace(*HASHED), PII, HASHED_META)
    # Each run records the new files' word for the mart, which the next must not
    # take for the mart's own.
    for left_out in (nothing, {"exclude": "fct_orders"}, {"select": "stg_orders"}):
        run = chain(chained, **left_out)
        assert warehouse.current_run() == run
        assert flagged(runs, run) == {ORDER_ID: ["pii"]}, left_out

    hashed = chain(chained, select="fct_orders")
    assert flagged(runs, hashed) == {}
    assert flagged(runs, chain(chained, exclude="fct_orders")) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_state_selection_gets_the_same_tag_answer_as_a_named_one(
    chained: Project, files: Files, runs: Runs, warehouse: Warehouse
) -> None:
    changed = {"select": "state:modified+"}

    def state_chain() -> str:
        """It loads, for such a chain compares the project once more before that."""
        return chain(chained, **changed, skip_load=False)

    def built(run: str) -> list[str]:
        return sorted(s.name for s in steps(run) if s.kind == "dbt_model")

    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    assert flagged(runs, chain(chained)) == {}
    # Only what the files say of the column changed, which dbt builds nothing for:
    # the mart's rows still hold the raw id.
    files.commit(STAGING_SQL, MART_SQL, PII, HASHED_META)
    run = state_chain()
    assert (built(run), warehouse.current_run()) == ([], run)
    assert flagged(runs, run) == {ORDER_ID: ["pii"]}
    assert flagged(runs, chain(chained, select="stg_orders")) == {ORDER_ID: ["pii"]}

    # A transform that builds nothing leaves no record of its own to the next
    # commit, and left every row alone.
    alone = execute(chained, "transform", trigger="manual", arguments=changed)
    assert (alone.status, built(alone.run_id)) == ("passed", []), alone.error

    # The changed mart alone is built, as by its name.
    files.commit(STAGING_SQL, MART_SQL.replace(*HASHED), PII, HASHED_META)
    run = state_chain()
    assert built(run) == ["model.runner_fixture.fct_orders"]
    assert flagged(runs, run) == {}
    assert flagged(runs, chain(chained, select="fct_orders")) == {}

    # It reads the staging table an earlier commit built, whatever this one says.
    files.commit(STAGING_SQL, MART_SQL, "{}", "{}")
    both = {STAGED_ID: ["pii"], ORDER_ID: ["pii"]}
    run = state_chain()
    assert built(run) == ["model.runner_fixture.fct_orders"]
    assert flagged(runs, run) == both
    assert flagged(runs, chain(chained, select="fct_orders")) == both


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_mart_a_rollback_brought_back_keeps_the_tags_of_that_build(
    chained: Project, files: Files, runs: Runs, warehouse: Warehouse
) -> None:
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    raw = chain(chained)
    files.commit(STAGING_SQL, MART_SQL.replace(*HASHED), PII, HASHED_META)
    hashed = chain(chained)
    assert flagged(runs, hashed) == {}
    outcome = execute(
        chained, "rollback", trigger="manual", arguments={"expected_run_id": hashed}
    )
    assert outcome.status == "passed", outcome.error
    assert warehouse.current_run() == raw
    assert flagged(runs, chain(chained, exclude="fct_orders")) == {ORDER_ID: ["pii"]}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("kind", ["table", "view", "incremental"])
def test_a_rebuilt_mart_takes_the_tags_of_an_upstream_model_that_was_not(
    chained: Project, files: Files, runs: Runs, warehouse: Warehouse, kind: str
) -> None:
    both = {STAGED_ID: ["pii"], ORDER_ID: ["pii"]}

    def ids(run: str) -> dict[str, list[str]]:
        return {id: tags for id, tags in flagged(runs, run).items() if id in both}

    # dbt asks an incremental model under a contract what to do with a new column.
    config = f'materialized="{kind}", on_schema_change="append_new_columns"'
    raw = f"{{{{ config({config}) }}}}\n{STAGING_SQL}"
    if kind == "incremental":
        raw += '\n{% if is_incremental() and flags.WHICH != "compile" %}'
        raw += "\nwhere (select count(*) from {{ this }})"
        raw += " < 0\n{% endif %}"
    files.commit(raw, MART_SQL, PII, PII)
    assert ids(chain(chained, full_refresh=True)) == {}

    # The staging model hashes the id now, and no file names a tag any more.
    hashed = raw.replace("'o1' as", "md5('o1') as")
    if kind == "view":
        # Its SQL as it was: the mart may be built alone, and takes the tag.
        files.commit(raw, MART_SQL, "{}", "{}")
        assert ids(chain(chained, select="fct_orders")) == both
        # Its SQL changed: the mart would read the old one, so nothing is built.
        files.commit(hashed, MART_SQL, "{}", "{}")
        served = warehouse.current_run()
        refused = execute(
            chained, "chain", trigger="manual", arguments={"select": "fct_orders"}
        )
        assert refused.status == "failed"
        assert "partial_build_view_skipped: stg_orders" in str(refused.error)
        assert "dbt_model" not in {step.kind for step in steps(refused.run_id)}
        assert warehouse.current_run() == served
    else:
        files.commit(hashed, MART_SQL, "{}", "{}")
        assert ids(chain(chained, select="fct_orders")) == both
    if kind == "incremental":
        # Built again, it still keeps the rows.
        assert ids(chain(chained, select="stg_orders")) == both
        assert ids(chain(chained, full_refresh=True)) == {}
        return
    # The mart now holds what it read from the old table.
    assert ids(chain(chained, select="stg_orders")) == {ORDER_ID: ["pii"]}
    assert ids(chain(chained, select="stg_orders+")) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_mart_kept_after_a_failed_build_keeps_its_earlier_tags(
    chained: Project, files: Files, runs: Runs
) -> None:
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    assert flagged(runs, chain(chained)) == {}
    # The mart is written, then its test fails: the served one stays.
    negative = MART_SQL.replace(*HASHED).replace(
        ", net_sales_excl_vat_eur",
        ", -net_sales_excl_vat_eur as net_sales_excl_vat_eur",
    )
    files.commit(STAGING_SQL, negative, PII, HASHED_META)
    failed = execute(chained, "chain", trigger="manual", arguments={})
    assert failed.error == "StepFailed: step dbt build exited with code 1"
    files.commit(STAGING_SQL, MART_SQL.replace(*HASHED), PII, HASHED_META)
    assert flagged(runs, chain(chained, exclude="fct_orders")) == {ORDER_ID: ["pii"]}
    assert flagged(runs, chain(chained)) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_build_stopped_halfway_locks_no_mart_that_was_left_alone(
    chained: Project, files: Files, runs: Runs
) -> None:
    """It may have written the staging table from any files. The served mart is
    what its own last build left, and no run has read that table into it since."""
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    assert flagged(runs, chain(chained)) == {}
    stopped = records.start_run(
        runs.connection, job="chain", trigger="manual", git_sha="f" * 40
    )
    records.finish_run(
        runs.connection,
        stopped,
        "failed",
        records.STOPPED_MID_RUN,
        release_locks=False,
    )
    files.commit(STAGING_SQL, MART_SQL, PII, PII)
    neither = chain(chained, exclude="stg_orders fct_orders")
    assert flagged(runs, neither) == {
        STAGED_ID: ["health", "salary"],
        "dbt_column:stg_orders.net_sales_excl_vat_eur": ["health", "pii", "salary"],
    }
    # A mart that is built reads the table.
    above = flagged(runs, chain(chained, select="fct_orders"))
    assert above[ORDER_ID] == ["health", "salary"]
    assert flagged(runs, chain(chained)) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_lock_on_a_mart_that_was_left_out_holds_until_it_is_built(
    chained: Project, files: Files, runs: Runs
) -> None:
    """The tag comes after the mart's build, and the declassify after the lock."""
    files.commit(STAGING_SQL, MART_SQL, "{}", "{}")
    assert flagged(runs, chain(chained)) == {}
    files.commit(STAGING_SQL, MART_SQL, PII, "{}")
    locked = flagged(runs, chain(chained, select="stg_orders"))
    assert locked == {ORDER_ID: ["pii"]}
    files.commit(STAGING_SQL, MART_SQL.replace(*HASHED), PII, HASHED_META)
    assert flagged(runs, chain(chained, select="stg_orders")) == locked
    assert flagged(runs, chain(chained, select="fct_orders")) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_lock_on_an_incremental_mart_holds_until_it_is_built_from_nothing(
    chained: Project, files: Files, runs: Runs
) -> None:
    """A build on top of the old rows leaves them as they are."""
    mart = (
        '{{ config(materialized="incremental", on_schema_change="append_new_columns")'
        " }}\n" + MART_SQL + "\n{% if is_incremental() %}"
        "\nwhere (select count(*) from {{ this }}) >= 0\n{% endif %}"
    )
    files.commit(STAGING_SQL, mart, "{}", "{}")
    assert flagged(runs, chain(chained, full_refresh=True)) == {}
    files.commit(STAGING_SQL, mart, PII, "{}")
    assert flagged(runs, chain(chained, select="stg_orders"))[ORDER_ID] == ["pii"]
    files.commit(STAGING_SQL, mart.replace(*HASHED), PII, HASHED_META)
    for built in ("stg_orders", "fct_orders"):
        assert flagged(runs, chain(chained, select=built))[ORDER_ID] == ["pii"], built
    assert ORDER_ID not in flagged(runs, chain(chained, full_refresh=True))


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("parent_built", [False, True])
def test_a_table_a_failed_selection_wrote_may_hold_any_tag(
    chained: Project, files: Files, runs: Runs, parent_built: bool
) -> None:
    """The failed run of this commit read the staging table an earlier one built."""
    between = files.models / "staging" / "int_orders"
    between.with_suffix(".yml").write_text(
        "version: 2\nmodels:\n  - name: int_orders\n"
        "    config: {contract: {enforced: true}}\n    columns:\n"
        "      - {name: order_id, data_type: text}\n"
        "      - {name: net_sales_excl_vat_eur, data_type: 'numeric(18, 4)'}\n"
    )
    mart = MART_SQL.replace("stg_orders", "int_orders")
    between.with_suffix(".sql").write_text(
        MART_SQL.replace("order_id,", "cast('none' as text) as order_id,")
    )
    files.commit(STAGING_SQL, mart, PII, "{}")
    assert flagged(runs, chain(chained)) == {}

    between.with_suffix(".sql").write_text(MART_SQL)
    hashed = STAGING_SQL.replace("'o1' as", "md5('o1') as")
    negative = mart.replace(
        ", net_sales_excl_vat_eur",
        ", -net_sales_excl_vat_eur as net_sales_excl_vat_eur",
    )
    files.commit(hashed, negative, HASHED_META, "{}")
    failed = execute(
        chained, "chain", trigger="manual", arguments={"select": "int_orders+"}
    )
    assert failed.error == "StepFailed: step dbt build exited with code 1"
    # The same commit again: only the rows that failed the mart's test are gone.
    (files.models / "marts" / "fct_orders.sql").write_text(mart)
    if parent_built:
        chain(chained, select="stg_orders")
    assert "pii" in flagged(runs, chain(chained, select="fct_orders"))[ORDER_ID]
    assert flagged(runs, chain(chained, select="stg_orders+")) == {}


# Another branch once its own table is there, which only the SQL that ran shows.
LOOKS_FOR_ITSELF = """\
select {{ day }}
{% if adapter.get_relation(this.database, this.schema, this.identifier) is none %}
order_id
{% else %}
cast(null as varchar)
{% endif %} as contact
from {{ ref("stg_orders") }}
"""
BY_YEAR = """\
{{ config(materialized="incremental", incremental_strategy="microbatch",
    event_time="day", begin="2026-01-01", batch_size="year") }}
"""
DAY = "date '2026-12-21' as day,"


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
@pytest.mark.parametrize("why", ["a microbatch model beside it", "a selection", "own"])
def test_a_mart_is_judged_on_the_sql_that_ran_though_dbt_compiles_again(
    chained: Project, runs: Runs, why: str
) -> None:
    declare(chained, CLEAR)
    marts = chained.root / "transform/models/marts"
    chosen = {"select": "fct_first stg_orders"} if why == "a selection" else {}
    looks = LOOKS_FOR_ITSELF.replace("{{ day }}", DAY)
    if why == "own":
        # dbt keeps none of the SQL it ran for it, so the check locks what it may hold.
        (marts / "fct_first.sql").write_text(BY_YEAR + looks)
    else:
        (marts / "fct_first.sql").write_text(
            '{{ config(materialized="table") }}\n' + looks
        )
    if why == "a microbatch model beside it":
        (marts / "fct_by_year.sql").write_text(
            BY_YEAR + f"select {DAY} 1 as one from {{{{ ref('stg_orders') }}}}"
        )
    # No served run has this mart, so its first build finds no table.
    flags = flagged(runs, chain(chained, **chosen))
    # An undeclared column of SQL nobody has takes every tag there is.
    every = ["health", "pii", "salary"]
    expected = every if why == "own" else ["pii"]
    assert flags["dbt_column:fct_first.contact"] == expected
    assert not any(id.startswith("dbt_column:fct_by_year.") for id in flags)
