import json
from dataclasses import replace
from typing import Any

import psycopg
import pytest
from jobs.jobs_support import Runs
from psycopg.sql import SQL, Identifier

from metrics_book.project.warehouse_drops import DropEntry, DropsError
from metrics_book_runner.warehouses import WarehouseError
from metrics_book_runner.warehouses.pruning import Catalog

pytestmark = pytest.mark.xdist_group("schema_drop_snapshots")

Proven = tuple[Runs, DropEntry]

EMPTY = {"nodes": {}, "sources": {}, "disabled": {}, "macros": {}}
PREVIOUS = {
    **EMPTY,
    "nodes": {
        f"model.project.{name}": {
            "resource_type": "model",
            "schema": schema,
            "alias": name,
            "config": {"materialized": "view"},
            "tags": ["template:sample"],
        }
        for schema, name in (("staging", "old"), ("intermediate", "last"))
    },
    "sources": {"source.project.orders": {"schema": "raw_prune_source"}},
}


@pytest.fixture
def proven(built_runs: Runs) -> Proven:
    context = built_runs.start("chain")
    with context.warehouse.prune_session(write=False) as connection:
        assert connection.execute(
            "select id from raw_prune_source.orders"
        ).fetchall() == [(1,)]
        assert connection.execute("select id from intermediate.last").fetchall() == [
            (1,)
        ]
    return replace(built_runs, warehouse=context.warehouse), DropEntry(
        "reviewed",
        "reviewed removal",
        ("raw_prune_source",),
        (("staging", "old"), ("intermediate", "last")),
    )


def inventory(runs: Runs) -> Catalog:
    with runs.warehouse.prune_session(write=False) as connection:
        return runs.warehouse.prune_catalog(connection)


def relation_inventory(runs: Runs) -> list[tuple[object, ...]]:
    with runs.warehouse.prune_session(write=False) as connection:
        return list(
            connection.execute(
                "select t.table_schema, t.table_name, t.table_type, v.view_definition "
                "from information_schema.tables t left join information_schema.views v "
                "using (table_schema, table_name) where t.table_schema not in "
                "('pg_catalog', 'information_schema') order by 1, 2"
            ).fetchall()
        )


def test_unknown_dependent_preserves_all_candidates(proven: Proven) -> None:
    runs, proof = proven
    warehouse = runs.warehouse
    plan = warehouse.plan_prune(proof, EMPTY, frozenset())
    with warehouse.prune_session(write=True) as connection:
        connection.execute(
            "create view operator.unknown as select * from intermediate.last"
        )
    before = inventory(runs)
    assert ("prune_dependent", "operator.unknown") in warehouse.plan_prune(
        proof, EMPTY, frozenset()
    ).exclusions
    with pytest.raises(WarehouseError, match="prune_changed"):
        warehouse.apply_prune(plan)
    assert inventory(runs) == before
    with warehouse.prune_session(write=True) as connection:
        connection.execute("drop view operator.unknown")
    if warehouse.type == "postgres":
        cases = [
            (
                (
                    "create function operator.order_count() returns bigint "
                    "language sql "
                    "as 'select count(*) from raw_prune_source.orders'",
                ),
                ("drop function operator.order_count()",),
                "select operator.order_count()",
            ),
            (
                (
                    "create function operator.check_orders() returns trigger "
                    "language plpgsql as 'begin new.id := (select count(*) "
                    "from raw_prune_source.orders); return new; end'",
                    "create trigger check_orders before insert on operator.keep "
                    "for each row execute function operator.check_orders()",
                ),
                (
                    "drop trigger check_orders on operator.keep",
                    "drop function operator.check_orders()",
                ),
                "insert into operator.keep values (0) returning id",
            ),
        ]
    else:
        cases = [
            (
                (
                    "create macro operator.m() as table "
                    "select * from raw_prune_source.orders",
                ),
                ("drop macro operator.m",),
                "select count(*) from operator.m()",
            ),
            (
                (
                    "set schema 'raw_prune_source'",
                    "create view operator.unresolved as select * from orders",
                ),
                ("drop view operator.unresolved",),
                "select count(*) from raw_prune_source.orders",
            ),
        ]
    for setup, cleanup, probe in cases:
        with warehouse.prune_session(write=True) as connection:
            for statement in setup:
                connection.execute(statement)
        before_relations = relation_inventory(runs)
        blocked = warehouse.plan_prune(proof, EMPTY, frozenset())
        assert any(
            reason == "prune_unresolved_dependent" for reason, _ in blocked.exclusions
        )
        if warehouse.type == "postgres":
            function = "order_count" if "order_count" in setup[0] else "check_orders"
            assert blocked.exclusions == (
                ("prune_unresolved_dependent", "function operator." + function + "()"),
            )
        else:
            object_name = "operator.m" if "macro" in setup[0] else "operator.unresolved"
            assert blocked.exclusions == (("prune_unresolved_dependent", object_name),)
        with pytest.raises(WarehouseError, match="prune_changed"):
            warehouse.apply_prune(plan)
        assert relation_inventory(runs) == before_relations
        with warehouse.prune_session(write=True) as connection:
            assert connection.execute(probe).fetchone() == (1,)
            for statement in cleanup:
                connection.execute(statement)


def test_proven_stale_views_drop_before_raw_schema_without_cascade(
    proven: Proven,
) -> None:
    runs, proof = proven
    warehouse = runs.warehouse
    before = inventory(runs)
    plan = warehouse.plan_prune(proof, EMPTY, frozenset())
    assert inventory(runs) == before
    with pytest.raises(TypeError):
        plan.current["nodes"] = {}
    with pytest.raises(TypeError):
        plan.current["nodes"]["model.tampered"] = {}
    assert plan.relations[:2] == (("intermediate", "last"), ("staging", "old"))
    assert all(statement.endswith(" RESTRICT") for statement in plan.statements)
    assert plan.statements[0] == 'DROP VIEW IF EXISTS "intermediate"."last" RESTRICT'
    assert plan.statements[-1] == 'DROP SCHEMA IF EXISTS "raw_prune_source" RESTRICT'
    warehouse.apply_prune(plan)
    after = inventory(runs)
    assert set(before.relations) - set(after.relations) == {
        ("intermediate", "last"),
        ("staging", "old"),
        *(
            ("raw_prune_source", table)
            for schema, table in before.relations
            if schema == "raw_prune_source"
        ),
    }
    with warehouse.prune_session(write=False) as connection:
        if warehouse.type == "duckdb":
            assert connection.execute(
                "select current_setting('autoinstall_known_extensions'),"
                " current_setting('autoload_known_extensions')"
            ).fetchone() == (False, False)
        assert warehouse.prune_schema_exists(connection, "staging")
        assert warehouse.prune_schema_exists(connection, "intermediate")
        assert not warehouse.prune_schema_exists(connection, "raw_prune_source")


@pytest.mark.parametrize(
    "change",
    [
        "unknown_table",
        "retained",
        "missing_metadata",
        "malformed",
        "empty_document",
    ],
)
def test_changed_evidence_preserves_all_candidates(proven: Proven, change: str) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    statement = {
        "unknown_table": "create table raw_prune_source.sentinel (id integer)",
        "retained": (
            "create view marts__0123456789ab.dependent as select * from staging.old"
        ),
        "missing_metadata": "drop table raw_prune_source._dlt_version",
        "malformed": (
            "update raw_prune_source._dlt_version set \"schema\" = 'invalid'"
        ),
        "empty_document": (
            'update raw_prune_source._dlt_version set "schema" = '
            '\'{"engine_version":9,"normalizers":[],"tables":{}}\''
        ),
    }[change]
    with warehouse.prune_session(write=True) as connection:
        connection.execute(statement)
    before = inventory(runs)
    if change == "empty_document":
        assert ("prune_unlisted_object", "raw_prune_source.orders") in (
            warehouse.plan_prune(entry, EMPTY, frozenset()).exclusions
        )
    with pytest.raises(WarehouseError, match="prune_changed"):
        warehouse.apply_prune(plan)
    assert inventory(runs) == before


def test_planner_evidence_preserves_all_candidates(proven: Proven) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    before = inventory(runs)
    for change in ("active", "disabled", "uppercase_reference", "current_alias"):
        plan = warehouse.plan_prune(entry, EMPTY, frozenset())
        if change == "active":
            plan = replace(plan, active_pipelines=frozenset({"prune_source"}))
        else:
            node = (
                {"schema": "raw_prune_source", "identifier": "orders"}
                if change in ("disabled", "uppercase_reference")
                else PREVIOUS["nodes"]["model.project.old"]
            )
            if change == "uppercase_reference":
                node["schema"] = "RAW_PRUNE_SOURCE"
            plan = replace(plan, current={**EMPTY, "disabled": {"model.new": [node]}})
            expected = (
                "staging.old" if change == "current_alias" else "raw_prune_source"
            )
            assert any(
                reason == "prune_current_sql" and obj.startswith(expected + " <- ")
                for reason, obj in warehouse.plan_prune(
                    entry, plan.current, frozenset()
                ).exclusions
            ), change
        try:
            with pytest.raises(WarehouseError, match="prune_changed"):
                warehouse.apply_prune(plan)
        except BaseException as error:
            error.add_note(f"case: {change}")
            raise
    assert inventory(runs) == before


@pytest.mark.parametrize(
    "change",
    ["hash", "load_ids", "missing_history", "failed_history", "unlisted_schema"],
)
def test_history_never_widens_the_reviewed_list(proven: Proven, change: str) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    if change in ("hash", "load_ids"):
        statement = (
            "update raw_prune_source._dlt_version set version_hash = 'changed'"
            if change == "hash"
            else "update raw_prune_source._dlt_loads set load_id = 'changed'"
        )
        with warehouse.prune_session(write=True) as connection:
            connection.execute(statement)
    elif change == "missing_history":
        assert (
            runs.connection.execute(
                "update run_step set name='removed_load_evidence' "
                "where kind='dlt_pipeline'"
            ).rowcount
            > 0
        )
    elif change == "failed_history":
        assert (
            runs.connection.execute(
                "update run set status='failed' where id in "
                "(select run_id from run_step where kind='dlt_pipeline')"
            ).rowcount
            > 0
        )
    else:
        with warehouse.prune_session(write=True) as connection:
            connection.execute("create schema raw_unlisted")
            connection.execute("create table raw_unlisted.personal (id integer)")
    before = inventory(runs)
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    warehouse.apply_prune(plan)
    assert not warehouse.plan_prune(entry, EMPTY, frozenset()).statements
    after = inventory(runs)
    assert set(before.relations) - set(after.relations) == set(plan.relations)
    assert ("operator", "keep") in after.relations
    assert ("staging", "keep") in after.relations


def test_injected_identifiers_are_quoted_and_plan_sql_is_not_executed(
    proven: Proven,
) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    before = inventory(runs)
    with pytest.raises(DropsError, match="identifier"):
        warehouse.plan_prune(
            replace(
                entry, relations=(("staging", 'old"; DROP TABLE operator.keep; --'),)
            ),
            EMPTY,
            frozenset(),
        )
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    with pytest.raises(WarehouseError, match="prune_changed"):
        warehouse.apply_prune(replace(plan, statements=("DROP TABLE operator.keep",)))
    assert inventory(runs) == before


def test_warehouse_refuses_protected_drop_targets(proven: Proven) -> None:
    runs, entry = proven
    before = relation_inventory(runs)
    for schema in (
        "marts",
        "serving",
        "pg_catalog",
        "information_schema",
        "main",
        'raw_x"',
        "raw_x.y",
        "../raw_x",
        "marts__0123456789ab",
    ):
        try:
            with pytest.raises(DropsError):
                runs.warehouse.plan_prune(
                    replace(entry, schemas=(schema,)), EMPTY, frozenset()
                )
        except BaseException as error:
            error.add_note(f"case: {schema}")
            raise
    assert relation_inventory(runs) == before


def test_failed_second_drop_rolls_back(
    proven: Proven, monkeypatch: pytest.MonkeyPatch
) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    before = inventory(runs)
    execute = warehouse.prune_drop
    calls = []

    def fail_second(connection: Any, statement: str) -> None:
        calls.append(statement)
        if len(calls) == 2:
            connection.execute("select missing_prune_function()")
        execute(connection, statement)

    monkeypatch.setattr(warehouse, "prune_drop", fail_second)
    with pytest.raises(Exception, match="missing_prune_function"):
        warehouse.apply_prune(plan)
    assert len(calls) == 2
    assert inventory(runs) == before


def test_lost_caller_locks_refuse_apply(proven: Proven) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    before = inventory(runs)
    runs.connection.execute("select pg_advisory_unlock_all()")
    with pytest.raises(WarehouseError, match="locks"):
        warehouse.apply_prune(plan)
    assert inventory(runs) == before


def test_dlt_named_hostile_table_is_quoted_before_drop(proven: Proven) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    hostile = 'x"; create schema pwned; --'
    with warehouse.prune_session(write=True) as connection:
        names = warehouse.dlt_tables(
            connection, "raw_prune_source", warehouse.prune_catalog(connection)
        )
        connection.execute(
            SQL("CREATE TABLE {} (id integer)")
            .format(Identifier("raw_prune_source", hostile))
            .as_string()
        )
        document = json.dumps({"tables": {name: {} for name in (*names, hostile)}})
        connection.execute(
            'UPDATE raw_prune_source._dlt_version SET "schema" = ?'
            if warehouse.type == "duckdb"
            else 'UPDATE raw_prune_source._dlt_version SET "schema" = %s',
            [document],
        )
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert not plan.exclusions
    assert any('"x""; create schema pwned; --"' in sql for sql in plan.statements)
    warehouse.apply_prune(plan)
    with warehouse.prune_session(write=False) as connection:
        assert not warehouse.prune_schema_exists(connection, "pwned")
        assert not warehouse.prune_schema_exists(connection, "raw_prune_source")


@pytest.mark.parametrize("case", ["schema", "relation"])
def test_case_mismatch_keeps_entry_pending(proven: Proven, case: str) -> None:
    runs, _ = proven
    with runs.warehouse.prune_session(write=True) as connection:
        connection.execute('CREATE SCHEMA "RAW_PERSONAL"')
        connection.execute('CREATE TABLE staging."PERSON_T" (id integer)')
    entry = DropEntry(
        "case-sensitive",
        "review",
        ("raw_personal",) if case == "schema" else (),
        () if case == "schema" else (("staging", "person_t"),),
    )
    plan = runs.warehouse.plan_prune(entry, EMPTY, frozenset())
    assert (
        "prune_case_mismatch",
        "RAW_PERSONAL" if case == "schema" else "staging.PERSON_T",
    ) in plan.exclusions
    assert not plan.statements


def test_missing_manifest_sections_and_non_reloadable_shapes_wait(
    proven: Proven,
) -> None:
    runs, entry = proven
    before = inventory(runs)
    for section in ("nodes", "sources", "macros"):
        current = {key: value for key, value in EMPTY.items() if key != section}
        plan = runs.warehouse.plan_prune(entry, current, frozenset())
        assert plan.exclusions == (("prune_manifest", entry.id),), section
        assert not plan.statements, section
    for case in ("empty", "raw_relation"):
        changed = replace(
            entry,
            schemas=(),
            relations=(("raw_prune_source", "orders"),)
            if case == "raw_relation"
            else (),
        )
        try:
            with pytest.raises(DropsError, match=r"schemas|relation"):
                runs.warehouse.plan_prune(changed, EMPTY, frozenset())
        except BaseException as error:
            error.add_note(f"case: {case}")
            raise
    assert inventory(runs) == before


def test_unmatched_manifest_mappings_cannot_change_after_planning(
    proven: Proven,
) -> None:
    runs, entry = proven
    current = {**EMPTY, "nodes": {"model.keep": {"schema": "staging", "alias": "keep"}}}
    plan = runs.warehouse.plan_prune(entry, current, frozenset())
    current["nodes"]["model.keep"]["schema"] = "raw_prune_source"
    assert plan.current["nodes"]["model.keep"]["schema"] == "staging"
    with pytest.raises(TypeError):
        plan.current["nodes"]["model.keep"]["schema"] = "raw_prune_source"


def test_identifier_normalization_has_no_quadratic_space_scan() -> None:
    import subprocess
    import sys

    subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book_runner.warehouses.pruning import "
            "reference_text, mentions; "
            "text = reference_text({'raw_code': 'select' + ' ' * 2000000 + "
            "'1 -- person_old'}); assert mentions('person_old', text)",
        ],
        check=True,
        timeout=60,
    )


@pytest.mark.parametrize(
    "text, expected",
    [
        ("$$person_old$$", True),
        ("$q$person_old$q$", True),
        ('from"person_old"x', True),
        ('pers"on_"old', True),
        (r"from\nperson_old", True),
        ("person_old$more", False),
        ("person_old_v2", False),
    ],
)
def test_literal_name_boundaries(text: str, expected: bool) -> None:
    from metrics_book_runner.warehouses.pruning import mentions

    assert mentions("person_old", text) is expected


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_row_type_dependencies_survive_a_large_catalog(proven: Proven) -> None:
    runs, entry = proven
    warehouse = runs.warehouse
    with warehouse.prune_session(write=True) as connection:
        for number in range(1000):
            connection.execute(
                SQL("create table {} (id integer)").format(
                    Identifier("operator", "catalog_" + str(number))
                )
            )
        connection.execute(
            "create table operator.person_column (source raw_prune_source.orders)"
        )
        connection.execute(
            "create function operator.person_function(raw_prune_source.orders) "
            "returns bigint language sql begin atomic select ($1).id; end"
        )
        connection.execute(
            "create view operator.person_view as select id from raw_prune_source.orders"
        )
    with warehouse.prune_session(write=False) as connection:
        connection.execute("set local statement_timeout='5s'")
        catalog = warehouse.prune_catalog(connection)
    assert ("raw_prune_source", "orders") in catalog.dependencies[
        ("operator", "person_column")
    ]
    assert any(
        "operator.person_function" in name and ("raw_prune_source", "orders") in targets
        for (_, name), targets in catalog.dependencies.items()
    )
    assert ("raw_prune_source", "orders") in catalog.dependencies[
        ("operator", "person_view")
    ]
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert ("prune_dependent", "operator.person_column") in plan.exclusions
    assert ("prune_dependent", "operator.person_view") in plan.exclusions
    assert not plan.statements
    with warehouse.prune_session(write=False) as connection:
        assert connection.execute(
            "select id from raw_prune_source.orders"
        ).fetchall() == [(1,)]


@pytest.mark.parametrize("job_project", ["postgres"], indirect=True)
def test_only_the_trusted_publication_functions_escape_the_dependent_scan(
    proven: Proven,
) -> None:
    # pg_get_functiondef prints RETURNS, so a table named returns matches any
    # function's definition text, including the sealed freeze and prune.
    runs, proof = proven
    warehouse = runs.warehouse
    entry = DropEntry(
        proof.id,
        proof.reason,
        proof.schemas,
        (*proof.relations, ("staging", "returns")),
    )
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create table staging.returns (id integer)")
    assert warehouse.plan_prune(entry, EMPTY, frozenset()).exclusions == ()

    with warehouse.prune_session(write=True) as connection:
        connection.execute(
            "create view operator.returns_view as select id from staging.returns"
        )
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert ("prune_dependent", "operator.returns_view") in plan.exclusions
    assert not plan.statements
    with warehouse.prune_session(write=True) as connection:
        connection.execute("drop view operator.returns_view")

    # The project's own function is scanned, even under a trusted function's name.
    with warehouse.prune_session(write=True) as connection:
        connection.execute(
            "create function operator.freeze() returns bigint language sql "
            "begin atomic select count(*) from staging.returns; end"
        )
    plan = warehouse.plan_prune(entry, EMPTY, frozenset())
    assert ("prune_dependent", "operator.freeze") in plan.exclusions
    assert not plan.statements

    # The exclusion is safe only while a project cannot meet its two conditions.
    for statement in (
        "create function publication_control.planted() returns integer "
        "language sql return 1",
        "alter function operator.freeze() owner to warehouse_publication",
    ):
        with (
            pytest.raises(psycopg.errors.InsufficientPrivilege),
            warehouse.prune_session(write=True) as connection,
        ):
            connection.execute(statement)


def test_sql_literal_openers_have_real_boundaries(proven: Proven) -> None:
    runs, entry = proven
    before = inventory(runs)
    for text, waits in (
        (r"['grep', '-e', 'x']; newline = '\n'", False),
        (r"format = '%e'; newline = '\n'", False),
        (r"mapping = {'e': 1}; newline = '\n'", False),
        (r"label = 'Entrée'; newline = '\n'", False),
        (r"A README with 'e' and C:\data", False),
        ('label = "menu&"', False),
        (r"E'/*''*/ select person\x5fold'", True),
        ("E''\n" + r"'select person\x5fold'", True),
        ('select U&"unrelated"', True),
        ("select U&'unrelated'", True),
    ):
        plan = runs.warehouse.plan_prune(
            entry, {**EMPTY, "project_files": {"jobs/tool.py": text}}, frozenset()
        )
        if waits:
            assert set(plan.exclusions) == {
                ("prune_unicode_identifier", target + " <- jobs/tool.py")
                for target in ("raw_prune_source", "staging.old", "intermediate.last")
            }, text
            assert not plan.statements, text
        else:
            assert plan.exclusions == (), text
            assert plan.statements, text
    assert inventory(runs) == before


@pytest.mark.parametrize("form", ["unclosed", "handlebars"])
def test_jinja_comment_matching_has_a_wall_clock_bound(form: str) -> None:
    import subprocess
    import sys

    subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book_runner.warehouses.pruning import "
            "reference_text, mentions; "
            "import sys; "
            "raw = ('{# ' * 400000).ljust(2 * 1024 * 1024) "
            "if sys.argv[1] == 'unclosed' "
            "else ('{{#if}}' * 400000).ljust(4 * 1024 * 1024); "
            "text = reference_text({'raw_code': raw}); "
            "assert not mentions('person_old', text); "
            "assert mentions('person_old', text + ' person_old')",
            form,
        ],
        check=True,
        timeout=60,
    )
