import string
from string import Template
from textwrap import dedent

import psycopg
from psycopg import sql
from psycopg.sql import SQL, Identifier

from metrics_book_runner.warehouses import ddl

QUERY = "select {}"


def formatted(cursor, table, name):
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(f"select * from {table}")
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("select * from %s" % table)
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("select * from {}".format(table))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("select * from " + table)
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.executemany(f"insert into {table} values (%s)", [(name,)])
    # ruleid: no-sql-built-by-string-formatting-python
    psycopg.connect().execute(f"drop table {table}")


def built_first(cursor, table):
    query = f"select * from {table}"
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(query)


def other_string_builders(cursor, table, template, separator):
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("".join(["select ", table]))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", ("".join(["user_", table]),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(str.format("select {}", table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (str.format("user_{}", table),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(str.format_map("select {table}", {"table": table}))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (str.format_map("user_{table}", {"table": table}),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(str.join("", ["select ", table]))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (str.join("", ["user_", table]),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(string.Formatter().format("select {}", table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (string.Formatter().format("user_{}", table),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(string.Formatter().vformat("select {}", (table,), {}))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (string.Formatter().vformat("user_{}", (table,), {}),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(dedent("select {}").format(table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (dedent("user_{}").format(table),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(template.format_map({"table": table}))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (template.format_map({"table": table}),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(QUERY.format(table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (QUERY.format(table),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(separator.join(["select ", table]))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (separator.join(["user_", table]),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("select {table}".format_map({"table": table}))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", ("user_{table}".format_map({"table": table}),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(string.Template("select $table").substitute(table=table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(
        "select %s", (string.Template("user_$table").substitute(table=table),)
    )
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(Template("select $table").safe_substitute(table=table))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (Template("user_$table").safe_substitute(table=table),))
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(template % table)
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select %s", (template % table,))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(
        sql.SQL("select {}").format(sql.SQL(",").join([sql.Identifier(table)]))
    )


def quote_before_sink(cursor, table):
    # Preserve the probe's spelling and adjacent literals that lose AST wrappers.
    x = f"\{'"'}"  # noqa: W605
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute("select " f"{table}")  # fmt: skip
    return x


def safe(cursor, table, name):
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select * from users where name = %s", (name,))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute("select 1")
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(sql.SQL("select * from {}").format(sql.Identifier(table)))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(sql.SQL("select * from {}").format(sql.Identifier("orders_" + name)))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(
        sql.SQL("select * from users where name = {}").format(
            sql.Literal("user_" + name)
        )
    )
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(SQL("select * from {}").format(Identifier(table)))
    # ok: no-sql-built-by-string-formatting-python
    cursor.execute(
        SQL("select {} from orders").format(SQL(", ").join([Identifier(table)]))
    )
    # ok: no-sql-built-by-string-formatting-python
    print(f"loaded {table}")


def sanitizer_does_not_hide_adjacent_value(cursor, value, table):
    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(sql.SQL(f"select {value}").format(Identifier(table)))


def local_literal_is_not_a_sanitizer(cursor, value):
    def Literal(value):  # noqa: N802
        return value

    # ruleid: no-sql-built-by-string-formatting-python
    cursor.execute(Literal(f"select {value}"))


def parquet(con, table, path):
    # ruleid: no-sql-built-by-string-formatting-python
    ddl.copy_to_parquet(con, f"select * from {table}", path)
    # ruleid: no-sql-built-by-string-formatting-python
    ddl.copy_to_parquet(con, query=f"select * from {table}", target=path)
    # ok: no-sql-built-by-string-formatting-python
    ddl.copy_to_parquet(con, "select * from orders where id = $id", path, {"id": 1})
    # ruleid: no-sql-built-by-string-formatting-python
    ddl.create_view_as(con, "marts", "orders", f"select * from {table}")
    # ruleid: no-sql-built-by-string-formatting-python
    ddl.create_view_as(con, "marts", "orders", body="select * from " + table)
    # ruleid: no-sql-built-by-string-formatting-python
    ddl.equals_bound(con, f"({table})", 1)
    # ok: no-sql-built-by-string-formatting-python
    ddl.equals_bound(con, "map {1: 'a'}", 1)
