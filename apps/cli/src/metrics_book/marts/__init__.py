"""Read marts a local build wrote: how each is laid out, and how two builds differ.

A local build is the dev harness's (`metrics_book.dbt_rules.harness`): always DuckDB
with external Parquet marts, whatever warehouse the project deploys to, so reading
its files here knows no deployed warehouse. Compare and layout return no row
values, only counts, column names and types, and sums' relative differences: a
project's own build holds its own data. A failed build (marts.build_failed)
passes on dbt's own output, as mb check --all does, which can quote a value.
"""

from collections.abc import Sequence
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

import duckdb

PARQUET = "*.parquet"


@dataclass(frozen=True)
class DateOrder:
    column: str
    # Row groups whose dates start before the previous row group's end. Zero means
    # the file is in this column's order, so a date filter skips row groups.
    overlapping_row_groups: int

    @property
    def ordered(self) -> bool:
        return self.overlapping_row_groups == 0


@dataclass(frozen=True)
class MartLayout:
    name: str
    rows: int
    row_groups: int
    bytes: int
    dates: tuple[DateOrder, ...]

    @property
    def sorted_by(self) -> str | None:
        """The first date column the row groups are in order of, when there is
        more than one row group to skip."""
        if self.row_groups < 2:
            return None
        return next((date.column for date in self.dates if date.ordered), None)

    def document(self) -> dict[str, object]:
        return {
            "name": self.name,
            "rows": self.rows,
            "row_groups": self.row_groups,
            "bytes": self.bytes,
            "sorted_by": self.sorted_by,
            "dates": [
                {
                    "column": date.column,
                    "ordered": date.ordered,
                    "overlapping_row_groups": date.overlapping_row_groups,
                }
                for date in self.dates
            ],
        }


def mart_files(directory: Path) -> list[Path]:
    return sorted(directory.glob(PARQUET))


class MartUnreadableError(Exception):
    """DuckDB could not read a mart. Holds the mart's name and the error's class,
    never its message: a conversion error quotes the value it failed on."""

    def __init__(self, name: str, error: duckdb.Error) -> None:
        super().__init__(name)
        self.name = name
        self.kind = type(error).__name__


def _connect() -> duckdb.DuckDBPyConnection:
    connection = duckdb.connect()
    # Reads only the files named; never a URL, an extension or another database.
    connection.execute("set autoinstall_known_extensions = false")
    connection.execute("set autoload_known_extensions = false")
    return connection


def mart_layout(path: Path, connection: duckdb.DuckDBPyConnection) -> MartLayout:
    file = str(path)
    rows, row_groups = connection.execute(
        "select coalesce(sum(num_rows), 0), count(*) "
        "from (select distinct row_group_id, row_group_num_rows as num_rows "
        "from parquet_metadata(?))",
        [file],
    ).fetchone() or (0, 0)
    columns = [
        name
        for (name,) in connection.execute(
            "select name from parquet_schema(?) "
            "where converted_type = 'DATE' or logical_type like '%Date%' "
            "order by name",
            [file],
        ).fetchall()
    ]
    dates = []
    for column in columns:
        ranges = connection.execute(
            "select stats_min, stats_max from parquet_metadata(?) "
            "where path_in_schema = ? and stats_min is not null "
            "order by row_group_id",
            [file, column],
        ).fetchall()
        # ISO dates compare as text in date order.
        overlapping = sum(
            1 for previous, current in pairwise(ranges) if current[0] < previous[1]
        )
        dates.append(DateOrder(column, overlapping))
    return MartLayout(
        path.stem, int(rows), int(row_groups), path.stat().st_size, tuple(dates)
    )


def mart_layouts(directory: Path) -> list[MartLayout]:
    with _connect() as connection:
        layouts = []
        for path in mart_files(directory):
            try:
                layouts.append(mart_layout(path, connection))
            except duckdb.Error as error:
                raise MartUnreadableError(path.stem, error) from None
        return layouts


def column_names(directory: Path) -> set[str]:
    """Every column name of the folder's marts: schema, never a row."""
    names: set[str] = set()
    with _connect() as connection:
        for path in mart_files(directory):
            try:
                names.update(
                    name
                    for (name,) in connection.execute(
                        "select column_name "
                        "from (describe select * from read_parquet(?))",
                        [str(path)],
                    ).fetchall()
                )
            except duckdb.Error as error:
                raise MartUnreadableError(path.stem, error) from None
    return names


# Two doubles closer than this, relative to the larger, are the same number summed
# in another order: DuckDB's parallel sums move a double's last digits.
TOLERANCE = 1e-12
DOUBLES = ("DOUBLE", "FLOAT")
NUMERIC = ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", *DOUBLES)
# Characters DuckDB reads as a glob in a file path.
GLOB = frozenset("*?[")


def glob_free(path: Path) -> bool:
    return not GLOB & set(str(path))


@dataclass(frozen=True)
class ColumnDifference:
    column: str
    # Values of this column in one build and not the other, counted as a multiset.
    only_in_a: int
    only_in_b: int
    # For a column numeric in both builds: |sum(b) - sum(a)| / |sum(a)|.
    sum_relative_difference: float | None = None


@dataclass(frozen=True)
class MartDifference:
    name: str
    rows_a: int | None
    rows_b: int | None
    only_in_a: int = 0
    only_in_b: int = 0
    columns_only_in_a: tuple[str, ...] = ()
    columns_only_in_b: tuple[str, ...] = ()
    columns: tuple[ColumnDifference, ...] = field(default_factory=tuple)
    # Columns in both builds with another type in each: (column, type a, type b).
    # Their values are compared as text.
    columns_retyped: tuple[tuple[str, str, str], ...] = ()
    # Every row pairs with one in the other build, every column but a double is
    # equal, and every double is within TOLERANCE of its pair.
    within_tolerance: bool = False
    # Columns the caller named as made at load, such as dlt's _dlt_id, that
    # changed while nothing else moved beyond TOLERANCE.
    same_apart_from: tuple[str, ...] = ()

    @property
    def same(self) -> bool:
        return (
            self.rows_a == self.rows_b
            and not self.only_in_a
            and not self.only_in_b
            and not self.columns_only_in_a
            and not self.columns_only_in_b
            and not self.columns_retyped
        )

    @property
    def verdict(self) -> str:
        if self.same:
            return "same"
        if self.within_tolerance:
            return "summation_noise"
        if self.same_apart_from:
            return "same_apart_from"
        return "differs"

    def document(self) -> dict[str, object]:
        return {
            "name": self.name,
            "verdict": self.verdict,
            "same": self.same,
            "summation_noise": self.verdict == "summation_noise",
            "same_apart_from": list(self.same_apart_from),
            "rows_a": self.rows_a,
            "rows_b": self.rows_b,
            "rows_only_in_a": self.only_in_a,
            "rows_only_in_b": self.only_in_b,
            "columns_only_in_a": list(self.columns_only_in_a),
            "columns_only_in_b": list(self.columns_only_in_b),
            "columns_retyped": [
                {"column": column, "type_a": type_a, "type_b": type_b}
                for column, type_a, type_b in self.columns_retyped
            ],
            "columns": [
                {
                    "column": each.column,
                    "values_only_in_a": each.only_in_a,
                    "values_only_in_b": each.only_in_b,
                    "sum_relative_difference": each.sum_relative_difference,
                }
                for each in self.columns
            ],
        }


def _quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _count(
    connection: duckdb.DuckDBPyConnection, sql: str, files: Sequence[str]
) -> int:
    (value,) = connection.execute(sql, list(files)).fetchone() or (0,)
    return int(value)


def _numeric(kind: str) -> bool:
    return kind.upper().startswith((*NUMERIC, "DECIMAL"))


class _Pair:
    """Two builds of one mart, read only as counts. Only paths without glob
    characters reach here (glob_free), so each names one file."""

    def __init__(self, a: Path, b: Path, connection: duckdb.DuckDBPyConnection) -> None:
        self.files = [str(a), str(b)]
        self.connection = connection
        self.schema = [
            dict(
                connection.execute(
                    "select column_name, column_type "
                    "from (describe select * from read_parquet(?))",
                    [file],
                ).fetchall()
            )
            for file in self.files
        ]
        first, second = self.schema
        self.shared = [column for column in first if column in second]
        # A changed type is compared as text, never cast to the other type: that
        # cast can fail, and DuckDB's message quotes the value it failed on.
        self.retyped = tuple(
            (column, first[column], second[column])
            for column in self.shared
            if first[column] != second[column]
        )
        self.doubles = {
            column
            for column in self.shared
            if first[column].upper() in DOUBLES and second[column].upper() in DOUBLES
        }
        self.rows = [
            _count(connection, "select count(*) from read_parquet(?)", [file])
            for file in self.files
        ]

    def expression(self, column: str) -> str:
        retyped = {name for name, _, _ in self.retyped}
        quoted = _quoted(column)
        return f"{quoted}::varchar" if column in retyped else quoted

    def only(self, columns: Sequence[str], first: int) -> int:
        """Rows of one build, over these columns, missing from the other's."""
        if not columns:
            return self.rows[first]
        listed = ", ".join(self.expression(column) for column in columns)
        return _count(
            self.connection,
            f"select count(*) from (select {listed} from read_parquet(?) "
            f"except all select {listed} from read_parquet(?))",
            [self.files[first], self.files[1 - first]],
        )

    def equal(self, columns: Sequence[str]) -> bool:
        return (
            bool(columns)
            and self.rows[0] == self.rows[1]
            and not self.only(columns, 0)
            and not self.only(columns, 1)
        )

    def within_tolerance(self, columns: Sequence[str]) -> bool:
        """Each row pairs with one of the other build's by every column but the
        doubles, and each double is within TOLERANCE of its pair's."""
        doubles = [column for column in columns if column in self.doubles]
        keys = [column for column in columns if column not in self.doubles]
        if not doubles or self.rows[0] != self.rows[1]:
            return False
        if keys and (self.only(keys, 0) or self.only(keys, 1)):
            return False
        key_list = [
            self.expression(column) + f" as k{i}" for i, column in enumerate(keys)
        ]
        double_list = [
            _quoted(column) + f" as d{i}" for i, column in enumerate(doubles)
        ]
        partition = (
            "partition by " + ", ".join(f"k{i}" for i in range(len(keys)))
            if keys
            else ""
        )
        order = ", ".join(f"d{i}" for i in range(len(doubles)))
        numbered = (
            f"select {', '.join(key_list + double_list)}, "
            f"row_number() over ({partition} order by {order}) as row_in_key "
            "from read_parquet(?)"
        )
        joined = " and ".join(
            [f"a.k{i} is not distinct from b.k{i}" for i in range(len(keys))]
            + ["a.row_in_key = b.row_in_key"]
        )
        # Close only when both are NULL, both are equal, or both are numbers,
        # neither NaN, within TOLERANCE. A NULL or NaN on one side makes the
        # comparison NULL or (in DuckDB, where NaN equals NaN) true, so each
        # branch is coalesced and NaN is kept out of the tolerance.
        close = " and ".join(
            f"((a.d{i} is null and b.d{i} is null)"
            f" or coalesce(a.d{i} = b.d{i}, false)"
            f" or coalesce(not isnan(a.d{i}) and not isnan(b.d{i})"
            f" and abs(a.d{i} - b.d{i}) <= "
            f"{TOLERANCE} * greatest(abs(a.d{i}), abs(b.d{i})), false))"
            for i in range(len(doubles))
        )
        paired, apart = self.connection.execute(
            f"with a as ({numbered}), b as ({numbered}) "
            f"select count(*), count(*) filter (where ({close}) is not true) "
            f"from a inner join b on {joined}",
            self.files,
        ).fetchone() or (0, 1)
        return bool(paired == self.rows[0] and apart == 0)

    def sums(self, column: str) -> float | None:
        if not all(_numeric(schema[column]) for schema in self.schema):
            return None
        quoted = _quoted(column)
        total_a, total_b = self.connection.execute(
            f"select (select sum({quoted})::double from read_parquet(?)), "
            f"(select sum({quoted})::double from read_parquet(?))",
            self.files,
        ).fetchone() or (None, None)
        if total_a is None or total_b is None:
            return None
        if total_a == total_b:
            return 0.0
        return float(abs(total_b - total_a) / max(abs(total_a), 1e-300))


def compare_mart(
    name: str,
    a: Path | None,
    b: Path | None,
    connection: duckdb.DuckDBPyConnection,
    regenerated: frozenset[str] = frozenset(),
) -> MartDifference:
    """regenerated names columns the caller knows are made at load: a mart where
    only they changed is same_apart_from them. Nothing in the data tells such an
    id from a real rewrite of a distinct column, so only the caller names them."""
    if a is None or b is None:
        rows = {
            key: _count(connection, "select count(*) from read_parquet(?)", [str(p)])
            for key, p in (("a", a), ("b", b))
            if p is not None
        }
        return MartDifference(name, rows.get("a"), rows.get("b"))
    pair = _Pair(a, b, connection)
    first, second = pair.schema
    only_a, only_b = pair.only(pair.shared, 0), pair.only(pair.shared, 1)
    columns: list[ColumnDifference] = []
    if only_a or only_b or pair.rows[0] != pair.rows[1]:
        for column in pair.shared:
            in_a, in_b = pair.only([column], 0), pair.only([column], 1)
            if in_a or in_b:
                columns.append(ColumnDifference(column, in_a, in_b, pair.sums(column)))
    same_columns = list(first) == list(second) and not pair.retyped
    within = same_columns and bool(columns) and pair.within_tolerance(pair.shared)
    apart: tuple[str, ...] = ()
    if same_columns and columns and not within:
        named = tuple(each.column for each in columns if each.column in regenerated)
        rest = [column for column in pair.shared if column not in named]
        if named and rest and (pair.equal(rest) or pair.within_tolerance(rest)):
            apart = named
    return MartDifference(
        name,
        pair.rows[0],
        pair.rows[1],
        only_a,
        only_b,
        tuple(c for c in first if c not in second),
        tuple(c for c in second if c not in first),
        tuple(columns),
        pair.retyped,
        within,
        apart,
    )


def compare_marts(
    a: Path, b: Path, regenerated: frozenset[str] = frozenset()
) -> list[MartDifference]:
    files_a = {path.stem: path for path in mart_files(a)}
    files_b = {path.stem: path for path in mart_files(b)}
    with _connect() as connection:
        differences = []
        for name in sorted(files_a | files_b):
            try:
                differences.append(
                    compare_mart(
                        name,
                        files_a.get(name),
                        files_b.get(name),
                        connection,
                        regenerated,
                    )
                )
            except duckdb.Error as error:
                raise MartUnreadableError(name, error) from None
        return differences
