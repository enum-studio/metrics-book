"""Whole chains of a project that builds in BigQuery, on real Postgres: what the run
ledger holds after a failed copy, and that no later run takes it for a good one."""

from collections.abc import Iterator
from pathlib import Path

import psycopg
import pytest
from cloud_build_support import LocalCloudBuild, Shop, run_schema
from runner_support import GIT_SHA
from testkit.postgres import Database

from metrics_book.project import WarehouseConfig
from metrics_book_runner import records
from metrics_book_runner.cli import execute
from metrics_book_runner.jobs import records_refresh
from metrics_book_runner.jobs.policy_tag_lineage import FAILED_STEP
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.report import Outcome


@pytest.fixture
def ledger(database: Database) -> Iterator[records.Connection]:
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        yield connection


@pytest.fixture
def shop(
    ledger: records.Connection, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Shop:
    shop = Shop(tmp_path, monkeypatch, ledger)
    monkeypatch.setenv("GIT_SHA", GIT_SHA)
    for name in ("OPENAI_API_KEY", "GEMINI_API_KEY"):
        monkeypatch.delenv(name, raising=False)

    def load(config: WarehouseConfig) -> LocalCloudBuild:
        shop.warehouse = LocalCloudBuild(config, shop.cloud)
        return shop.warehouse

    monkeypatch.setattr("metrics_book_runner.context.load_warehouse", load)
    return shop


def chain(shop: Shop, **arguments: object) -> Outcome:
    return execute(shop.project, "chain", trigger="manual", arguments=arguments)


def statuses(ledger: records.Connection, run_id: str) -> dict[str, str]:
    rows = ledger.execute(
        "select name, status from run_step where run_id = %s order by id", (run_id,)
    ).fetchall()
    return {str(name): str(status) for name, status in rows}


def test_two_chains_and_a_rollback_serve_only_what_was_published(
    shop: Shop, ledger: records.Connection
) -> None:
    shop.cloud.source([(1, "ann")])
    first = chain(shop)
    assert first.status == "passed", first.error
    shop.cloud.source([(2, "bo")])
    second = chain(shop)
    assert second.status == "passed", second.error
    assert shop.served() == [1, 2]
    undone = {"expected_run_id": second.run_id}
    rolled_back = execute(shop.project, "rollback", trigger="manual", arguments=undone)
    assert rolled_back.status == "passed", rolled_back.error
    assert shop.served() == [1]
    shop.cloud.source([(3, "cy")])
    third = chain(shop)
    assert third.status == "passed", third.error
    assert shop.served() == [1, 3]
    assert shop.cloud.copied[-1] == (run_schema(first.run_id), "fct_orders")


def test_a_chain_whose_copy_failed_is_nobodys_good_run(
    shop: Shop, ledger: records.Connection
) -> None:
    shop.cloud.source([(1, "ann")])
    good = chain(shop)
    assert good.status == "passed", good.error
    last_good = ledger.execute(records_refresh.LAST_GOOD).fetchone()
    shop.cloud.source([(9, "wrong")])
    shop.cloud.miscount = 1
    failed = chain(shop)
    assert failed.status == "failed"
    assert "copy.rows_differ" in (failed.error or "")
    steps = statuses(ledger, failed.run_id)
    assert (steps[BUILD_STEP], steps["marts_copy"]) == ("passed", "failed")
    assert steps[FAILED_STEP] == "passed"
    assert "publish" not in steps
    assert (shop.warehouse.current_run(), shop.served()) == (good.run_id, [1])
    # The last good chain is the one before, and the failed run is unproven.
    assert last_good is not None
    assert ledger.execute(records_refresh.LAST_GOOD).fetchone() == last_good
    assert ledger.execute(
        records_refresh.UNPROVEN.format(type="%(type)s", good="%(good)s"),
        {"type": "targets", "good": last_good[0]},
    ).fetchone()
    # Nor can it be published on its own.
    published = execute(shop.project, "publish", trigger="manual", arguments={})
    assert published.status == "failed"
    assert shop.warehouse.current_run() == good.run_id

    shop.cloud.miscount = 0
    shop.cloud.source([(2, "bo")])
    after = chain(shop)
    assert after.status == "passed", after.error
    assert shop.served() == [1, 2]


def test_a_missing_served_table_stops_a_chain_before_it_loads(
    shop: Shop, ledger: records.Connection
) -> None:
    shop.cloud.source([(1, "ann")])
    first = chain(shop)
    assert first.status == "passed", first.error
    (shop.cloud.folder / run_schema(first.run_id) / "fct_orders.arrow").unlink()
    refused = chain(shop)
    assert "build.served_mart_missing" in (refused.error or "")
    assert statuses(ledger, refused.run_id) == {}
    whole = chain(shop, full_refresh=True)
    assert whole.status == "passed", whole.error


TAGS = """\
tags:
  pii:
    description: Personal values.
    applies_when: A column holds them.
    examples: [example]
    mask: deny
    aggregates: deny
"""


def test_a_mart_left_out_keeps_the_tags_of_its_last_build(
    shop: Shop, ledger: records.Connection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Its rows are in another dataset than the one that build wrote."""
    (shop.project.root / "access").mkdir(exist_ok=True)
    (shop.project.root / "access/policy_tags.yml").write_text(TAGS)
    schema = shop.project.root / "transform/models/schema.yml"
    plain = schema.read_text()
    column = "{name: customer, data_type: string"
    assert plain.count(column) == 2

    def tags(**arguments: object) -> dict[str, list[str]]:
        outcome = chain(shop, **arguments)
        assert outcome.status == "passed", outcome.error
        rows = ledger.execute(
            "select node_id, tags from policy_tag_lineage_flag where run_id = %s",
            (outcome.run_id,),
        ).fetchall()
        return {str(id): list(tags) for id, tags in rows}

    schema.write_text(plain.replace(column, column + ", meta: {policy_tags: [pii]}"))
    # The staging view declares nothing, so it takes the tag of what it reads.
    assert tags() == {"dbt_column:stg_orders.customer": ["pii"]}
    # No file names the tag any more, and the mart's rows are what they were.
    schema.write_text(plain)
    monkeypatch.setenv("GIT_SHA", "f" * 40)
    left_out = "dbt_column:dim_customers.customer"
    for _ in range(2):
        assert tags(select="fct_orders")[left_out] == ["pii"]
    # Built from a view that still has the tag, it keeps it. Built with it, it does not.
    assert tags(select="dim_customers")[left_out] == ["pii"]
    assert left_out not in tags(select="stg_orders dim_customers")


def test_the_worker_asks_for_no_run_of_one_record_type(shop: Shop) -> None:
    """Each save would start a billed build."""
    assert not records_refresh.builds_part(shop.fresh())
