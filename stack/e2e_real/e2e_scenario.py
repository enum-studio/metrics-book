"""One project's life in BigQuery and on the server that serves it, step by step.

The steps are the same for a real account and for the stand-in of e2e_stand_in. Each
one asserts what must hold and records what is only measured. After every run each
served mart is compared with the run's own dataset, value by value."""

import json
import os
import shutil
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any, Protocol
from uuid import NAMESPACE_URL, uuid4, uuid5

import duckdb
import e2e_feeds
import e2e_project
import pytest
from cloud_build_support import Ledger, Server, run_schema, served_path
from e2e_compare import ROUNDING, Rows, all_equal, close
from google.api_core.exceptions import BadRequest
from preflight import STEPS

from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import Project
from metrics_book_runner.context import JobContext, StepFailed
from metrics_book_runner.feed_read import State
from metrics_book_runner.jobs import copy_raw, load, transform
from metrics_book_runner.jobs.transform import BUILD_STEP
from metrics_book_runner.warehouses import WarehouseRefusal, raw_copy
from metrics_book_runner.warehouses.cloud_build import PREPARE_STEP

SAMPLE_DAY, NEXT_DAY = "2026-10-24", "2026-10-25"
END_DATE = "SOURCES__SAMPLE_ECOMMERCE__END_DATE"
SEED = "SOURCES__SAMPLE_ECOMMERCE__SEED"
MERGED = "fct_e2e__merged"
TYPES = "dim_e2e__types"
# What keeps SQL that names a mart, so every run has to build it.
NAMING = ("int_e2e__merged_by_shop", "e2e_merged_events")
KEPT = "stg_e2e__events_kept"
# Less than the least BigQuery bills for a query of a table.
TOO_FEW_BYTES = 1
# The expiry of step 2: the oldest of the 30 days of events are then past it.
EXPIRY_DAYS = 25
DECOY = "e2e_decoy"
BUILD_FILE = "build/build.duckdb"


def answered(file: Path, sql: str) -> list[tuple[Any, ...]]:
    with duckdb.connect(str(file), read_only=True) as opened:
        opened.execute("set TimeZone = 'UTC'")
        return opened.execute(sql).fetchall()


def table_in(file: Path, schema: str, name: str) -> Rows:
    """Every row of one table of a DuckDB file."""
    columns = answered(
        file,
        "select column_name, data_type from duckdb_columns() where "
        f"schema_name = '{schema}' and table_name = '{name}' order by column_index",
    )
    return Rows(
        tuple(column for column, _ in columns),
        answered(file, f'select * from {schema}."{name}"'),
        frozenset(column for column, kind in columns if kind == "JSON"),
    )


class Cloud(Protocol):
    """The account beside the core (e2e_account.Account)."""

    installation: str

    def datasets(self) -> set[str]: ...
    def tables(self, dataset: str) -> set[str]: ...
    def rows(self, dataset: str, name: str) -> Rows: ...
    def counts(self, dataset: str, name: str) -> dict[str, int]: ...
    def expire(self, dataset: str, name: str, days: int) -> None: ...
    def add_decoy(self, name: str, labels: Mapping[str, str]) -> None: ...
    def somebody_let_in(self, name: str) -> AbstractContextManager[None]: ...
    def measured(self, evidence: dict[str, Any]) -> AbstractContextManager[None]: ...


class Stack(Server):
    """One runner with its own volumes under folder, which the environment names."""

    def __init__(self, folder: Path, project: Project, patch: pytest.MonkeyPatch):
        self.folder, self.project, self.patch = folder, project, patch
        self.ledger: Any = Ledger()
        # A daily limit that is set while dlt loads: only the core's follower of dlt's
        # jobs gives its queries a byte cap. dbt caps its own.
        self.load_limit: int | None = None
        for name, mode in (("marts", 0o755), ("anfra_config", 0o750), ("build", 0o755)):
            (folder / name).mkdir()
            # A Mac gives a new folder its parent's group, and serving needs the
            # worker's own.
            os.chown(folder / name, -1, os.getgid())
            (folder / name).chmod(mode)
        self.enter()

    def enter(self) -> None:
        for name, value in {
            "PROJECT_ROOT": str(self.project.root),
            "MARTS_URI": (self.folder / "marts").as_uri(),
            "ANFRA_CONFIG_URI": (self.folder / "anfra_config").as_uri(),
            "BUILD_ARTIFACTS_URI": (self.folder / "artifacts").as_uri(),
            "BUILD_DISK_FLOOR_BYTES": "0",
        }.items():
            self.patch.setenv(name, value)
        self.patch.setattr(
            "metrics_book_runner.warehouses.duckdb.DEFAULT_BUILD_PATH",
            self.folder / BUILD_FILE,
        )
        self.patch.setattr(load, "write_record_inputs", write_budgets)

    @contextmanager
    def limited(self, limit: int | None) -> Iterator[None]:
        """A daily warehouse limit, under which the core follows each child's jobs."""
        before, self.ledger.policy_limit = self.ledger.policy_limit, limit
        try:
            yield
        finally:
            self.ledger.policy_limit = before

    def chain(self, *, loads: bool = True, **arguments: object) -> JobContext:
        """What a chain does up to publish, in its order. The jobs after it, and the
        lineage before it, keep what they do in the app database."""
        context = self.context(**arguments)
        self.last = context
        context.warehouse.refuse_unreadable_served_generation(context)
        if loads:
            context.args = {}
            with self.limited(self.load_limit):
                load.run(context)
            context.args = arguments
        transform.run(context)
        self.publish(context)
        return context

    def served_tables(self) -> dict[str, Rows]:
        """Every served mart, as anfra's file has it."""
        run = self.warehouse.current_run()
        assert run is not None
        found = {}
        with duckdb.connect(str(served_path(self.serving)), read_only=True) as opened:
            opened.execute("set TimeZone = 'UTC'")
            for mart in self.serving.served_marts(run):
                table = opened.sql(f'select * from marts."{mart}"')
                found[mart] = Rows(tuple(table.columns), table.fetchall())
        return found

    def steps(self, context: JobContext) -> dict[str, float]:
        """Seconds of each step of the run, without dbt's and dlt's own parts."""
        return {
            step["name"]: step["wall_ms"] / 1000
            for step in self.ledger.steps
            if step["run_id"] == context.run_id
            and step["kind"] not in ("dbt_model", "dlt_resource")
        }

    def copied(self, context: JobContext) -> dict[str, Any]:
        """What the run's copy says it read of each mart, and why."""
        if "marts_copy" not in self.step_names(context):
            return {}
        return dict(self.step(context, "marts_copy")["detail"]["marts"])


def write_budgets(
    directory: Path, definitions: Mapping[str, Sequence[Mapping[str, Any]]]
) -> int:
    """Two budget records, in place of the app database's."""
    directory.mkdir()
    made: dict[str, Any] = {
        "entity_key": "budget",
        "author": "someone@example.com",
        "created_at": "2026-01-02T03:04:05+00:00",
        "updated_at": "2026-01-02T03:04:05+00:00",
        "attach_metric": "total_net_sales_excl_vat",
        "period_start": "2026-10-01",
        "period_end": "2026-10-31",
        "grain": "month",
    }
    records = [
        {
            **made,
            # The same in both builds: a target's key is its record's id.
            "id": str(uuid5(NAMESPACE_URL, value)),
            "split_dimension": split and "country",
            "split_value": split,
            "fields": {"value": value, "comment": None},
        }
        for split, value in ((None, "125000.25"), ("DK", "50000.1"))
    ]
    for name in definitions:
        lines = [json.dumps(row) + "\n" for row in records if name == "budget"]
        (directory / f"{name}.jsonl").write_text("".join(lines))
    return len(records)


def build_reference(
    folder: Path, project: Project, patch: pytest.MonkeyPatch
) -> dict[str, Rows]:
    """The same project and sample data built, tested and published on DuckDB."""
    folder.mkdir()
    stack = Stack(folder, project, patch)
    stack.chain()
    return stack.served_tables()


class Scenario:
    def __init__(
        self,
        stack: Stack,
        cloud: Cloud,
        evidence: dict[str, Any],
        *,
        today: date,
        save: Callable[[], None],
        policy_limit: int | None,
        moves: bool,
        only: tuple[str, ...] = (),
    ) -> None:
        self.moves, self.only = moves, only
        self.stack, self.cloud, self.today = stack, cloud, today
        self.evidence, self.save = evidence, save
        self.policy_limit = stack.load_limit = policy_limit
        self.root = stack.project.root
        self.events = e2e_project.first_events(today)
        self.own = {
            path.stem for path in (self.root / "transform").glob("**/e2e/marts/*.sql")
        }
        self.naming = [name for name in NAMING if self.has(name)]

    def has(self, name: str) -> bool:
        return any((self.root / "transform").glob(f"**/{name}.sql"))

    def run(self, reference: Mapping[str, Rows]) -> None:
        steps = (
            lambda found: self.first_run(found, reference),
            self.changed_run,
            self.unchanged_run,
            self.part_of_the_project,
            self.changed_models,
            self.failed_test,
            self.after_a_rollback,
            self.refusals,
            self.kept_views,
            self.prune,
            self.app_feeds,
            # The stand-in's raw data is not in its folder. The runner's own
            # test_raw_copy makes the same move with real dlt and dbt.
            *([self.move_to_duckdb] if self.moves else []),
        )
        named = {
            "first_run" if step.__name__ == "<lambda>" else step.__name__: step
            for step in steps
        }
        if wrong := sorted(set(self.only) - named.keys()):
            raise refuse(
                "e2e_steps",
                "Each name is one step of the run.",
                field=STEPS,
                value=" ".join(wrong)[:200],
                suggestion=f"The steps are {', '.join(named)}.",
            )
        for name, step in named.items():
            if self.only and name not in ("first_run", *self.only):
                continue
            print(f"\ne2e: {name}", flush=True)
            found: dict[str, Any] = {"status": "failed"}
            self.evidence["steps"][name] = found
            try:
                with self.cloud.measured(found):
                    step(found)
                found["status"] = "passed"
            finally:
                self.save()

    # What each run must leave.

    def source_rows(self, run_id: str) -> dict[str, Rows]:
        dataset = run_schema(run_id)
        return {
            name: self.cloud.rows(dataset, name) for name in self.cloud.tables(dataset)
        }

    def check(self, context: JobContext, found: dict[str, Any]) -> dict[str, Rows]:
        """The run is served, and every served mart is its dataset's, by value. Returns
        the dataset's rows."""
        assert self.stack.warehouse.current_run() == context.run_id
        served = self.stack.served_tables()
        source = self.source_rows(context.run_id)
        problems = all_equal(served, source)
        assert not problems, "\n".join(problems)
        assert self.own <= served.keys()
        found["equal_to_bigquery"] = {name: len(served[name].rows) for name in served}
        found["step_seconds"] = self.stack.steps(context)
        copied = self.stack.copied(context)
        found["read"] = {
            name: read for name, read in copied.items() if name in self.own
        }
        found["read_bytes"] = sum(read["bytes"] for read in copied.values())
        return source

    def events_in(self, mart: str) -> dict[int, dict[str, Any]]:
        table = self.stack.served_tables()[mart]
        rows = (dict(zip(table.columns, row, strict=True)) for row in table.rows)
        return {row["event_id"]: row for row in rows}

    def give(self, events: Sequence[e2e_project.Event]) -> None:
        self.events = list(events)
        e2e_project.write_events(self.root, self.events)

    def one_more(self, number: int) -> int:
        """A new event at the source, and its id."""
        self.give(e2e_project.later(self.events, self.today, number))
        return self.events[-1].event_id

    def refused(
        self, *codes: str, loads: bool = False, **arguments: object
    ) -> dict[str, object]:
        """A run refused before dbt builds anything, with nothing served changed."""
        before = self.stack.warehouse.current_run(), self.stack.served_tables()
        with pytest.raises((RefusalError, WarehouseRefusal)) as raised:
            self.stack.chain(loads=loads, **arguments)
        refusal: Any = getattr(raised.value, "refusals", [raised.value])[0]
        assert refusal.code in codes, refusal.code
        assert BUILD_STEP not in self.stack.step_names(self.stack.last)
        assert self.stack.warehouse.current_run() == before[0]
        assert not all_equal(self.stack.served_tables(), before[1])
        return {"code": refusal.code, "value": refusal.value}

    # The steps.

    def first_run(self, found: dict[str, Any], reference: Mapping[str, Rows]) -> None:
        """The main proof: the marts are those the same project has on DuckDB."""
        context = self.stack.chain()
        # Equal to what is served, and it says which columns are documents.
        served = self.check(context, found)
        assert served.keys() == reference.keys()
        problems, exact, rounded = [], [], {}
        for name in sorted(served):
            difference = close(served[name], reference[name])
            problems += [f"{name}: {each}" for each in difference.problems]
            if difference.rounded:
                rounded[name] = difference.rounded
            elif not difference.problems:
                exact.append(name)
        found["equal_to_duckdb"] = exact
        found["equal_but_for_rounding"] = {"reason": ROUNDING, "marts": rounded}
        for name, columns in rounded.items():
            print(
                f"e2e: {name} is not equal to the last decimal: {columns}. {ROUNDING}"
            )
        assert not problems, "\n".join(problems)

    def changed_run(self, found: dict[str, Any]) -> None:
        """Rows added, changed, moved and removed on known days, a day later in the
        shop's own data, and partitions that expired since."""
        served = self.stack.warehouse.current_run()
        assert served is not None
        if "fct_e2e__expiring" in self.own:
            self.cloud.expire(run_schema(served), "fct_e2e__expiring", EXPIRY_DAYS)
        self.give(e2e_project.changed_events(self.events, self.today))
        self.stack.patch.setenv(END_DATE, NEXT_DAY)
        orders = self.stack.served_tables()["fct_orders_base__orders"]
        context = self.stack.chain()
        self.check(context, found)
        now = self.stack.served_tables()["fct_orders_base__orders"]
        assert all_equal({"orders": now}, {"orders": orders}), "no order changed"
        incremental = self.own - {TYPES, "fct_e2e__shops"}
        # Each was read by its partitions, or the record says why not.
        assert incremental <= found["read"].keys()
        for name in incremental:
            read = found["read"][name]
            assert read["read"] == "partitions" or read["reason"], name
        if MERGED in self.own:
            merged = self.events_in(MERGED)
            assert merged[9101]["note"] == "added"
            two_days_ago = e2e_project.on(self.events, self.day(2))
            changed = {e.event_id for e in two_days_ago if e.amount == "0.0001"}
            assert changed
            assert {str(float(merged[id]["amount"])) for id in changed} == {"0.0001"}

    def day(self, before: int) -> date:
        return date.fromordinal(self.today.toordinal() - before)

    def unchanged_run(self, found: dict[str, Any]) -> None:
        """What a night without a change reads and bills."""
        self.check(self.stack.chain(), found)

    def part_of_the_project(self, found: dict[str, Any]) -> None:
        """Only the merged mart is built, with a daily limit set, so that dlt and dbt
        are followed by their jobs. A view of a mart cannot be left out."""
        if self.naming:
            found["refused"] = self.refused(
                "partial_build_view_skipped", select=f"stg_e2e__events {MERGED}"
            )
        before, event = self.stack.served_tables(), self.one_more(1)
        select = " ".join(["stg_e2e__events", MERGED, *self.naming])
        with self.stack.limited(self.policy_limit):
            context = self.stack.chain(select=select)
        self.check(context, found)
        after = self.stack.served_tables()
        assert self.stack.copied(context).keys() == {MERGED}
        assert event in self.events_in(MERGED)
        left = {name: rows for name, rows in before.items() if name != MERGED}
        assert not all_equal({name: after[name] for name in left}, left)
        found["daily_ledger_bytes"] = sum(self.stack.ledger.observed)

    def changed_models(self, found: dict[str, Any]) -> None:
        """state:modified+ finds the one model whose SQL changed."""
        path = next((self.root / "transform").glob(f"**/{TYPES}.sql"))
        path.write_text(path.read_text().replace("2 as row_number", "3 as row_number"))
        select = " ".join(["state:modified+", *self.naming])
        context = self.stack.chain(loads=False, select=select)
        self.check(context, found)
        assert self.stack.copied(context).keys() == {TYPES}
        rows = self.stack.served_tables()[TYPES].rows
        assert sorted(row[0] for row in rows) == [1, 3]

    def failed_test(self, found: dict[str, Any]) -> None:
        """Nothing that is served changes, and the next run is right."""
        before = self.stack.warehouse.current_run(), self.stack.served_tables()
        right = self.events
        wrong = replace(
            e2e_project.later(right, self.today, 2)[-1],
            event_id=9999,
            shop=e2e_project.WRONG_SHOP,
        )
        self.give([*right, wrong])
        select = " ".join(["stg_e2e__events", MERGED, *self.naming])
        with pytest.raises(StepFailed):
            self.stack.chain(select=select)
        failed = self.stack.last
        assert self.stack.step(failed, BUILD_STEP)["status"] == "failed"
        assert "marts_copy" not in self.stack.step_names(failed)
        assert self.stack.warehouse.current_run() == before[0]
        assert not all_equal(self.stack.served_tables(), before[1])
        # The row did reach BigQuery, in the failed run's own dataset.
        left = self.cloud.rows(run_schema(failed.run_id), MERGED)
        assert 9999 in {row[left.columns.index("event_id")] for row in left.rows}

        self.events = right
        event = self.one_more(3)
        context = self.stack.chain(select=select)
        self.check(context, found)
        assert self.started_from(context) == before[0]
        events = self.events_in(MERGED)
        assert event in events and 9999 not in events
        assert run_schema(failed.run_id) not in self.cloud.datasets()

    def started_from(self, context: JobContext) -> object:
        return self.stack.step(context, PREPARE_STEP)["detail"]["served_run"]

    def after_a_rollback(self, found: dict[str, Any]) -> None:
        """The next run adds to what is served again, not to what was rolled back."""
        datasets = self.cloud.datasets()
        only_newest = max(event for event in self.events_in(MERGED) if event < 9999)
        target = self.stack.roll_back()
        assert self.stack.warehouse.current_run() == target
        problems = all_equal(self.stack.served_tables(), self.source_rows(target))
        assert not problems, "\n".join(problems)
        assert only_newest not in self.events_in(MERGED)
        assert self.cloud.datasets() == datasets
        # The rolled-back row leaves the source too: only its mart could bring it back.
        self.events = [each for each in self.events if each.event_id != only_newest]
        event = self.one_more(4)
        select = " ".join(["stg_e2e__events", MERGED, *self.naming])
        context = self.stack.chain(select=select)
        self.check(context, found)
        assert self.started_from(context) == target
        events = self.events_in(MERGED)
        assert event in events and only_newest not in events

    def refusals(self, found: dict[str, Any]) -> None:
        """BigQuery refuses a query over its byte cap, and the core a dataset that
        somebody else was let into."""
        run = self.stack.warehouse.current_run()
        assert run is not None
        driver = self.stack.warehouse.build._driver()
        query = f"select count(distinct shop) from `{run_schema(run)}`.`{MERGED}`"
        with pytest.raises(BadRequest, match=r"(?i)bytes billed"):
            driver.query(query, most_bytes=TOO_FEW_BYTES)
        with self.cloud.somebody_let_in("staging"):
            found["let_in"] = self.refused(
                "publish_foreign_marts", select=" ".join([MERGED, *self.naming])
            )

    def kept_views(self, found: dict[str, Any]) -> None:
        """What BigQuery does with a materialized view whose base view dbt replaces is
        measured: each of the two runs is recorded, and may fail."""
        for path in e2e_project.LATER.rglob("*.sql"):
            target = self.root / path.relative_to(e2e_project.LATER)
            target.write_text(path.read_text())
        select = " ".join(["stg_e2e__events", KEPT, *self.naming])
        for number, attempt in enumerate(("made", "after_its_view_was_replaced"), 5):
            self.one_more(number)
            try:
                context = self.stack.chain(select=select)
            except StepFailed:
                found[attempt] = "dbt failed; its message is in the output above"
                break
            self.check(context, found)
            shops = Counter(event.shop for event in self.events)
            right = self.cloud.counts("staging", KEPT) == dict(shops)
            found[attempt] = f"built, and its rows are {'right' if right else 'old'}"
        self.stack.warehouse = self.stack.fresh()

    def prune(self, found: dict[str, Any]) -> None:
        """Drops the datasets of runs that are neither served nor kept, and no other."""
        stranger = str(uuid4())
        foreign = run_schema(stranger)
        self.cloud.add_decoy(DECOY, {})
        self.cloud.add_decoy(
            foreign,
            {
                "mb_run": "true",
                "mb_run_id": stranger,
                "mb_installation": str(uuid4()),
            },
        )
        warehouse = self.stack.context().warehouse
        before = self.cloud.datasets()
        planned = warehouse.prune_published(dry_run=True)
        assert self.cloud.datasets() == before
        pruned = warehouse.prune_published()
        after = self.cloud.datasets()
        current, kept = warehouse.serve.served_generations()
        runs = {name for name in before if name.startswith("marts__")} - {foreign}
        staying = {run_schema(run) for run in {current, *kept}}
        assert before - after == runs - staying
        assert before - after, "there was nothing to drop"
        assert before - after <= {*planned.orphans} and planned == pruned
        assert {DECOY, foreign, "staging", *staying} <= after
        found["dropped"], found["left"] = len(before - after), len(after)

    # What an app sends.

    def app_feeds(self, found: dict[str, Any]) -> None:
        """A feed's whole table, its changes, a quiet hour, changes that follow from
        another state, and a whole table again. Each goes to a DuckDB file too, and
        both tables must hold what the app holds."""
        folder = self.stack.folder.parent / "feeds"
        folder.mkdir()
        root = folder / "project"
        shutil.copytree(self.root, root, symlinks=True)
        settings = {"path": str(folder / BUILD_FILE)}
        project = e2e_project.on_duckdb(root, settings)
        local = Stack(folder, project, self.stack.patch)
        orders = e2e_feeds.Orders()
        found["loads"] = {}

        def both(name: str, bases: Sequence[State | None]) -> list[State]:
            # Each store goes on from the state of its own last load.
            answers, states = [], []
            for stack, base in zip((local, self.stack), bases, strict=True):
                stack.enter()
                with stack.limited(stack.load_limit):
                    fetched, answer = e2e_feeds.load_feed(stack, orders, base)
                answers.append((answer["lost"], answer["changed"]))
                states.append(fetched.state)
            assert answers[0] == answers[1]
            found["loads"][name] = {
                "whole": fetched.whole,
                "rows": fetched.rows,
                "deleted": fetched.deleted,
                "lost": answers[0][0],
            }
            return states

        def same(expected: Rows) -> None:
            held = {
                "duckdb": table_in(folder / BUILD_FILE, e2e_feeds.DATASET, "orders"),
                "the cloud": self.cloud.rows(e2e_feeds.DATASET, "orders"),
            }
            for place, table in held.items():
                problems = all_equal(
                    {place: e2e_feeds.feed_rows(table)}, {place: expected}
                )
                assert not problems, "\n".join(problems)

        orders.save(*(e2e_feeds.order(number) for number in range(300)))
        first = both("whole", (None, None))
        same(orders.rows())

        # Changed twice, new, new and gone again, gone, and gone without ever being
        # there for the warehouse.
        orders.save(*(e2e_feeds.order(n, supplier="New") for n in range(40)))
        orders.save(*(e2e_feeds.order(n, total=None) for n in range(20, 60)))
        orders.save(*(e2e_feeds.order(n) for n in range(300, 330)))
        orders.delete(*(f"o-{number}" for number in (*range(100, 125), 329)))
        second = both("changes", first)
        after_changes = orders.rows()
        same(after_changes)

        both("quiet", second)
        same(after_changes)

        # Changes since a load that is no longer the last one: nothing may be merged.
        orders.delete("o-0")
        both("from another state", first)
        assert found["loads"]["from another state"]["lost"] == ["orders"]
        same(after_changes)

        # The app forgot what it deleted, so only a whole table takes that out.
        forgetful = e2e_feeds.Orders()
        forgetful.save(*[row for row in orders.held.values() if row][50:])
        orders = forgetful
        both("whole again", (None, None))
        same(orders.rows())
        assert [each["whole"] for each in found["loads"].values()] == [
            *(True, False, False, False, True)
        ]

    # The way out of BigQuery.

    def copy_raw(self, **arguments: object) -> dict[str, Any]:
        """Runs the job, and returns what it says it did with each table."""
        context = self.stack.context(**arguments)
        copy_raw.run(context)
        return dict(self.stack.step(context, "copy_raw")["detail"])

    def built(self, sql: str) -> list[tuple[Any, ...]]:
        """What the build file on the server answers."""
        return answered(self.stack.folder / BUILD_FILE, sql)

    def stopped_copy(self) -> set[str]:
        """copy_raw, stopped after its first dataset. On `type: duckdb` every run is
        then refused before it loads, a whole rebuild too, because rows are there and
        dlt's position is not. The tables that were copied."""
        copy_part = raw_copy.copy_part
        begun: list[str] = []

        def first_alone(*arguments: Any, **more: Any) -> None:
            if begun:
                raise KeyboardInterrupt
            begun.append(more["source"].dataset)
            copy_part(*arguments, **more)

        context = self.stack.context()
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(raw_copy, "copy_part", first_alone)
            with pytest.raises(KeyboardInterrupt):
                copy_raw.run(context)
        step = self.stack.step(context, "copy_raw")
        assert step["status"] == "failed"
        tables = step["detail"]["tables"]
        copied = {t["table"] for t in tables if t["result"] == "copied"}
        assert copied and len(copied) < len(tables)

        cloud, stack_yml = self.stack.project, self.root / "stack.yml"
        text, build_file = stack_yml.read_text(), self.stack.folder / BUILD_FILE
        self.stack.project = e2e_project.on_duckdb(self.root, {"path": str(build_file)})
        before = self.stack.warehouse.current_run()
        for arguments in ({}, {"full_refresh": True}):
            with pytest.raises(WarehouseRefusal) as refused:
                self.stack.chain(**arguments)
            assert refused.value.code == "copy.raw_outdated"
            assert f"delete {build_file} and" in str(refused.value.suggestion)
            assert BUILD_STEP not in self.stack.step_names(self.stack.last)
        stack_yml.write_text(text)
        self.stack.project = cloud
        self.stack.warehouse = self.stack.fresh()
        assert self.stack.warehouse.current_run() == before
        return copied

    def move_to_duckdb(self, found: dict[str, Any]) -> None:
        """copy_raw, then the project on `type: duckdb`. Its first run goes on from the
        copied positions, the served marts and the snapshots."""
        plan = self.copy_raw(plan=True)
        assert not (self.stack.folder / BUILD_FILE).exists()
        early = self.stopped_copy()
        said = self.copy_raw()
        # What the stopped copy finished is not read, or billed, again.
        assert {
            table["table"] for table in said["tables"] if table["result"] == "skipped"
        } == early
        assert {table["result"] for table in said["tables"]} == {"skipped", "copied"}
        found["copied_before_it_stopped"] = len(early)
        assert said["snapshots_not_built"] == []
        found["plan"] = {
            key: plan[key] for key in ("billed_bytes", "needed_disk_bytes")
        }
        found["copied"] = {table["table"]: table["rows"] for table in said["tables"]}
        source, copied = {}, {}
        for table in said["tables"]:
            dataset, name = table["table"].split(".")
            source[table["table"]] = self.cloud.rows(dataset, name)
            build_file = self.stack.folder / BUILD_FILE
            copied[table["table"]] = table_in(build_file, *table["into"].split("."))
        problems = all_equal(copied, source)
        assert not problems, "\n".join(problems)
        # Nothing changed since, so there is nothing left to copy.
        again = self.copy_raw()
        assert {table["result"] for table in again["tables"]} == {"skipped"}

        before, served = self.stack.served_tables(), self.stack.warehouse.current_run()
        history = self.built("select count(*) from main.e2e_event_history")[0][0]
        log = self.built("select count(*) from raw_e2e_events.event_log")[0][0]
        earlier = set(self.events_in(MERGED))
        event = self.one_more(7)
        for path in e2e_project.LATER.rglob("*.sql"):
            later = self.root / path.relative_to(e2e_project.LATER)
            later.unlink(missing_ok=True)
        self.stack.project = e2e_project.on_duckdb(
            self.root, {"path": str(self.stack.folder / BUILD_FILE)}
        )
        self.stack.warehouse = self.stack.fresh()
        context = self.stack.chain()

        assert self.stack.warehouse.current_run() == context.run_id
        after = self.stack.served_tables()
        assert after.keys() == before.keys()
        # The shop did not change, so its marts are those that BigQuery built.
        rounded = {}
        for name in sorted(before.keys() - self.own):
            difference = close(after[name], before[name])
            problems += [f"{name}: {each}" for each in difference.problems]
            if difference.rounded:
                rounded[name] = difference.rounded
        found["equal_but_for_rounding"] = rounded
        assert not problems, "\n".join(problems)
        # One event came, and no row that only a mart, the log or the snapshot has went.
        assert set(self.events_in(MERGED)) == {
            event,
            *earlier,
        }
        assert self.built("select count(*) from raw_e2e_events.event_log") == [
            (log + 1,)
        ]
        assert self.built(
            "select count(*), count(*) filter (dbt_valid_to is not null) > 0 "
            "from main.e2e_event_history"
        ) == [(history + 1, True)]
        found["step_seconds"] = self.stack.steps(context)
        assert self.stack.roll_back() == served
        assert not all_equal(self.stack.served_tables(), before)
