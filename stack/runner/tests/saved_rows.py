"""What real runs wrote in Postgres, saved once and put back for each test."""

from collections.abc import Mapping
from dataclasses import dataclass

import psycopg
from psycopg.sql import SQL, Identifier
from testkit.postgres import Database


def table_digests(database: Database) -> dict[str, str]:
    """A digest of the rows of each table, by the table's name."""
    with psycopg.connect(database.url("postgres")) as connection:
        names = connection.execute(
            "select tablename from pg_tables where schemaname = 'public'"
        ).fetchall()
        digests = {}
        for (name,) in names:
            row = connection.execute(
                SQL(
                    "select md5(coalesce(string_agg(t::text, '' "
                    "order by t::text), '')) from {} t"
                ).format(Identifier(name))
            ).fetchone()
            assert row is not None
            digests[str(name)] = str(row[0])
    return digests


@dataclass(frozen=True)
class SavedRows:
    """Every row of each table that the runs wrote to."""

    rows: Mapping[str, bytes]

    @classmethod
    def since(cls, database: Database, before: Mapping[str, str]) -> "SavedRows":
        """Saves the tables whose rows are not those of before (table_digests)."""
        after = table_digests(database)
        saved = {}
        with psycopg.connect(database.url("postgres")) as connection:
            for name in sorted(after):
                if after[name] == before.get(name):
                    continue
                with connection.cursor().copy(
                    SQL("copy {} to stdout").format(Identifier(name))
                ) as copy:
                    saved[name] = b"".join(bytes(part) for part in copy)
        return cls(saved)

    def restore(self, database: Database) -> None:
        """Makes each of those tables hold its saved rows and no other."""
        with psycopg.connect(database.url("postgres")) as connection:
            # The rows were checked when the runs wrote them, by the triggers and
            # keys that would now ask who writes and in which order.
            connection.execute("set local session_replication_role = replica")
            for name in self.rows:
                connection.execute(SQL("delete from {}").format(Identifier(name)))
            for name, rows in self.rows.items():
                with connection.cursor().copy(
                    SQL("copy {} from stdin").format(Identifier(name))
                ) as copy:
                    copy.write(rows)
