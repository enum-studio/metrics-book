import subprocess
import textwrap
from collections.abc import Mapping, Sequence
from pathlib import Path

import duckdb
import pytest
from jobs.snapshot_support import phase
from psycopg.sql import SQL

from metrics_book_runner.warehouses import WarehouseError, native
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse
from metrics_book_runner.warehouses.pruning import PruneBlockerError

VIEW_QUERIES = [
    ("plain", "select * from raw_s.orders"),
    ("quoted", 'select * from "raw_s"."orders"'),
    ("upper", "select * from RAW_S.ORDERS"),
    ("catalog", "select * from build.raw_s.orders"),
    ("scalar_sub", "select (select max(id) from raw_s.orders) m"),
    ("where_in", "select 1 a where 1 in (select id from raw_s.orders)"),
    ("exists", "select 1 a where exists (select 1 from raw_s.orders)"),
    (
        "lateral",
        "select * from (values (1)) v(a), lateral (select * from raw_s.orders) l",
    ),
    ("union", "select 1 id union all select id from raw_s.orders"),
    ("cte", "with c as (select * from raw_s.orders) select * from c"),
    (
        "recursive",
        "with recursive c(i) as (select id from raw_s.orders "
        "union all select i+1 from c where i<1) select * from c",
    ),
    ("from_first", "from raw_s.orders"),
    ("from_first_sub", "select 1 a where 1 in (from raw_s.orders select id)"),
    ("query_table", "select * from query_table('raw_s.orders')"),
    ("query", "select * from query('select * from raw_s.orders')"),
    ("pivot_stmt", "pivot raw_s.orders on id using count(*)"),
    ("pivot_sub", "select * from (pivot raw_s.orders on id using count(*))"),
    ("pivot_clause", "select * from raw_s.orders pivot (count(*) for id in (1))"),
    ("unpivot", "select * from (unpivot raw_s.orders on id into name n value v)"),
    ("summarize_sub", "select * from (summarize raw_s.orders)"),
    ("describe_sub", "select * from (describe raw_s.orders)"),
    ("show_sub", "select * from (show raw_s.orders)"),
    ("tablesample", "select * from raw_s.orders tablesample 10%"),
    ("positional", "select * from (values (1)) v(a) positional join raw_s.orders"),
    ("asof", "select * from (values (1)) v(a) asof join raw_s.orders t on v.a>=t.id"),
    ("in_tablefunc_sub", "select * from range((select count(*) from raw_s.orders))"),
    ("unnest_sub", "select unnest((select list(id) from raw_s.orders)) x"),
    ("order_by_sub", "select 1 a order by (select max(id) from raw_s.orders)"),
    ("values_sub", "select * from (values ((select max(id) from raw_s.orders))) v(a)"),
    ("list_comp", "select [x for x in (select list(id) from raw_s.orders)] l"),
    ("array_sub", "select array(select id from raw_s.orders) l"),
    ("case_sub", "select case when (select count(*) from raw_s.orders)>0 then 1 end c"),
    ("view_on_view", "select * from main.base_view"),
    ("join_using", "select * from staging.keep join raw_s.orders using (id)"),
    ("read_parquet_plus", "select * from read_parquet('{P}') p, raw_s.orders"),
    (
        "information_schema",
        "select * from information_schema.tables where table_schema='raw_s'",
    ),
    ("duckdb_tables", "select * from duckdb_tables()"),
    ("unnest_select", "select unnest((select list(id) from raw_s.orders)) x"),
    ("unnest_from", "select * from unnest((select list(id) from raw_s.orders)) t(x)"),
    (
        "generate_series",
        "select * from generate_series(1,(select count(*) from raw_s.orders)) t(x)",
    ),
    ("coalesce_sub", "select coalesce((select max(id) from raw_s.orders),0) x"),
    ("struct_sub", "select struct_pack(a := (select max(id) from raw_s.orders)) x"),
    ("list_literal_sub", "select [(select max(id) from raw_s.orders)] x"),
    ("map_sub", "select map([1],[(select max(id) from raw_s.orders)]) x"),
    ("len_sub", "select len((select list(id) from raw_s.orders)) x"),
    (
        "list_transform_sub",
        "select list_transform((select list(id) from raw_s.orders), lambda x: x+1) y",
    ),
    (
        "explode_alias",
        "select unnest((select list(id) from raw_s.orders), recursive := true) x",
    ),
    (
        "having_sub",
        "select 1 a group by 1 having (select max(id) from raw_s.orders) > 0",
    ),
    (
        "qualify_sub",
        "select 1 a qualify row_number() over () = (select max(id) from raw_s.orders)",
    ),
    (
        "window_sub",
        "select row_number() over (order by (select max(id) from raw_s.orders)) r",
    ),
    ("limit_sub", "select 1 a limit (select count(*) from raw_s.orders)"),
    (
        "join_on_sub",
        "select * from staging.keep k join staging.keep j on "
        "k.id = (select max(id) from raw_s.orders)",
    ),
    (
        "from_unnest_lateral",
        "select * from staging.keep k, unnest((select list(id) "
        "from raw_s.orders)) u(x)",
    ),
    (
        "cross_lateral_unnest",
        "select * from staging.keep k cross join lateral "
        "unnest((select list(id) from raw_s.orders)) u(x)",
    ),
    (
        "subquery_in_cte_unnest",
        "with c as (select unnest((select list(id) from "
        "raw_s.orders)) x) select * from c",
    ),
]


def test_every_view_form_blocks_its_raw_dependency(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    failures: list[str] = []
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create schema raw_s")
        connection.execute("create table raw_s.orders(id integer)")
        connection.execute("insert into raw_s.orders values (1)")
        connection.execute("create schema staging")
        connection.execute("create table staging.keep(id integer)")
        connection.execute("create view main.base_view as select * from raw_s.orders")
        path = tmp_path / "sample.parquet"
        connection.execute("copy (select 1 a) to ? (format parquet)", [str(path)])
    refused = ("pivot_stmt", "pivot_sub")
    # An error ends DuckDB's transaction, so each of these has a session of its own.
    for name in refused:
        with (
            phase(failures, name),
            pytest.raises(duckdb.ParserException, match="cannot be used in views"),
            warehouse.prune_session(write=True) as connection,
        ):
            connection.execute(
                SQL("CREATE VIEW main.probe AS {}")
                .format(SQL(dict(VIEW_QUERIES)[name]))
                .as_string()
            )
    with warehouse.prune_session(write=True) as connection:
        for name, template in VIEW_QUERIES:
            if name in refused:
                continue
            with phase(failures, name):
                query = template.replace("{P}", path.as_posix())
                try:
                    connection.execute(
                        SQL("CREATE VIEW main.probe AS {}")
                        .format(SQL(query))
                        .as_string()
                    )
                    try:
                        catalog = warehouse.prune_catalog(connection)
                    except WarehouseError as error:
                        assert str(error) == "prune_unresolved_dependent"
                    else:
                        pending = set(
                            catalog.dependencies.get(("main", "probe"), frozenset())
                        )
                        seen: set[tuple[str, str]] = set()
                        while pending - seen:
                            relation = (pending - seen).pop()
                            seen.add(relation)
                            pending.update(catalog.dependencies.get(relation, ()))
                        assert ("raw_s", "orders") in seen, name
                    assert connection.execute(
                        "select * from raw_s.orders"
                    ).fetchall() == [(1,)]
                finally:
                    connection.execute("drop view if exists main.probe")
        # Inside, since one error ends the session and its own refusal would hide this.
        assert not failures, "\n".join(failures)


def test_a_session_after_an_error_never_ends_as_if_it_had_saved(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    with (
        pytest.raises(native.WarehouseRefusalError),
        warehouse.prune_session(write=True) as connection,
    ):
        connection.execute("create table main.kept(id integer)")
        assert connection.execute("select * from main.kept").fetchall() == []
        with pytest.raises(duckdb.CatalogException):
            connection.execute("select * from main.nowhere")
    with (
        pytest.raises(duckdb.CatalogException),
        warehouse.prune_session(write=True) as connection,
    ):
        connection.execute("select * from main.kept")


def test_cte_names_do_not_become_phantom_relations(tmp_path: Path) -> None:
    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create table main.person(id integer)")
        connection.execute(
            "create view main.probe as with person as (select 1 id) "
            "select * from person"
        )
        assert (
            warehouse.prune_catalog(connection).dependencies[("main", "probe")]
            == frozenset()
        )


def test_parser_refusal_blocks_the_drop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book_runner.identity import launch_child
    from metrics_book_runner.warehouses import native

    warehouse = DuckdbWarehouse(
        build_path=tmp_path / "build.duckdb", marts=tmp_path / "marts"
    )
    failures: list[str] = []
    with warehouse.prune_session(write=True) as connection:
        connection.execute("create schema staging")
        connection.execute("create table staging.person_old as select 42 as id")
        connection.execute("create schema operator")
    for failure in ("parse_error", "not_query", "deep"):
        with warehouse.prune_session(write=True) as connection:
            expression = (
                SQL("").join(
                    [SQL("coalesce(")] * 100 + [SQL("id")] + [SQL(",0)")] * 100
                )
                if failure == "deep"
                else SQL("id")
            )
            connection.execute(
                SQL(
                    "create view operator.person_view as select {} as id from "
                    "staging.person_old"
                )
                .format(expression)
                .as_string()
            )
        with monkeypatch.context() as patch:
            bootstrap = """
    import sys, sqlglot
    from metrics_book_runner.warehouses import native, native_child
    parse = sqlglot.parse_one
    failure = sys.argv[1]
    def injected_parse(text, **kwargs):
        if 'operator.person_view' not in text.casefold().replace('"', ''):
            return parse(text, **kwargs)
        if failure == 'parse_error':
            raise sqlglot.errors.ParseError('forced parser refusal')
        return sqlglot.exp.Literal.number(1)
    sqlglot.parse_one = injected_parse
    native_child.main(sys.argv[2:])
    """

            def launch_parser_fault(
                argv: Sequence[str],
                environment: Mapping[str, str],
                *,
                stdin: int,
                stderr: int,
                bootstrap: str = bootstrap,
                failure: str = failure,
            ) -> tuple[subprocess.Popen[bytes], set[int]]:
                return launch_child(
                    [
                        argv[0],
                        "-I",
                        "-c",
                        textwrap.dedent(bootstrap),
                        failure,
                        *argv[4:],
                    ],
                    environment,
                    stdin=stdin,
                    stderr=stderr,
                )

            patch.setattr(native, "launch_child", launch_parser_fault)
            if failure == "deep":
                patch.setattr(native, "launch_child", launch_child)
            with (
                warehouse.prune_session(write=True) as connection,
                phase(failures, failure),
            ):
                with pytest.raises(
                    PruneBlockerError, match="prune_unresolved_dependent"
                ) as refusal:
                    warehouse.prune_catalog(connection)
                assert refusal.value.object == "operator.person_view"
        with warehouse.prune_session(write=True) as connection:
            connection.execute("drop view operator.person_view")
    assert not failures, "\n".join(failures)
