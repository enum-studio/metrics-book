"""Read marts a local build wrote: how each is laid out, and how two builds differ.

A local build is the dev harness's (`metrics_book.dbt_rules.harness`): always DuckDB
with the marts in a local DuckLake (`metrics_book.lake`), whatever warehouse the
project deploys to. `mb marts build` copies each mart's lake files into a folder
as a published generation lays them out, `<mart>/<n>.parquet` with n the file's
index in the mart's sorted lake paths, so reading them here knows no deployed
warehouse and needs no extension. Compare and layout return no row values, only
counts, column names and types, and sums' relative differences: a project's own
build holds its own data. A failed build (marts.build_failed) passes on dbt's
own output, as mb check --all does, which can quote a value.
"""

import shutil
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from statistics import median_low

import duckdb

from metrics_book import duckdb_open, lake
from metrics_book.marts import sql

PARQUET = "*.parquet"
# A generation's file name: the file's index in the mart's sorted lake paths.
FILE_NAME = "{index}.parquet"


@dataclass(frozen=True)
class DateOrder:
    column: str
    # Row groups, across the mart's files, whose date range starts before the end
    # of the range below it. Zero means the ranges do not overlap, so a date
    # filter skips row groups. Their order in a file does not matter: DuckLake's
    # parallel writer lays sorted row groups out of order.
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
    # The mart's files in the lake, after the build's maintenance merged small
    # ones, and the median of their sizes: what a view reads footers of
    # (docs/specs/2026-12-09-ducklake-marts.md, D16).
    files: int = 1
    median_file_bytes: int = 0

    @property
    def sorted_by(self) -> str | None:
        """The first date column whose row groups' ranges do not overlap, when
        there is more than one row group to skip."""
        if self.row_groups < 2:
            return None
        return next((date.column for date in self.dates if date.ordered), None)

    def document(self) -> dict[str, object]:
        return {
            "name": self.name,
            "rows": self.rows,
            "row_groups": self.row_groups,
            "bytes": self.bytes,
            "files": self.files,
            "median_file_bytes": self.median_file_bytes,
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


def _index(path: Path) -> int:
    return int(path.stem) if path.stem.isdecimal() else -1


def mart_files(directory: Path) -> dict[str, list[Path]]:
    """Each mart of a folder mb marts build wrote, with its files in order: every
    folder whose files are all `<n>.parquet`. An empty folder is a mart with no
    rows, which the lake keeps as no file."""
    found: dict[str, list[Path]] = {}
    for folder in sorted(directory.iterdir() if directory.is_dir() else ()):
        if not folder.is_dir() or folder.is_symlink():
            continue
        files = sorted(folder.glob(PARQUET), key=_index)
        if all(_index(file) >= 0 for file in files):
            found[folder.name] = files
    return found


def export(folder: Path, out: Path) -> dict[str, list[Path]]:
    """Copies each mart of the lake at folder into out as `<mart>/<n>.parquet`."""
    exported: dict[str, list[Path]] = {}
    for name, files in lake.mart_files(folder).items():
        target = out / name
        target.mkdir(parents=True)
        exported[name] = []
        for index, source in enumerate(files):
            copied = target / FILE_NAME.format(index=index)
            shutil.copyfile(source, copied)
            exported[name].append(copied)
    return exported


class MartUnreadableError(Exception):
    """DuckDB could not read a mart. Holds the mart's name and the error's class,
    never its message: a conversion error quotes the value it failed on."""

    def __init__(self, name: str, error: duckdb.Error) -> None:
        super().__init__(name)
        self.name = name
        self.kind = type(error).__name__


def _connect() -> duckdb.DuckDBPyConnection:
    connection = duckdb_open.connect()
    # Reads only the files named; never a URL, an extension or another database.
    connection.execute("set autoinstall_known_extensions = false")
    connection.execute("set autoload_known_extensions = false")
    return connection


def mart_layout(
    name: str, files: Sequence[Path], connection: duckdb.DuckDBPyConnection
) -> MartLayout:
    """The mart's rows, row groups, bytes and files, and for each date column how
    many of its row groups, across every file, have a range that overlaps
    another's: a date filter skips a row group by its range, wherever it lies."""
    if not files:
        return MartLayout(name, 0, 0, 0, (), 0, 0)
    paths = [str(file) for file in files]
    rows, row_groups = connection.execute(
        "select coalesce(sum(num_rows), 0), count(*) "
        "from (select distinct file_name, row_group_id, "
        "row_group_num_rows as num_rows from parquet_metadata(?))",
        [paths],
    ).fetchone() or (0, 0)
    columns = [
        column
        for (column,) in connection.execute(
            "select distinct name from parquet_schema(?) "
            "where converted_type = 'DATE' or logical_type like '%Date%' "
            "order by name",
            [paths[0]],
        ).fetchall()
    ]
    dates = []
    for column in columns:
        ranges = sorted(
            tuple(row)
            for path in paths
            for row in connection.execute(
                "select stats_min, stats_max from parquet_metadata(?) "
                "where path_in_schema = ? and stats_min is not null",
                [path, column],
            ).fetchall()
        )
        # ISO dates compare as text in date order. A range overlaps when it
        # starts before the furthest end of the ranges that start before it.
        overlapping, end = 0, None
        for start, stop in ranges:
            if end is not None and start < end:
                overlapping += 1
            end = stop if end is None else max(end, stop)
        dates.append(DateOrder(column, overlapping))
    sizes = [file.stat().st_size for file in files]
    return MartLayout(
        name,
        int(rows),
        int(row_groups),
        sum(sizes),
        tuple(dates),
        len(files),
        median_low(sizes),
    )


def layouts_of(marts: dict[str, list[Path]]) -> list[MartLayout]:
    with _connect() as connection:
        layouts = []
        for name, files in sorted(marts.items()):
            try:
                layouts.append(mart_layout(name, files, connection))
            except duckdb.Error as error:
                raise MartUnreadableError(name, error) from None
        return layouts


def mart_layouts(directory: Path) -> list[MartLayout]:
    """The layout of every mart in a folder mb marts build wrote."""
    return layouts_of(mart_files(directory))


def lake_layouts(folder: Path) -> list[MartLayout]:
    """The layout of every mart in the lake at folder, at its latest snapshot."""
    return layouts_of(lake.mart_files(folder))


def column_names(directory: Path) -> set[str]:
    """Every column name of the folder's marts: schema, never a row."""
    names: set[str] = set()
    with _connect() as connection:
        for name, files in mart_files(directory).items():
            if not files:
                continue
            try:
                names.update(
                    column
                    for (column,) in connection.execute(
                        "select column_name "
                        "from (describe select * from read_parquet(?))",
                        [[str(file) for file in files]],
                    ).fetchall()
                )
            except duckdb.Error as error:
                raise MartUnreadableError(name, error) from None
    return names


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


def _count(
    connection: duckdb.DuckDBPyConnection, query: str, files: Sequence[sql.Files]
) -> int:
    (value,) = connection.execute(query, list(files)).fetchone() or (0,)
    return int(value)


def _numeric(kind: str) -> bool:
    return kind.upper().startswith((*NUMERIC, "DECIMAL"))


class _Pair:
    """Two builds of one mart, read only as counts. Only paths without glob
    characters reach here (glob_free), so each names one file; each side is the
    list of the mart's files, which read as one table."""

    def __init__(
        self,
        a: Sequence[Path],
        b: Sequence[Path],
        connection: duckdb.DuckDBPyConnection,
    ) -> None:
        self.files: list[sql.Files] = [
            [str(file) for file in a],
            [str(file) for file in b],
        ]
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

    def column(self, name: str) -> tuple[str, bool]:
        """The column and whether it is compared as text: a changed type is."""
        return name, name in {column for column, _, _ in self.retyped}

    def only(self, columns: Sequence[str], first: int) -> int:
        """Rows of one build, over these columns, missing from the other's."""
        if not columns:
            return self.rows[first]
        return sql.rows_missing(
            self.connection,
            [self.column(column) for column in columns],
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
        paired, apart = sql.pairs_apart(
            self.connection,
            [self.column(column) for column in keys],
            doubles,
            self.files,
        )
        return bool(paired == self.rows[0] and apart == 0)

    def sums(self, column: str) -> float | None:
        if not all(_numeric(schema[column]) for schema in self.schema):
            return None
        total_a, total_b = sql.sums(self.connection, column, self.files)
        if total_a is None or total_b is None:
            return None
        if total_a == total_b:
            return 0.0
        return float(abs(total_b - total_a) / max(abs(total_a), 1e-300))


def compare_mart(
    name: str,
    a: Sequence[Path] | None,
    b: Sequence[Path] | None,
    connection: duckdb.DuckDBPyConnection,
    regenerated: frozenset[str] = frozenset(),
) -> MartDifference:
    """a and b are the mart's files in each build, None where the build has no
    such mart. regenerated names columns the caller knows are made at load: a
    mart where only they changed is same_apart_from them. Nothing in the data
    tells such an id from a real rewrite of a distinct column, so only the caller
    names them."""
    if not a or not b:
        # Missing, or a mart with no rows, which the lake keeps as no file: its
        # rows are counted and nothing else is read.
        rows = {
            key: _count(
                connection,
                "select count(*) from read_parquet(?)",
                [[str(file) for file in files]],
            )
            if files
            else 0
            for key, files in (("a", a), ("b", b))
            if files is not None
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
    files_a, files_b = mart_files(a), mart_files(b)
    with _connect() as connection:
        differences = []
        for name in sorted(files_a.keys() | files_b.keys()):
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
