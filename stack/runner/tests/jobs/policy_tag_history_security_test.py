"""Which tags the lineage step says a model's kept rows may hold, from the run
records alone (policy_tag_lineage.earlier_tags). A record that does not prove
what built a row leaves it with every tag the project knows."""

from collections.abc import Iterator, Sequence
from typing import Any

import psycopg
import pytest
from psycopg.types.json import Jsonb
from testkit.postgres import Database

from metrics_book.project.column_tags import Earlier
from metrics_book_runner import records
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs import policy_tag_lineage
from metrics_book_runner.jobs.policy_tag_lineage import (
    FAILED_STEP,
    STEP,
    Judged,
    earlier_tags,
    held_tags,
    keeps_rows,
    model_tables,
    record_failed_build,
    write_flags,
)

KNOWN = frozenset({"pii", "salary"})
MART, STAGING = "model.shop.fct_orders", "model.shop.stg_orders"


def node(name: str, layer: str, **config: object) -> dict[str, Any]:
    schema = "marts" if layer == "marts" else "main"
    return {
        "resource_type": "model",
        "package_name": "shop",
        "name": name,
        "alias": name,
        "fqn": ["shop", layer, name],
        "relation_name": f'"lake"."{schema}"."{name}"',
        "compiled_code": 'select id from "lake"."raw"."orders"',
        "config": {"materialized": "incremental", **config},
    }


def manifest(**config: object) -> dict[str, Any]:
    return {
        "metadata": {"project_name": "shop"},
        "nodes": {
            MART: node("fct_orders", "marts", **config),
            STAGING: node("stg_orders", "staging", **config),
        },
    }


class History:
    """Runs as the runner records them, oldest first."""

    def __init__(self, context: JobContext, owner: psycopg.Connection) -> None:
        self.context, self.owner = context, owner

    def start(self, commit: str = "a" * 40) -> str:
        context = self.context
        context.run_id = records.start_run(
            context.connection, job="chain", trigger="manual", git_sha=commit
        )
        return context.run_id

    def end(
        self,
        error: str,
        commit: str,
        loaded: str = "",
        *,
        failed: Sequence[tuple[str, str]] = (),
    ) -> None:
        """A chain that left no build step, and these that failed."""
        run = self.start(commit)
        if loaded:
            self.step("shop", "dlt_pipeline")
            self.context.connection.execute(
                "update run_step set status = %s where run_id = %s", (loaded, run)
            )
        for name, kind in failed:
            self.step(name, kind)
            self.context.connection.execute(
                "update run_step set status = 'failed' where run_id = %s and name = %s",
                (run, name),
            )
        records.finish_run(
            self.context.connection, run, "failed", error, release_locks=False
        )

    def cut_off(
        self, commit: str, error: str, *steps: tuple[str, str, dict[str, object]]
    ) -> None:
        """A saved target's run that ended with no build step, after these steps."""
        context = self.context
        context.run_id = records.start_run(
            context.connection,
            job="records_refresh",
            trigger="schedule",
            git_sha=commit,
        )
        for name, kind, detail in steps:
            self.step(name, kind, **detail)
        context.connection.execute(
            "update run_step set status = 'failed' where run_id = %s "
            "and name = 'dbt build'",
            (context.run_id,),
        )
        records.finish_run(
            context.connection, context.run_id, "failed", error, release_locks=False
        )

    def step(self, name: str, kind: str, **detail: object) -> None:
        self.context.connection.execute(
            "insert into run_step (run_id, name, kind, started_at, wall_ms, status, "
            "detail) values (%s, %s, %s, clock_timestamp(), 0, 'passed', %s)",
            (self.context.run_id, name, kind, Jsonb(detail)),
        )

    def build(
        self,
        tags: dict[str, list[str]] | None = None,
        *,
        kept: tuple[str, ...] | None = (MART, STAGING),
        commit: str = "a" * 40,
        models: tuple[str, ...] = (MART, STAGING),
        recorded: bool = True,
        published: bool = True,
        flags: dict[str, dict[str, dict[str, str]]] | None = None,
        tables: dict[str, str] | None = None,
        judges: bool | None = True,
        **build: object,
    ) -> str:
        """One chain. `tags` gives the columns of both models their tags, and
        `kept` is what its lineage step listed, or None for an older core's. `judges`
        is whether it judged the rows it only read, or None for an older core."""
        run = self.start(commit)
        if "selection" in build:
            # What the select step adds just before dbt starts.
            self.step(
                "dbt select",
                "dbt_build",
                **({"building": build.pop("building")} if "building" in build else {}),
            )
        self.step("dbt build", "dbt_build", **build)
        for id in models:
            self.step(id, "dbt_model", unique_id=id)
        if recorded:
            columns: dict[str, tuple[list[str], list[str]]] = {
                f"dbt_column:{id.split('.')[-1]}.{column}": (held, [])
                for id in models
                for column, held in (tags or {"id": []}).items()
            }
            relations = {"fct_orders": "fct_orders"}
            write_flags(self.context, True, flags or {}, columns, relations)
            detail = (
                {}
                if kept is None
                else {
                    "tables": model_tables(manifest()) | (tables or {}),
                    "kept_rows": list(kept),
                }
                | ({} if judges is None else {"unbuilt_judged": judges})
            )
            self.step(STEP, "lineage", **detail)
        if published:
            self.step("publish", "publish", run_id=run, marts=["fct_orders"])
        return run

    def fail(
        self,
        commit: str,
        held: dict[str, dict[str, bool]] | None,
        *,
        kept: tuple[str, ...] = (MART, STAGING),
        status: str = "passed",
    ) -> str:
        """A chain whose dbt build wrote both models and then failed a test."""
        run = self.start(commit)
        self.step("dbt build", "dbt_build")
        for id in (MART, STAGING):
            self.step(id, "dbt_model", unique_id=id)
        detail: dict[str, object] = {
            "tables": model_tables(manifest()),
            "kept_rows": list(kept),
        }
        if held is not None:
            detail["held"] = held
        self.step(FAILED_STEP, "lineage", **detail)
        for name, outcome in (("dbt build", "failed"), (FAILED_STEP, status)):
            self.context.connection.execute(
                "update run_step set status = %s where run_id = %s and name = %s",
                (outcome, run, name),
            )
        return run

    def unbuilt(
        self,
        commit: str = "a" * 40,
        existing: dict[str, str] | None = None,
        project: dict[str, Any] | None = None,
    ) -> dict[str, dict[str, set[str]]]:
        """What the rows of both models hold by column, after a run that built
        neither."""
        self.start(commit)
        self.context.git_sha = commit
        types = dict.fromkeys((MART, STAGING), "BASE TABLE")
        project = project or manifest(materialized="table")
        earlier = earlier_tags(
            self.context,
            project,
            KNOWN,
            unbuilt=project["nodes"],
            existing=types if existing is None else existing,
        )
        return {
            id: {column: set(tags) for column, tags in each.unbuilt.items()}
            for id, each in earlier.items()
        }

    def found(
        self, commit: str = "a" * 40, rebuilt: tuple[str, ...] = (), **config: object
    ) -> dict[str, Earlier]:
        self.start(commit)
        self.context.git_sha = commit
        return earlier_tags(self.context, manifest(**config), KNOWN, rebuilt)


@pytest.fixture
def history(context: JobContext, database: Database) -> Iterator[History]:
    with psycopg.connect(database.url("postgres"), autocommit=True) as owner:
        yield History(context, owner)


def unknown(found: dict[str, Earlier], id: str) -> bool:
    """Whether the rows may hold every tag, with no column to name."""
    return id in found and found[id].tags.keys() == KNOWN and not found[id].columns


def test_a_model_that_takes_over_a_table_finds_the_rows_in_it(
    history: History,
) -> None:
    """events_v2, built clean beside events, is given its alias."""
    history.build(kept=(), tables={MART: "mart:fct_orders_v2"})
    assert unknown(history.found(), MART)
    history.build(kept=())
    assert MART not in history.found()
    # Another model built into the table since.
    history.build(models=(STAGING,), tables={"model.shop.old": "mart:fct_orders"})
    assert unknown(history.found(), MART)


def test_without_a_rebuild_every_build_says_what_a_column_held(
    history: History,
) -> None:
    """The usual state after an upgrade: a declassify must not clear it."""
    history.build({"id": [], "pay": ["salary"]}, kept=None)
    found = history.found()[MART]
    assert found.tags.keys() == KNOWN
    assert found.columns == {"pay": {"salary"}}


def test_rows_count_from_the_last_rebuild_on(history: History) -> None:
    history.build({"id": ["pii"], "pay": ["salary"]})
    history.build({"id": []}, kept=())
    assert history.found() == {}

    history.build({"id": [], "pay": ["salary"]})
    found = history.found()
    assert found.keys() == {MART, STAGING}
    for earlier in found.values():
        assert earlier.tags.keys() == {"salary"}
        assert earlier.columns == {"pay": {"salary"}}
    # A model this run made from nothing holds none of them.
    assert history.found(rebuilt=(MART,)).keys() == {STAGING}


def test_rows_nothing_rebuilt_on_record_may_hold_every_tag(history: History) -> None:
    """A renamed model has a table and no history of its own."""
    assert unknown(history.found(), MART)
    history.build(models=(STAGING,), kept=())
    found = history.found()
    assert unknown(found, MART)
    assert STAGING not in found


def test_an_older_cores_run_is_a_rebuild_only_as_a_whole_full_refresh(
    history: History,
) -> None:
    history.build(kept=None)
    assert unknown(history.found(), MART)
    history.build(kept=None, full_refresh=True, selection={"select": "fct_orders"})
    assert unknown(history.found(), MART)
    history.build(kept=None, full_refresh=True)
    found = history.found()
    assert MART not in found
    # No record of that core says which table a staging model had.
    assert unknown(found, STAGING)
    assert unknown(history.found(full_refresh=False), MART)


def test_a_rollback_past_the_rebuild_brings_the_older_rows_back(
    history: History,
) -> None:
    before = history.build(kept=())
    rebuild = history.build(kept=())
    after = history.build({"id": []})
    for target in (after, rebuild):
        history.start()
        history.step("rollback", "rollback", run_id=target)
        assert MART not in history.found()
    history.build({"id": ["salary"]}, kept=())
    history.start()
    history.step("rollback", "rollback", run_id=before)
    found = history.found()
    # Only `before` is still a rebuild the served rows come after.
    assert found[MART].columns == {"id": {"salary"}}


def test_a_rollback_that_names_no_run_leaves_no_rebuild(history: History) -> None:
    history.build(kept=())
    assert MART not in history.found()
    history.start()
    history.step("rollback", "rollback")
    assert unknown(history.found(), MART)


def test_an_older_cores_rebuild_of_the_table_by_another_model_is_not_this_models(
    history: History,
) -> None:
    run = history.build(kept=None, full_refresh=True)
    assert MART not in history.found()
    history.owner.execute(
        "update policy_tag_lineage_column set node_id = 'dbt_column:fct_sales.id' "
        "where run_id = %s and relation = 'fct_orders'",
        (run,),
    )
    assert unknown(history.found(), MART)


def test_a_build_without_a_record_counts_for_a_table_it_may_have_left(
    history: History,
) -> None:
    other = "b" * 40
    history.build(kept=())
    # A mart starts from the served generation, so an unpublished build of it
    # is gone. The staging table stays as that build left it.
    history.build(recorded=False, published=False, commit=other)
    found = history.found()
    assert MART not in found
    assert unknown(found, STAGING)
    # This run judges the same commit, so it says what that build could write.
    assert history.found(commit=other) == {}

    # A run killed inside dbt leaves no build step. One that failed while it
    # loaded never built.
    history.build(kept=())
    history.end("load failed", other)
    assert history.found() == {}
    history.end(records.STOPPED_MID_RUN, other)
    assert unknown(history.found(), STAGING)
    # One that loaded and then failed with no failed step had reached dbt.
    history.build(kept=())
    history.end("cannot save the step", other, loaded="passed")
    assert unknown(history.found(), STAGING)
    # So had one whose raw lake was not copied, or with no table for a feed: the build
    # goes on after that.
    app = ("feed_tables.purchasing", "ops")
    child = ("feed_tables", "dlt_pipeline")
    for went_on in ([("lake_raw_copy", "dbt_build")], [app], [child, app]):
        history.build(kept=())
        history.end("cannot save the step", other, loaded="passed", failed=went_on)
        assert unknown(history.found(), STAGING), went_on
    # No step named after an app: the run stopped at the feeds' tables.
    history.build(kept=())
    history.end("refused", other, loaded="passed", failed=[child])
    assert history.found() == {}
    history.build(kept=())
    history.end("load failed", other, loaded="failed")
    assert history.found() == {}


def test_a_failed_builds_own_step_says_what_its_rows_hold(history: History) -> None:
    broken, fix = "b" * 40, "c" * 40
    column = "dbt_column:stg_orders.id"
    history.build(kept=())
    # The fix is another commit, so nothing it runs says what the failed one
    # wrote. Without the step the rows may hold every tag.
    history.fail(broken, {})
    assert history.found(fix) == {}
    # What the check found on the failed build stays on the rows it left, and
    # only on the table it wrote: the mart starts from the served generation.
    history.fail(broken, {column: {"pii": True}})
    found = history.found(fix)
    assert MART not in found
    assert found[STAGING].tags.keys() == {"pii"}
    assert found[STAGING].columns == {"id": frozenset({"pii"})}
    # A rebuild drops them, in a failed build too.
    history.fail(broken, {}, kept=())
    assert history.found(fix) == {}
    # A tag only kept rows may hold is not the column's own.
    history.fail(broken, {column: {"salary": False}})
    found = history.found(fix)
    assert found[STAGING].tags.keys() == {"salary"}
    assert found[STAGING].columns == {}


@pytest.mark.parametrize("left", ["selection", "killed"])
def test_a_failed_builds_step_says_nothing_of_another_run_of_its_commit(
    history: History, left: str
) -> None:
    broken = "b" * 40
    history.build(kept=())
    # A selection read the tables an earlier commit built; a killed run may have
    # taken a first build's branch. The next run of the commit did neither.
    if left == "selection":
        selection = {"select": "stg_orders"}
        history.build(
            commit=broken, recorded=False, published=False, selection=selection
        )
    else:
        history.end(records.STOPPED_MID_RUN, broken)
    history.fail(broken, {})
    assert unknown(history.found("c" * 40), STAGING)


@pytest.mark.parametrize(
    ("held", "status"), [(None, "passed"), ({}, "failed")], ids=["silent", "failed"]
)
def test_a_failed_build_no_step_explains_may_hold_every_tag(
    history: History, held: dict[str, dict[str, bool]] | None, status: str
) -> None:
    history.build(kept=())
    history.fail("b" * 40, held, status=status)
    assert unknown(history.found("c" * 40), STAGING)


@pytest.mark.parametrize("failure", ["selection", "passed", "judge", "database"])
def test_a_failed_build_the_check_cannot_judge_leaves_no_word_on_its_rows(
    history: History, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    def judge(_context: object, *, failed: bool) -> None:
        assert failure == "judge" and failed
        raise ValueError("a value")

    monkeypatch.setattr(policy_tag_lineage, "judge", judge)
    context = history.context
    run = history.start()
    # A selection's models read tables that an earlier commit built.
    selected = {"selection": {"select": "stg_orders"}} if failure == "selection" else {}
    history.step("dbt build", "dbt_build", **selected)
    if failure != "passed":
        context.connection.execute(
            "update run_step set status = 'failed' where run_id = %s", (run,)
        )
    if failure == "database":
        # The chain raises what ended the run, whatever happens here.
        monkeypatch.setattr(context, "connection", None)
        record_failed_build(context)
        return
    record_failed_build(context)
    found = context.connection.execute(
        "select status, detail from run_step where run_id = %s and name = %s",
        (run, FAILED_STEP),
    ).fetchall()
    # The type alone: a message can quote a value.
    expected = [("failed", {"cause": "ValueError"})] if failure == "judge" else []
    assert found == expected


def test_a_build_whose_marts_did_not_reach_the_lake_is_judged_like_a_failed_one(
    history: History, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A cloud build passes its tests, and the copy into the lake then fails."""
    broken, fix = "b" * 40, "c" * 40

    def judge(_context: object, *, failed: bool) -> Judged:
        assert failed
        return Judged({}, manifest(), False, [], {}, {}, {}, 0, 0)

    monkeypatch.setattr(policy_tag_lineage, "judge", judge)
    history.build(kept=())
    run = history.start(broken)
    history.step("dbt build", "dbt_build", lake_failed=True)
    for id in (MART, STAGING):
        history.step(id, "dbt_model", unique_id=id)
    # Until it is judged, its rows may hold every tag.
    assert unknown(history.found(fix), STAGING)
    history.context.run_id = run
    record_failed_build(history.context)
    assert history.found(fix) == {}


def test_what_a_failed_build_held_keeps_every_tag_the_check_found() -> None:
    gap = {"code": "c", "origin": "o", "suggestion": "s"}
    assert held_tags(
        {
            "dbt_column:a.x": {"pii": gap, "salary": {**gap, "rows": "kept"}},
            "raw_column:r.t.x": {"pii": gap},
        },
        {
            "dbt_column:a.x": (["salary"], []),
            "dbt_column:a.y": ([], ["pii"]),
            "dbt_column:a.z": ([], []),
            "raw_column:r.t.y": (["pii"], []),
        },
    ) == {
        "dbt_column:a.x": {"pii": True, "salary": True},
        "dbt_column:a.y": {"pii": True},
    }


def test_a_publish_that_may_have_landed_leaves_rows_but_is_no_rebuild(
    history: History,
) -> None:
    history.build({"id": ["salary"]}, kept=())
    run = history.build({"id": ["pii"]}, kept=(), published=False)
    assert history.found()[MART].tags.keys() == {"salary"}
    history.owner.execute(
        "insert into publish_intent (run_id, requested_at) values (%s, now())", (run,)
    )
    assert history.found()[MART].tags.keys() == {"pii", "salary"}


def test_a_flag_an_older_core_wrote_does_not_undo_a_declassify(
    history: History,
) -> None:
    """It named every tag on every column, whatever the column held."""
    history.build(kept=None, full_refresh=True)
    flag = {"dbt_column:fct_orders.id": {"pii": {"code": "c", "origin": "o"}}}
    history.build({"id": []}, kept=None, flags=flag)
    found = history.found()[MART]
    assert found.tags.keys() == {"pii"}
    assert not found.columns
    # Nor does one of this core's for what kept rows may hold.
    flag["dbt_column:fct_orders.id"]["pii"]["rows"] = "kept"
    history.build({"id": []}, flags=flag)
    assert not history.found()[MART].columns
    del flag["dbt_column:fct_orders.id"]["pii"]["rows"]
    history.build({"id": []}, flags=flag)
    assert history.found()[MART].columns == {"id": {"pii"}}


def test_a_tag_the_project_no_longer_knows_becomes_every_tag(history: History) -> None:
    history.build(kept=())
    history.build({"id": [], "pay": ["wages"]})

    assert history.found()[MART].columns == {"pay": KNOWN}


def test_a_tag_stays_on_the_rows_of_a_project_that_knows_none_now(
    history: History,
) -> None:
    history.build({"id": ["pii"]}, kept=())
    history.start()
    both = (MART, STAGING)
    found = earlier_tags(history.context, manifest(), frozenset(), unbuilt=both)
    for each in found.values():
        assert each.tags.keys() == {"pii"}
        assert each.unbuilt["id"].keys() == {"pii"}
    assert found.keys() == set(both)


def test_a_whole_build_without_the_model_ends_what_is_known(history: History) -> None:
    """The commit had no such model, and another may have had its table."""
    history.build(kept=())
    history.build(models=(STAGING,), commit="b" * 40)
    assert unknown(history.found(), MART)
    # A selection that left it out did not touch it.
    history.build(kept=())
    history.build(models=(STAGING,), commit="b" * 40, selection={"select": "stg"})
    assert MART not in history.found()


def staging(*names: str) -> dict[str, Any]:
    """A project of these models alone, each with a table of its own."""
    nodes = {f"model.shop.{name}": node(name, "staging") for name in names}
    for number, each in enumerate(nodes.values()):
        each["relation_name"] = f'"lake"."main"."t{number}"'
    return {"metadata": {"project_name": "shop"}, "nodes": nodes}


def earlier(history: History, project: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """The tags certain of each column, for each model, by its name. No model
    may have rows that nothing on record explains."""
    history.start()
    found = earlier_tags(history.context, project, KNOWN)
    assert not [id for id in found if unknown(found, id)]
    return {
        id.removeprefix("model.shop."): {
            column: set(tags) for column, tags in each.columns.items()
        }
        for id, each in found.items()
    }


def test_each_model_takes_only_the_tags_of_its_own_name(history: History) -> None:
    """One statement asks for every model. Two names may begin alike, or hold
    what a pattern would read as any letter."""
    names = ("orders", "orders_v2", "order", "o_ders", "order%")
    project = staging(*names)
    tables = model_tables(project)
    history.build(models=tuple(tables), tables=tables, kept=())
    for name, tag in (("orders", "pii"), ("orders_v2", "salary"), ("order%", "pii")):
        history.build(
            {name.strip("%"): [tag]},
            models=(f"model.shop.{name}",),
            tables=tables,
            kept=tuple(tables),
            selection={"select": name},
        )
    assert earlier(history, project) == {
        "orders": {"orders": {"pii"}},
        "orders_v2": {"orders_v2": {"salary"}},
        "order%": {"order": {"pii"}},
    }


def test_names_that_differ_only_in_case_share_their_tags(history: History) -> None:
    """A node id is matched in any case, so each takes the other's too."""
    project = staging("Orders", "orders", "stores")
    tables = model_tables(project)
    gap = {"code": "c", "origin": "o", "suggestion": "s"}
    history.build(
        models=tuple(tables),
        tables=tables,
        kept=(),
        flags={
            "dbt_column:Orders.Pay": {"pii": gap},
            "dbt_column:orders.pay": {"salary": gap},
        },
    )
    both = {"pay": {"pii", "salary"}}
    assert earlier(history, project) == {"Orders": both, "orders": both}


def test_a_name_with_a_dot_counts_for_the_model_named_before_it(
    history: History,
) -> None:
    project = staging("orders", "orders.eu", "eu")
    tables = model_tables(project)
    gap = {"pii": {"code": "c", "origin": "o", "suggestion": "s"}}
    history.build(
        models=tuple(tables),
        tables=tables,
        kept=(),
        flags={"dbt_column:orders.EU.id": gap},
    )
    assert earlier(history, project) == {
        "orders": {"eu.id": {"pii"}},
        "orders.eu": {"id": {"pii"}},
    }


def test_each_model_counts_a_shared_run_from_its_own_rebuild(
    history: History,
) -> None:
    """Both models are in every run, and one was rebuilt in the second."""
    history.build({"id": ["pii"]}, kept=())
    history.build({"id": []}, kept=(STAGING,))
    history.build({"pay": ["salary"]})
    found = history.found()
    assert found[MART].columns == {"pay": {"salary"}}
    assert found[STAGING].columns == {"id": {"pii"}, "pay": {"salary"}}
    assert found[MART].tags.keys() == {"salary"}


def test_a_model_no_run_built_borrows_nothing_from_one_with_many(
    history: History,
) -> None:
    history.build(models=(STAGING,), kept=())
    for tag in ("salary", "pii", "salary"):
        history.build({tag: [tag]}, models=(STAGING,))
    found = history.found()
    assert unknown(found, MART)
    assert found[STAGING].columns == {"pii": {"pii"}, "salary": {"salary"}}


def test_more_models_take_no_more_statements(
    history: History, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It runs before every publish: a query for each model made it slow."""

    class Counted:
        def __init__(self, connection: psycopg.Connection) -> None:
            self.connection, self.statements = connection, 0

        def execute(self, *arguments: Any) -> psycopg.Cursor:
            self.statements += 1
            return self.connection.execute(*arguments)

    counts = []
    for names in (["m0"], [f"m{number}" for number in range(12)]):
        project = staging(*names)
        tables = model_tables(project)
        history.build({"id": ["pii"]}, models=tuple(tables), tables=tables, kept=())
        history.start()
        counted = Counted(history.context.connection)
        with monkeypatch.context() as patch:
            patch.setattr(history.context, "connection", counted)
            found = earlier_tags(history.context, project, KNOWN)
        assert {id: each.columns for id, each in found.items()} == {
            id: {"id": {"pii"}} for id in tables
        }
        counts.append(counted.statements)
    assert counts[0] == counts[1]


@pytest.mark.parametrize(
    ("config", "sql", "kept"),
    [
        ({}, None, [MART, STAGING]),
        ({"materialized": "table"}, None, []),
        (
            {"materialized": "table"},
            "select id from lake . MARTS.fct_orders",
            [MART],
        ),
    ],
)
def test_a_build_keeps_rows_unless_it_made_the_table_from_nothing(
    history: History,
    monkeypatch: pytest.MonkeyPatch,
    config: dict[str, object],
    sql: str | None,
    kept: list[str],
) -> None:
    served = history.build()
    monkeypatch.setattr(
        history.context.warehouse, "current_run", lambda: served, raising=False
    )
    history.start()
    history.step("dbt build", "dbt_build")
    built = manifest(**config)
    if sql is not None:
        built["nodes"][MART]["compiled_code"] = sql

    assert keeps_rows(history.context, built) == kept


def test_a_full_refresh_or_a_new_mart_is_made_from_nothing(
    history: History, monkeypatch: pytest.MonkeyPatch
) -> None:
    context = history.context
    current: list[str | None] = [None]
    monkeypatch.setattr(
        context.warehouse, "current_run", lambda: current[0], raising=False
    )
    history.start()
    history.step("dbt build", "dbt_build")
    # Nothing was ever published. Whether the staging table is new is not known.
    assert keeps_rows(context, manifest()) == [STAGING]

    current[0] = history.build()
    history.start()
    history.step("dbt build", "dbt_build", full_refresh=True)
    assert keeps_rows(context, manifest()) == []
    # dbt ignores --full-refresh on a model that sets full_refresh: false.
    assert keeps_rows(context, manifest(full_refresh=False)) == [MART, STAGING]
    # The served run left no word of its marts.
    current[0] = "00000000-0000-0000-0000-000000000000"
    history.start()
    history.step("dbt build", "dbt_build")
    assert keeps_rows(context, manifest()) == [MART, STAGING]


def test_a_staging_model_is_new_where_dbts_own_answer_says_so(
    history: History, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It has no served generation to look in (project/first_build.py)."""
    monkeypatch.setattr(
        history.context.warehouse, "current_run", lambda: None, raising=False
    )
    history.start()
    history.step("dbt build", "dbt_build")
    built = manifest()
    raw = "select id from x {% if is_incremental() %} where id > {{ this }}{% endif %}"
    built["nodes"][STAGING]["raw_code"] = raw
    assert keeps_rows(history.context, built) == []
    # The SQL names the table, so dbt found it.
    built["nodes"][STAGING]["compiled_code"] += ' where id > "lake"."main"."stg_orders"'
    assert keeps_rows(history.context, built) == [STAGING]
    # A project's own is_incremental() may answer anything.
    built["macros"] = {"m": {"package_name": "shop", "name": "is_incremental"}}
    assert keeps_rows(history.context, built) == [MART, STAGING]


# A model this run did not build: what its last build left, judged by the record
# of that build and of no file since.

EVERY = {"*": set(KNOWN)}
LEFT_OUT: dict[str, Any] = {"models": (), "selection": {"select": "other"}}


def record(history: History, run: str, **tags: list[str]) -> None:
    """What the files of a run that built neither model declared for them."""
    for column, held in tags.items():
        for name, relation in (("fct_orders", "fct_orders"), ("stg_orders", None)):
            history.owner.execute(
                "insert into policy_tag_lineage_column (run_id, node_id, tags, unfit, "
                "relation) values (%s, %s, %s, '[]', %s)",
                (run, f"dbt_column:{name}.{column}", Jsonb(held), relation),
            )


@pytest.mark.parametrize("kept", [(), (MART, STAGING), None])
def test_an_unbuilt_model_holds_what_its_last_build_recorded(
    history: History, kept: tuple[str, ...] | None
) -> None:
    """From nothing or not, and by an older core too: that build's step judged
    every row the model had."""
    gap = {"pii": {"code": "c", "origin": "o", "suggestion": "s", "rows": "kept"}}
    flags = {f"dbt_column:{name}.id": gap for name in ("fct_orders", "stg_orders")}
    history.build({"id": ["salary"]}, kept=kept)
    history.build({"id": [], "pay": ["salary"]}, kept=kept, flags=flags)
    held = {"id": {"pii"}, "pay": {"salary"}}
    assert history.unbuilt("b" * 40) == {MART: held, STAGING: held}


def test_a_view_left_in_place_of_a_table_may_hold_every_tag(history: History) -> None:
    """The view shows what older SQL makes of tables built since, whatever its last
    build recorded."""
    history.build({"id": []}, kept=())
    views = dict.fromkeys((MART, STAGING), "VIEW")
    assert history.unbuilt("b" * 40, views) == {MART: EVERY, STAGING: EVERY}
    # A model that is a view is traced, and an external one reads its own file.
    for kind in ("view", "external"):
        project = manifest(materialized=kind)
        assert history.unbuilt("c" * 40, views, project) == {}


def test_runs_that_left_a_model_out_never_stand_for_its_build(
    history: History,
) -> None:
    """Two such runs in a row, the first with files that declassify the tag."""
    history.build({"id": ["pii"]}, kept=())
    for commit in ("b" * 40, "c" * 40):
        history.build(commit=commit, **LEFT_OUT)
        held = {"id": {"pii"}}
        assert history.unbuilt("d" * 40) == {MART: held, STAGING: held}
    # Their selections matched no model at all, so neither built this one. One
    # that reads its own table knows its rows as before, too.
    assert history.found("d" * 40)[MART].tags.keys() == {"pii"}


def test_a_tag_declared_while_a_model_was_left_out_stays_until_it_is_built(
    history: History,
) -> None:
    history.build(kept=())
    record(history, history.build(commit="b" * 40, **LEFT_OUT), pay=["salary"])
    held = {"pay": {"salary"}}
    assert history.unbuilt("c" * 40) == {MART: held, STAGING: held}
    assert history.found("c" * 40)[MART].columns == {"pay": {"salary"}}


def test_a_lock_on_a_model_left_out_stays_until_it_is_built(history: History) -> None:
    """A later run's files may declassify what an earlier one locked."""
    gap = {"pii": {"code": "c", "origin": "o", "suggestion": "s"}}
    flags = {"dbt_column:fct_orders.id": gap, "dbt_column:stg_orders.id": gap}
    history.build(kept=())
    history.build(commit="b" * 40, flags=flags, **LEFT_OUT)
    history.build(commit="c" * 40, **LEFT_OUT)
    held = {"id": {"pii"}}
    assert history.unbuilt("d" * 40) == {MART: held, STAGING: held}
    # A build on top of those rows leaves them there, one from nothing does not.
    history.build(commit="d" * 40)
    for each in history.found("e" * 40).values():
        assert each.columns == {"id": {"pii"}}
    history.build(commit="e" * 40, kept=())
    assert history.unbuilt("f" * 40) == {MART: {}, STAGING: {}}


def test_doubt_about_a_model_left_out_ends_with_its_next_build(
    history: History,
) -> None:
    gap = {"pii": {"code": "c", "origin": "o", "suggestion": "s", "rows": "kept"}}
    flags = {"dbt_column:fct_orders.id": gap, "dbt_column:stg_orders.id": gap}
    history.build(kept=())
    history.build(commit="b" * 40, flags=flags, **LEFT_OUT)
    assert history.unbuilt("c" * 40)[MART] == {"id": {"pii"}}
    assert history.found("c" * 40) == {}


@pytest.mark.parametrize("stopped", [False, True])
def test_a_build_nothing_judged_is_unknown_at_its_own_commit_too(
    history: History, stopped: bool
) -> None:
    """It may have read tables an earlier commit built."""
    history.build(kept=())
    if stopped:
        history.end(records.STOPPED_MID_RUN, "b" * 40)
    else:
        history.build(
            commit="b" * 40, recorded=False, published=False, selection={"select": "s"}
        )
    assert history.unbuilt("b" * 40) == {MART: {}, STAGING: EVERY}
    # Nor does a run that left the model out explain them.
    history.build(commit="b" * 40, **LEFT_OUT)
    assert history.unbuilt("b" * 40) == {MART: {}, STAGING: EVERY}


LOADING: tuple[str, str, dict[str, object]] = ("records_load_started", "ops", {})
CUT_OFF = pytest.mark.parametrize(
    "error", [records.STOPPED_BY + "SIGTERM", records.STOPPED_MID_RUN]
)


def selected(*building: str) -> tuple[str, str, dict[str, object]]:
    return ("dbt select", "dbt_build", {"building": list(building)})


@CUT_OFF
def test_a_build_cut_off_at_this_commit_left_what_it_had_not_named(
    history: History, error: str
) -> None:
    """It wrote down what it would build before dbt started."""
    this, other = "b" * 40, "c" * 40
    held = {"id": {"pii"}}
    history.build({"id": ["pii"]}, kept=())
    history.cut_off(this, error, LOADING, selected("model.shop.another"))
    assert history.unbuilt(this) == {MART: held, STAGING: held}
    # At another commit another model may have had this one's table.
    assert history.unbuilt(other) == {MART: held, STAGING: EVERY | held}
    # What it named it may have written, whatever a later run named.
    history.cut_off(this, error, LOADING, selected("model.shop.another", STAGING))
    history.cut_off(this, error, LOADING, selected("model.shop.another"))
    assert history.unbuilt(this) == {MART: held, STAGING: EVERY | held}


@CUT_OFF
@pytest.mark.parametrize("building", [{}, {"building": None}, {"building": []}])
def test_a_build_cut_off_without_naming_a_model_may_have_left_any_tag(
    history: History, error: str, building: dict[str, object]
) -> None:
    this = "b" * 40
    history.build({"id": ["pii"]}, kept=())
    # Without the load's own step, an older core may have built and not said so.
    history.cut_off(this, error, ("dbt select", "dbt_build", building))
    assert history.unbuilt(this)[STAGING] == EVERY | {"id": {"pii"}}


@CUT_OFF
def test_a_saved_targets_run_cut_off_before_dbt_started_left_every_row_alone(
    history: History, error: str
) -> None:
    this, held = "b" * 40, {"id": {"pii"}}
    history.build({"id": ["pii"]}, kept=())
    history.cut_off(this, error, LOADING)
    assert history.unbuilt(this) == {MART: held, STAGING: held}
    # dbt could not say what it would build, and was started all the same.
    unknown: dict[str, object] = {"building": None}
    history.cut_off(this, error, LOADING, ("dbt select", "dbt_build", unknown))
    assert history.unbuilt(this)[STAGING] == EVERY | held


@CUT_OFF
def test_a_build_step_the_stop_left_behind_changes_no_answer(
    history: History, error: str
) -> None:
    """Its exit code alone: the run ended before it said what it had selected."""
    this, held = "b" * 40, {"id": {"pii"}}
    left: tuple[str, str, dict[str, object]] = (
        "dbt build",
        "dbt_build",
        {"exit_code": -15},
    )
    history.build({"id": ["pii"]}, kept=())
    history.cut_off(this, error, LOADING, selected("model.shop.another"), left)
    assert history.unbuilt(this) == {MART: held, STAGING: held}
    # dbt started, and nothing says what it was to build.
    history.cut_off(this, error, LOADING, left)
    assert history.unbuilt(this)[STAGING] == EVERY | held


def test_a_build_nothing_judged_may_have_left_any_tag(history: History) -> None:
    other = "b" * 40
    history.build(kept=())
    history.end(records.STOPPED_MID_RUN, other)
    # The mart starts from the served generation; the staging table does not.
    assert history.unbuilt("c" * 40) == {MART: {}, STAGING: EVERY}
    history.build(kept=())
    history.build(
        commit=other, recorded=False, published=False, selection={"select": "stg"}
    )
    assert history.unbuilt("c" * 40) == {MART: {}, STAGING: EVERY}


def test_a_rollback_brings_back_the_rows_of_the_build_it_returns_to(
    history: History,
) -> None:
    raw = history.build({"id": ["pii"]}, kept=())
    history.build(kept=())
    assert history.unbuilt() == {MART: {}, STAGING: {}}
    history.start()
    history.step("rollback", "rollback", run_id=raw)
    assert history.unbuilt() == {MART: {"id": {"pii"}}, STAGING: {}}


CHANGED = {"select": "state:modified+"}


@pytest.mark.parametrize("published", [True, False])
def test_a_run_that_built_nothing_left_every_row_alone(
    history: History, published: bool
) -> None:
    """Such as a transform of its own, which has no lineage step to say so."""
    history.build({"id": ["pii"]}, kept=())
    held = {MART: {"id": {"pii"}}, STAGING: {"id": {"pii"}}}
    assert history.unbuilt("b" * 40) == held

    history.build(
        models=(),
        recorded=False,
        published=published,
        commit="b" * 40,
        selection=CHANGED,
        building=[],
    )
    assert history.unbuilt("c" * 40) == held
    for earlier in history.found("c" * 40).values():
        assert earlier.tags.keys() == {"pii"}
        assert earlier.columns == {"id": {"pii"}}


@pytest.mark.parametrize(
    "said", ["not said", "unknown", "something", "failed", "stopped", "not recorded"]
)
def test_a_run_that_failed_or_cannot_say_what_it_built_may_have_left_any_tag(
    history: History, said: str
) -> None:
    history.build({"id": ["pii"]}, kept=())
    building: dict[str, object] = {
        "not said": {},
        "unknown": {"building": None},
        "something": {"building": [STAGING]},
    }.get(said, {"building": []})
    run = history.build(
        models=(),
        recorded=False,
        commit="b" * 40,
        selection=CHANGED,
        **building,
    )
    if said == "failed":
        history.owner.execute(
            "update run_step set status = 'failed' where run_id = %s "
            "and name = 'dbt build'",
            (run,),
        )
    if said == "not recorded":
        history.owner.execute(
            "delete from run_step where run_id = %s and name in ('dbt build', "
            "'publish')",
            (run,),
        )
    if said in ("stopped", "not recorded"):
        records.finish_run(
            history.context.connection,
            run,
            "failed",
            records.STOPPED_MID_RUN if said == "stopped" else "StepFailed",
            release_locks=False,
        )
    assert history.unbuilt("c" * 40)[STAGING] == EVERY | {"id": {"pii"}}
    assert history.found("c" * 40)[STAGING].tags.keys() == KNOWN


def test_an_unbuilt_model_given_another_models_table_may_hold_any_tag(
    history: History,
) -> None:
    history.build(kept=(), tables={MART: "mart:other", STAGING: "main.other"})
    assert history.unbuilt() == {MART: EVERY, STAGING: EVERY}
    history.build(kept=())
    history.build(
        models=(),
        tables={"model.shop.old": "mart:fct_orders"},
        selection={"select": "o"},
    )
    assert history.unbuilt() == {MART: EVERY, STAGING: {}}
    # An older core names no table but a mart's. Another model may have had that
    # of a staging model with an alias.
    history.owner.execute("truncate run cascade")
    history.build(kept=None)
    aliased = manifest(materialized="table")
    aliased["nodes"][STAGING]["alias"] = "orders"
    assert history.unbuilt(project=aliased) == {MART: {}, STAGING: EVERY}


def test_a_new_model_without_a_relation_has_no_rows(history: History) -> None:
    history.build(models=(MART,), kept=())
    assert history.unbuilt() == {MART: {}, STAGING: EVERY}
    assert history.unbuilt(existing={MART: "BASE TABLE"}) == {MART: {}, STAGING: {}}


def test_only_a_table_is_known_to_have_read_nothing_since(history: History) -> None:
    history.build(kept=())
    history.start()
    found = earlier_tags(
        history.context,
        manifest(materialized="table"),
        KNOWN,
        unbuilt=(MART, STAGING),
        existing={MART: "BASE TABLE", STAGING: "VIEW"},
    )
    assert {id for id, each in found.items() if each.stored} == {MART}


@pytest.mark.parametrize(
    "kept, judges, build, stored",
    [
        ((), None, {}, True),
        (None, None, {}, True),
        ((), True, {"selection": {"select": "fct_orders"}}, True),
        ((), None, {"selection": {"select": "fct_orders"}}, False),
        (None, None, {"selection": {"select": "fct_orders"}}, False),
        # A project that declared no tag at all had nothing judged.
        ((), False, {"selection": {"select": "fct_orders"}}, False),
    ],
)
def test_an_older_cores_selection_may_have_read_rows_it_did_not_judge(
    history: History,
    kept: tuple[str, ...] | None,
    judges: bool | None,
    build: dict[str, Any],
    stored: bool,
) -> None:
    history.build(kept=())
    history.build(kept=kept, judges=judges, **build)
    history.start()
    found = earlier_tags(
        history.context,
        manifest(materialized="table"),
        KNOWN,
        unbuilt=(MART,),
        existing={MART: "BASE TABLE"},
    )
    assert (MART in found and found[MART].stored) is stored
