"""Which runs the lineage step stops before publish (new_locks). A stop keeps
the served generation, so it must never keep one that shows what the stopped
run would protect: any doubt publishes the run with its locks."""

from collections.abc import Iterator
from dataclasses import replace
from decimal import Decimal
from types import SimpleNamespace
from typing import Any, Literal

import psycopg
import pytest
from psycopg.types.json import Jsonb
from testkit.postgres import Database

from metrics_book import __version__
from metrics_book.output.refusal import RefusalError
from metrics_book_runner import records
from metrics_book_runner.catalog.policy_tags import Flags
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.policy_tag_lineage import STEP, write_flags
from metrics_book_runner.new_locks import (
    Declarations,
    check_detail,
    declarations,
    refuse_new_locks,
)

VISITS, ORDERS = "dbt_column:visits.is_test", "dbt_column:orders.is_test"
TAGGED: Declarations = {
    "model.shop.visits.email": {"tags": ["pii"], "declassify": []},
    "model.shop.visits.is_test": {"tags": [], "declassify": ["pii"]},
}


def lock(carried: bool = True) -> dict[str, dict[str, str]]:
    return {
        "pii": {
            "code": "policy_tags.lineage_untagged",
            "origin": "raw.visits.email",
            "suggestion": "Tag it.",
            **({"carried": "down"} if carried else {}),
        }
    }


class Stack:
    """A served run whose record holds is_test of two models, and a catalog
    whose fields, metric and page read them."""

    def __init__(self, context: JobContext, owner: psycopg.Connection[Any]) -> None:
        self.context, self.owner = context, owner
        for id in (
            VISITS,
            ORDERS,
            "dimension:visits.is_test",
            "dimension:orders.is_test",
            "metric:shop.visits",
            "report:traffic",
        ):
            kind, _, name = id.partition(":")
            owner.execute(
                "insert into catalog_node (id, kind, layer, name) "
                "values (%s, %s, 'mart', %s) on conflict do nothing",
                (id, kind, name),
            )
        for child, parent, edge in (
            ("dimension:visits.is_test", VISITS, "reads"),
            ("dimension:orders.is_test", ORDERS, "reads"),
            ("metric:shop.visits", "dimension:visits.is_test", "uses"),
            ("report:traffic", "metric:shop.visits", "uses"),
        ):
            owner.execute(
                "insert into catalog_edge (child_id, parent_id, level, edge_type) "
                "values (%s, %s, 'column', %s) on conflict do nothing",
                (child, parent, edge),
            )

    def step(self, name: str, kind: str, detail: object) -> None:
        self.context.connection.execute(
            "insert into run_step (run_id, name, kind, started_at, wall_ms, status, "
            "detail) values (%s, %s, %s, clock_timestamp(), 0, 'passed', %s)",
            (self.context.run_id, name, kind, Jsonb(detail)),
        )

    def start(self, trigger: Literal["manual", "bench"] = "manual") -> None:
        self.context.run_id = records.start_run(
            self.context.connection,
            job="bench" if trigger == "bench" else "chain",
            trigger=trigger,
            git_sha="a" * 40,
            scale=Decimal(1) if trigger == "bench" else None,
        )

    def serve(
        self,
        flags: Flags | None = None,
        columns: tuple[str, ...] = (VISITS, ORDERS),
        declares: bool = True,
        marts: tuple[str, ...] = (),
        **detail: object,
    ) -> str:
        self.start()
        self.record(columns, marts, flags, declares)
        known = {**check_detail({}, {}), "declared": TAGGED}
        self.step(STEP, "lineage", {**known, **detail})
        self.step("publish", "publish", {"run_id": self.context.run_id})
        return self.context.run_id

    def record(
        self,
        columns: tuple[str, ...],
        marts: tuple[str, ...],
        flags: Flags | None = None,
        declares: bool = True,
    ) -> None:
        self.step("dbt build", "dbt_build", {})
        write_flags(
            self.context,
            declares,
            flags or {},
            {id: ([], []) for id in columns},
            {model: model for model in marts},
        )

    def judge(self, flags: Flags, declared: Declarations = TAGGED) -> None:
        refuse_new_locks(
            self.context, flags, {**check_detail({}, {}), "declared": declared}
        )

    def next(self, flags: Flags, declared: Declarations = TAGGED) -> None:
        self.start()
        self.judge(flags, declared)


@pytest.fixture
def stack(context: JobContext, database: Database) -> Iterator[Stack]:
    with psycopg.connect(database.url("postgres"), autocommit=True) as owner:
        yield Stack(context, owner)


def test_a_new_lock_on_a_column_readers_use_stops_the_run(stack: Stack) -> None:
    run = stack.serve()
    with pytest.raises(RefusalError) as held:
        stack.next({VISITS: lock()})
    (refusal,) = held.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "policy_tags.new_locks_held",
        "visits.is_test",
        "pii",
    )
    for part in (run, "raw.visits.email", "Tag it.", "1 field, 1 metric and 1 page"):
        assert part in str(held.value)
    # Who sees the error may not see every page, so it names none of them.
    for part in ("traffic", "shop.visits", "orders"):
        assert part not in str(held.value)


def test_several_locks_are_to_be_fixed_in_one_change(stack: Stack) -> None:
    """One new tag releases the run, with the locks that are left."""
    stack.serve()
    with pytest.raises(RefusalError, match="Fix them all in one change"):
        stack.next({VISITS: lock(), ORDERS: lock()})


def test_a_run_that_drops_a_served_mart_column_publishes_with_its_locks(
    stack: Stack,
) -> None:
    """The served run shows the raw email, and this run took it out: holding it
    for another column's lock would keep showing the email."""
    email, staged = "dbt_column:visits.email", "dbt_column:stg_visits.email"
    flags, marts = {VISITS: lock()}, ("visits",)
    stack.serve(columns=(VISITS, email, staged), marts=marts)
    stack.start()
    stack.record((VISITS, email), marts)
    with pytest.raises(RefusalError):  # only a staging column is gone
        stack.judge(flags)
    stack.start()
    stack.record((VISITS, staged), marts)
    stack.judge(flags)
    stack.start()
    stack.record((VISITS, email, staged), ())  # the model is no mart any more
    stack.judge(flags)


def test_a_lock_not_carried_down_stops_readers_of_its_name(stack: Stack) -> None:
    """The locked model is new, and another model's readers would stop."""
    stack.serve()
    new = "dbt_column:sessions.is_test"
    stack.next({new: lock()})
    with pytest.raises(
        RefusalError,
        match=r"sessions\.is_test: .*read by 2 fields, 1 metric and 1 page",
    ):
        stack.next({new: lock(carried=False)})


def test_a_lock_that_stops_no_reader_publishes(stack: Stack) -> None:
    stack.serve({VISITS: lock()})
    stack.next({VISITS: lock()})  # locked already
    stack.serve(columns=(ORDERS,))
    stack.next({VISITS: lock()})  # a column the served run does not hold
    stack.serve(columns=(VISITS, ORDERS, "dbt_column:visits.note"))
    stack.next({"dbt_column:visits.note": lock(), "raw_column:shop.x.is_test": lock()})
    stack.next({})


def test_a_sync_counts_as_a_reader(stack: Stack) -> None:
    note = "dbt_column:visits.note"
    stack.serve(columns=(note,))
    sync: Any = SimpleNamespace(name="crm", model="visits", columns={"note": "note"})
    stack.context.project = replace(stack.context.project, syncs=(sync,))
    with pytest.raises(RefusalError, match="read by 1 sync"):
        stack.next({note: lock()})


@pytest.mark.parametrize(
    "declared",
    [
        # A column the served run shows in the clear is now tagged.
        {**TAGGED, "model.shop.visits.name": {"tags": ["pii"], "declassify": []}},
        {
            **TAGGED,
            "model.shop.visits.email": {"tags": ["pii", "salary"], "declassify": []},
        },
        # A declassify was taken back.
        {"model.shop.visits.email": TAGGED["model.shop.visits.email"]},
    ],
)
def test_a_run_that_protects_more_publishes_with_its_locks(
    stack: Stack, declared: Declarations
) -> None:
    stack.serve()
    stack.next({VISITS: lock()}, declared)


def test_a_run_whose_served_run_is_in_doubt_publishes_with_its_locks(
    stack: Stack,
) -> None:
    flags = {VISITS: lock()}
    stack.next(flags)  # nothing serves
    stack.serve(core=__version__)  # judged by another build of this version
    stack.next(flags)
    stack.serve(core=None, declared=None)  # from before the step recorded them
    stack.next(flags)
    stack.serve(declares=False)
    stack.next(flags)
    stack.serve()
    stack.start("bench")
    stack.judge(flags)
    # A switch that left no step may serve another run by now.
    stack.start()
    stack.owner.execute(
        "insert into publish_intent (run_id, requested_at) "
        "values (%s, clock_timestamp())",
        (stack.context.run_id,),
    )
    stack.next(flags)


def test_the_run_a_rollback_went_back_to_is_the_served_one(stack: Stack) -> None:
    locked = stack.serve({VISITS: lock()})
    stack.serve()
    stack.start()
    stack.step("rollback", "rollback", {"run_id": locked})
    stack.next({VISITS: lock()})


def test_declarations_name_each_column_with_a_tag_or_a_declassify() -> None:
    columns = {
        "Email": {"meta": {"policy_tags": ["pii"]}},
        "total": {"config": {"meta": {"declassify": {"pii": "A sum"}}}},
        "id": {},
    }
    assert declarations({"nodes": {"model.shop.x": {"columns": columns}}}, {}) == {
        "model.shop.x.email": {"tags": ["pii"], "declassify": []},
        "model.shop.x.total": {"tags": [], "declassify": ["pii"]},
    }
