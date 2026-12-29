"""What publish trusts of a DuckLake catalog that a step wrote.

The catalog is step-written input (docs/specs/2026-12-09-ducklake-marts.md, D4).
A uid 1000 child parses it with plain DuckDB and returns its raw `ducklake_*`
rows as data. Everything here runs in the supervisor and decides: it checks every
field against an allowlist, maps every type through its own table and refuses
anything else with `publish.lake_refused`, naming the table, the field and the
value. Nothing a catalog says reaches SQL except through this module's table.
"""

import os
import re
import stat
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import duckdb

from metrics_book import duckdb_open
from metrics_book.output.codes import (
    LAKE_LOCATION_REFUSED,
    LAKE_OPTION_REFUSED,
    LAKE_SETTING_OUT_OF_RANGE,
    PARTIAL_BUILD_MART_UNSERVED,
    PUBLISH_LAKE_REFUSED,
)
from metrics_book_runner.warehouses import (
    ServingDirectoryError,
    WarehouseRefusal,
    ddl,
    local_file_uri,
)

CATALOG_FILE = "lake.ducklake"
DATA_FOLDER = "data"
# The name dbt-duckdb attaches the lake under, and the schema its marts live in.
ALIAS = "lake"
MARTS_SCHEMA = "marts"
# The DuckLake catalog versions publish understands. A DuckDB bump that adds one
# is a change of this module and of the rows the child reads, with its own test.
# DuckDB 2 makes 1.1, and leaves a lake that 1.5 made at 1.0.
CATALOG_VERSIONS = ("1.0", "1.1")
LAKE_REFUSED = PUBLISH_LAKE_REFUSED
SETTING_OUT_OF_RANGE = LAKE_SETTING_OUT_OF_RANGE
LOCATION_REFUSED = LAKE_LOCATION_REFUSED
OPTION_REFUSED = LAKE_OPTION_REFUSED

CATALOG_MAX_SETTING = "LAKE_CATALOG_MAX_BYTES"
LOCATION_SETTING = "LAKE_URI"
DEFAULT_CATALOG_MAX_BYTES = 1024**3
CATALOG_MAX_BOUNDS = (1024**2, 16 * 1024**3)
# Locations the lake's folder may not equal, hold or sit inside (D14).
PROTECTED_LOCATIONS = (
    "MARTS_URI",
    "ANFRA_CONFIG_URI",
    "BUILD_ARTIFACTS_URI",
    "LOAD_SCRATCH_URI",
    "BACKUP_URI",
    "SYNC_STATE_URI",
)

# DuckLake's own names for a column's type, to the canonical DuckDB type the
# serving views read it as. Anything else is refused, so a catalog cannot carry
# type grammar into a view (docs/security/threat_model.md, B5).
SCALAR_TYPES: Mapping[str, str] = {
    "boolean": "BOOLEAN",
    "int8": "TINYINT",
    "int16": "SMALLINT",
    "int32": "INTEGER",
    "int64": "BIGINT",
    "uint8": "UTINYINT",
    "uint16": "USMALLINT",
    "uint32": "UINTEGER",
    "uint64": "UBIGINT",
    "int128": "HUGEINT",
    "uint128": "UHUGEINT",
    "float32": "FLOAT",
    "float64": "DOUBLE",
    "varchar": "VARCHAR",
    "blob": "BLOB",
    "date": "DATE",
    "time": "TIME",
    "timetz": "TIME WITH TIME ZONE",
    "timestamp": "TIMESTAMP",
    "timestamptz": "TIMESTAMP WITH TIME ZONE",
    "timestamp_s": "TIMESTAMP_S",
    "timestamp_ms": "TIMESTAMP_MS",
    "timestamp_ns": "TIMESTAMP_NS",
    "interval": "INTERVAL",
    "uuid": "UUID",
    "json": "JSON",
}
DECIMAL = re.compile(r"decimal\(([1-9][0-9]?),([0-9]{1,2})\)", re.ASCII)
LIST_TYPE = "list"
LIST_ELEMENT = "element"

SCHEMA_SEGMENT = re.compile(r"[a-z0-9_]+", re.ASCII)
DATA_FILE = re.compile(
    r"ducklake-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.parquet",
    re.ASCII,
)
PARTITION_KEY = re.compile(r"[a-z0-9_]+", re.ASCII)
MAX_SEGMENT_BYTES = 255
MAX_FIELD_ID = 2**31 - 1
MAX_DEFAULT_BYTES = 1024


@dataclass(frozen=True)
class LakeColumn:
    field_id: int
    name: str
    type: str
    default: str | None


@dataclass(frozen=True)
class LakeFile:
    """A file of one mart's snapshot: its path below the lake's data root.

    `rows` is the row count the catalog records, or None in a record written
    before publish kept it. It only tells the planner how big a view is."""

    path: str
    size: int
    rows: int | None = None


@dataclass(frozen=True)
class LakeMart:
    name: str
    columns: tuple[LakeColumn, ...]
    files: tuple[LakeFile, ...]


@dataclass(frozen=True)
class LakeSettings:
    folder: Path
    catalog_max_bytes: int

    @property
    def catalog(self) -> Path:
        return self.folder / CATALOG_FILE

    @property
    def data(self) -> Path:
        return self.folder / DATA_FOLDER

    @property
    def data_path(self) -> str:
        """The data path as DuckLake records it: absolute, with a trailing slash."""
        return f"{self.data}/"


EXTENSION_DIRECTORY = "MB_DUCKDB_EXTENSION_DIR"


def first_not_plain(top: Path) -> Path | None:
    """The first path that is neither a folder nor a regular file: top itself, or one
    under it."""

    def unlistable(error: OSError) -> None:
        # os.walk skips a folder it cannot list unless told otherwise, and a step can
        # make one that DuckDB can still pass through to a FIFO or a link inside.
        raise error

    if not stat.S_ISDIR(top.lstat().st_mode):
        return top
    for root, folders, files in os.walk(top, onerror=unlistable):
        for name in (*folders, *files):
            mode = os.lstat(Path(root) / name).st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                return Path(root) / name
    return None


def extension_directory() -> str:
    """The jobs image's read-only folder of the pinned extension, where it is baked.

    A lake step or a dbt build without it would let DuckDB fetch the extension
    over the network into the step's home, so its absence refuses."""
    folder = os.environ.get(EXTENSION_DIRECTORY)
    if not folder or not os.path.isabs(folder):
        raise WarehouseRefusal(
            OPTION_REFUSED,
            field=EXTENSION_DIRECTORY,
            value=folder or "",
            rule="The pinned DuckLake extension is read from the jobs image's own "
            "folder, never fetched while a build runs.",
            suggestion="Run the build in the jobs image, which sets "
            f"{EXTENSION_DIRECTORY}=/opt/duckdb/extensions.",
        )
    return folder


def lake_refused(
    field: str,
    value: object,
    rule: str,
    suggestion: str = "Build and publish a new run; if it happens again a step "
    "is changing the lake's catalog, so treat it as an incident.",
) -> WarehouseRefusal:
    return WarehouseRefusal(
        LAKE_REFUSED, field=field, value=value, rule=rule, suggestion=suggestion
    )


def mart_unserved(names: Sequence[str]) -> WarehouseRefusal:
    """A mart a build of part of the project left out, and nothing ever served."""
    return WarehouseRefusal(
        PARTIAL_BUILD_MART_UNSERVED,
        field="args.select",
        value=list(names),
        rule="Every mart of the manifest is a table of the lake's marts schema.",
        suggestion=f"Select {' '.join(names)} too, or run without select and exclude.",
    )


def settings_refused(name: str, value: object, rule: str) -> WarehouseRefusal:
    return WarehouseRefusal(
        SETTING_OUT_OF_RANGE,
        field=name,
        value=value,
        rule=rule,
        suggestion=f"Set {name} to a whole number of bytes in range in the host's "
        "environment (docs/deploy/vm.md), then restart the runner.",
    )


def location_refused(value: object, rule: str) -> WarehouseRefusal:
    return WarehouseRefusal(
        LOCATION_REFUSED,
        field=LOCATION_SETTING,
        value=value,
        rule=rule,
        suggestion=f"Point {LOCATION_SETTING} at a folder of its own on a local "
        "disk, such as file:///data/build/lake, that no other location of the "
        "stack names or contains.",
    )


def inside(path: Path, other: Path) -> bool:
    return path == other or path.is_relative_to(other)


def lake_settings(build_path: Path, folder: Path | None = None) -> LakeSettings:
    """The lake's folder and the catalog cap, from the environment.

    LAKE_URI defaults to a folder beside the build file; the compose file sets
    it. A benchmark names its own `folder`, which LAKE_URI never replaces: that
    setting is the live lake. A cap outside its bounds or a folder that equals,
    holds or sits inside another location of the stack stops the runner."""
    raw_cap = os.environ.get(CATALOG_MAX_SETTING)
    cap = DEFAULT_CATALOG_MAX_BYTES
    low, high = CATALOG_MAX_BOUNDS
    if raw_cap is not None:
        cap = int(raw_cap) if re.fullmatch(r"[0-9]{1,19}", raw_cap) else -1
        if not low <= cap <= high:
            raise settings_refused(
                CATALOG_MAX_SETTING,
                raw_cap,
                f"{CATALOG_MAX_SETTING} is a whole number of bytes from {low} "
                f"to {high}.",
            )
    if folder is None and LOCATION_SETTING in os.environ:
        try:
            folder = local_file_uri(LOCATION_SETTING)
        except ServingDirectoryError:
            raise location_refused(
                os.environ[LOCATION_SETTING],
                f"{LOCATION_SETTING} is a file:// location with an absolute path, "
                "no host, query or fragment, and no `..`.",
            ) from None
    elif folder is None:
        folder = build_path.parent / "lake"
    # Compared as written, never resolved: a link a step plants where the lake
    # sits must not change what the setting means. The supervisor reaches the
    # folder through descriptors that refuse any link.
    for name in PROTECTED_LOCATIONS:
        if name not in os.environ:
            continue
        other = local_file_uri(name)
        if inside(folder, other) or inside(other, folder):
            raise location_refused(
                str(folder),
                f"The lake's folder may not equal, contain or sit inside {name}.",
            )
    return LakeSettings(folder, cap)


def segment_ok(text: str) -> bool:
    return (
        0 < len(text.encode()) <= MAX_SEGMENT_BYTES
        and text not in (".", "..")
        and not any(ord(c) < 0x20 or ord(c) == 0x7F or c in "/\\" for c in text)
    )


def partition_segment_ok(text: str) -> bool:
    key, separator, value = text.partition("=")
    return bool(separator) and bool(PARTITION_KEY.fullmatch(key)) and segment_ok(value)


def relative_path(
    field: str, raw: object, relative: object, *, file: bool = False
) -> list[str]:
    """The segments of one catalog path, after the allowlist."""
    if relative is not True:
        raise lake_refused(field + ".path_is_relative", relative, "A path is relative.")
    if not isinstance(raw, str):
        raise lake_refused(field + ".path", raw, "A path is text.")
    segments = raw.split("/")
    if not file:
        # A schema or table path is one segment with a trailing slash.
        if len(segments) != 2 or segments[1] != "":
            raise lake_refused(
                field + ".path", raw, "A schema or table path is one folder name."
            )
        segments = segments[:1]
        if not SCHEMA_SEGMENT.fullmatch(segments[0]):
            raise lake_refused(
                field + ".path",
                raw,
                "A folder name is lowercase letters, digits and underscores.",
            )
        return segments
    *folders, name = segments
    if not DATA_FILE.fullmatch(name) or not all(
        partition_segment_ok(folder) for folder in folders
    ):
        raise lake_refused(
            field + ".path",
            raw,
            "A data file is ducklake-<uuid>.parquet below key=value folders.",
        )
    return segments


def integer(field: str, value: object, *, low: int = 0, high: int = 2**63 - 1) -> int:
    if type(value) is not int or not low <= value <= high:
        raise lake_refused(field, value, f"A whole number from {low} to {high}.")
    return value


def mapped_type(field: str, name: object, children: Sequence[str]) -> str:
    if not isinstance(name, str):
        raise lake_refused(field, name, "A type is text.")
    if name == LIST_TYPE:
        if len(children) != 1:
            raise lake_refused(field, name, "A list has one element type.")
        element = children[0]
        if element in SCALAR_TYPES:
            return SCALAR_TYPES[element] + "[]"
        match = DECIMAL.fullmatch(element)
        if match and decimal_ok(match):
            return f"DECIMAL({match[1]},{match[2]})[]"
        raise lake_refused(
            field, name + "<" + element[:64] + ">", "A list holds one scalar type."
        )
    if children:
        raise lake_refused(field, name, "Only a list has an element column.")
    if name in SCALAR_TYPES:
        return SCALAR_TYPES[name]
    match = DECIMAL.fullmatch(name)
    if match and decimal_ok(match):
        return f"DECIMAL({match[1]},{match[2]})"
    raise lake_refused(field, name[:64], "A column type DuckLake and the views share.")


def decimal_ok(match: re.Match[str]) -> bool:
    precision, scale = int(match[1]), int(match[2])
    return 1 <= precision <= 38 and 0 <= scale <= precision


def rows(catalog: Mapping[str, Any], key: str, width: int) -> list[list[Any]]:
    value = catalog.get(key)
    if not isinstance(value, list) or any(
        not isinstance(row, list) or len(row) != width for row in value
    ):
        raise lake_refused(f"catalog.{key}", type(value).__name__, "A list of rows.")
    return value


def validate_catalog(
    catalog: Mapping[str, Any],
    marts: Collection[str],
    settings: LakeSettings,
    *,
    cast_default: "DefaultCaster | None" = None,
) -> dict[str, LakeMart]:
    """The marts of the catalog's latest snapshot, each with the columns and files
    its views read; anything the allowlist does not name raises
    `publish.lake_refused`. `catalog` is what the uid 1000 parser returned."""
    caster = cast_default or DefaultCaster()
    try:
        return validate(catalog, marts, settings, caster)
    except (TypeError, ValueError, KeyError, AttributeError) as error:
        # A row of the wrong shape, such as two live `marts` schemas or a list
        # where a name belongs, is still the catalog's fault, not the runner's.
        raise lake_refused(
            "catalog.shape",
            type(error).__name__,
            "The catalog's rows have the shape DuckLake writes.",
        ) from None
    finally:
        if cast_default is None:
            caster.close()


class DefaultCaster:
    """Casts a column default in the supervisor, as a bound CAST(? AS type)."""

    def __init__(self) -> None:
        self.connection: duckdb.DuckDBPyConnection | None = None

    def __call__(self, field: str, text: str, mapped: str) -> None:
        if self.connection is None:
            self.connection = duckdb_open.connect(
                config={
                    # A sync's process casts too, within the addresses it may hold.
                    "threads": 1,
                    "async_threads": 1,
                    "enable_external_access": False,
                    "autoload_known_extensions": False,
                    "autoinstall_known_extensions": False,
                }
            )
        sql = ddl.cast_parameter(mapped.lower())
        try:
            self.connection.execute(sql, [text])
        except duckdb.Error:
            raise lake_refused(
                field, text[:64], "A default casts to its column's type."
            ) from None

    def close(self) -> None:
        if self.connection is not None:
            self.connection.close()


def validate(
    catalog: Mapping[str, Any],
    marts: Collection[str],
    settings: LakeSettings,
    cast_default: "DefaultCaster",
) -> dict[str, LakeMart]:
    integer("catalog.snapshot", catalog.get("snapshot"))
    metadata = {
        key: value
        for key, value, scope, scope_id in rows(catalog, "metadata", 4)
        if scope is None and scope_id is None
    }
    if metadata.get("version") not in CATALOG_VERSIONS:
        raise lake_refused(
            "catalog.version",
            metadata.get("version"),
            f"The catalog is DuckLake version {' or '.join(CATALOG_VERSIONS)}.",
        )
    if metadata.get("data_path") != settings.data_path:
        raise lake_refused(
            "catalog.data_path",
            metadata.get("data_path"),
            "The catalog's data path is the lake's own data folder.",
        )
    if metadata.get("encrypted") not in (None, "false"):
        raise lake_refused(
            "catalog.encrypted", metadata.get("encrypted"), "No file is encrypted."
        )
    schemas: dict[int, list[str]] = {}
    for schema_id, name, path, relative in rows(catalog, "schemas", 4):
        if name == MARTS_SCHEMA:
            schemas[integer("schemas.schema_id", schema_id)] = relative_path(
                "schemas.marts", path, relative
            )
    if not schemas:
        raise lake_refused("schemas.marts", None, "The lake has a marts schema.")
    (schema_id,) = schemas
    wanted = set(marts)
    views = {
        name
        for _, view_schema, name in rows(catalog, "views", 3)
        if view_schema == schema_id
    }
    if clash := sorted(views & wanted):
        raise lake_refused(
            f"marts.{clash[0]}", "view", "A mart is a table, never a DuckLake view."
        )
    tables: dict[int, tuple[str, list[str]]] = {}
    for table_id, table_schema, name, path, relative in rows(catalog, "tables", 5):
        if table_schema != schema_id or name not in wanted:
            continue
        field = f"marts.{name}"
        if name in {item[0] for item in tables.values()}:
            raise lake_refused(field, name, "A mart is one table.")
        tables[integer("tables.table_id", table_id)] = (
            name,
            relative_path(field, path, relative),
        )
    if missing := sorted(wanted - {item[0] for item in tables.values()}):
        raise mart_unserved(missing)
    for table_id, _, live in rows(catalog, "inlined", 3):
        if table_id in tables and integer("inlined.rows", live) > 0:
            raise lake_refused(
                f"marts.{tables[table_id][0]}.inlined", live, "No row is inlined."
            )
    for table_id, count in rows(catalog, "inlined_deletes", 2):
        if table_id in tables and integer("inlined_deletes.rows", count) > 0:
            raise lake_refused(
                f"marts.{tables[table_id][0]}.inlined_deletes",
                count,
                "No delete is inlined.",
            )
    for table_id, _, _, delete_format, _ in rows(catalog, "delete_files", 5):
        if table_id in tables:
            raise lake_refused(
                f"marts.{tables[table_id][0]}.delete_files",
                delete_format,
                "No file has deletes, in any format.",
            )
    columns = validate_columns(catalog, tables, cast_default)
    files = validate_files(catalog, tables, schemas[schema_id])
    return {
        name: LakeMart(
            name,
            columns[table_id],
            tuple(sorted(files[table_id], key=lambda item: item.path)),
        )
        for table_id, (name, _) in tables.items()
    }


def validate_columns(
    catalog: Mapping[str, Any],
    tables: Mapping[int, tuple[str, list[str]]],
    cast_default: "DefaultCaster",
) -> dict[int, tuple[LakeColumn, ...]]:
    by_table: dict[int, list[list[Any]]] = {table_id: [] for table_id in tables}
    for row in rows(catalog, "columns", 7):
        if row[0] in tables:
            by_table[row[0]].append(row)
    result: dict[int, tuple[LakeColumn, ...]] = {}
    for table_id, table_rows in by_table.items():
        name = tables[table_id][0]
        children: dict[int, list[list[Any]]] = {}
        top: list[list[Any]] = []
        for row in table_rows:
            if row[6] is None:
                top.append(row)
            else:
                children.setdefault(row[6], []).append(row)
        for parent, found in children.items():
            owner = next((row for row in top if row[1] == parent), None)
            if (
                owner is None
                or owner[4] != LIST_TYPE
                or len(found) != 1
                or found[0][3] != LIST_ELEMENT
                or found[0][4] in (LIST_TYPE, "struct", "map")
            ):
                raise lake_refused(
                    f"marts.{name}.columns",
                    owner[4] if owner else parent,
                    "A column with a parent is a list's one scalar element.",
                )
        seen_ids: set[int] = set()
        seen_names: set[str] = set()
        columns = []
        for row in sorted(top, key=lambda item: item[2]):
            field = f"marts.{name}.columns"
            field_id = integer(field + ".field_id", row[1], low=1, high=MAX_FIELD_ID)
            column_name = row[3]
            if (
                not isinstance(column_name, str)
                or not ddl.IDENTIFIER.fullmatch(column_name)
                or column_name in seen_names
                or field_id in seen_ids
            ):
                raise lake_refused(
                    f"{field}.{field_id}.name",
                    str(column_name)[:64],
                    "A column name is a unique lowercase identifier and a field "
                    "id is unique.",
                )
            seen_ids.add(field_id)
            seen_names.add(column_name)
            element = [child[4] for child in children.get(row[1], [])]
            kind = mapped_type(f"{field}.{column_name}.type", row[4], element)
            default = row[5]
            if default is not None:
                if (
                    not isinstance(default, str)
                    or len(default.encode()) > MAX_DEFAULT_BYTES
                    or "\x00" in default
                ):
                    raise lake_refused(
                        f"{field}.{column_name}.default",
                        str(default)[:64],
                        "A default is short text without NUL.",
                    )
                cast_default(f"{field}.{column_name}.default", default, kind)
            columns.append(LakeColumn(field_id, column_name, kind, default))
        if not columns:
            raise lake_refused(
                f"marts.{name}.columns", None, "A mart has at least one column."
            )
        result[table_id] = tuple(columns)
    return result


def validate_files(
    catalog: Mapping[str, Any],
    tables: Mapping[int, tuple[str, list[str]]],
    schema_path: Sequence[str],
) -> dict[int, list[LakeFile]]:
    result: dict[int, list[LakeFile]] = {table_id: [] for table_id in tables}
    seen: set[str] = set()
    for row in rows(catalog, "files", 9):
        (
            table_id,
            file_id,
            path,
            relative,
            size,
            mapping_id,
            encryption_key,
            file_format,
            record_count,
        ) = row
        if table_id not in tables:
            continue
        name, table_path = tables[table_id]
        field = f"marts.{name}.files.{file_id}"
        if file_format != "parquet":
            raise lake_refused(
                field + ".file_format", file_format, "A data file is Parquet."
            )
        if mapping_id is not None:
            raise lake_refused(
                field + ".mapping_id",
                mapping_id,
                "A file registered by name reads as NULLs through field ids.",
            )
        if encryption_key is not None:
            raise lake_refused(
                field + ".encryption_key", "set", "No file is encrypted."
            )
        segments = relative_path(field, path, relative, file=True)
        full = "/".join([*schema_path, *table_path, *segments])
        if full in seen:
            raise lake_refused(field + ".path", full, "A file is named once.")
        seen.add(full)
        result[table_id].append(
            LakeFile(
                full,
                integer(field + ".size", size, high=2**62),
                # A count only sizes the plan, so a file without one still serves.
                None
                if record_count is None
                else integer(field + ".record_count", record_count, high=2**62),
            )
        )
    return result


def column_map(columns: Sequence[LakeColumn]) -> dict[int, dict[str, str | None]]:
    return {
        column.field_id: {
            "name": column.name,
            "type": column.type,
            "default_value": column.default,
        }
        for column in columns
    }


def schema_value(
    connection: duckdb.DuckDBPyConnection, columns: Sequence[LakeColumn]
) -> duckdb.Value:
    """The schema map as a bound `duckdb.Value`, which a view's SQL is proved
    equal to before it is written. Its type is made on `connection`: a type made on
    the `duckdb` module opens a second DuckDB, with every thread of its own."""
    kind = connection.map_type(
        duckdb.sqltypes.INTEGER,
        connection.struct_type(
            {
                "name": duckdb.sqltypes.VARCHAR,
                "type": duckdb.sqltypes.VARCHAR,
                "default_value": duckdb.sqltypes.VARCHAR,
            }
        ),
    )
    return duckdb.Value(column_map(columns), kind)


def quoted(text: str) -> str:
    if "\x00" in text:
        raise lake_refused("view", text[:64], "No NUL in a literal.")
    return "'" + text.replace("'", "''") + "'"


def schema_literal(columns: Sequence[LakeColumn]) -> str:
    """The schema map as DuckDB SQL, from validated parts alone.

    DuckDB stores a view as SQL text and binds no parameter in one, so the map
    cannot be bound into the view itself. It is rendered from allowlisted names,
    the supervisor's own type names and a default that already cast, then proved
    equal to the bound `schema_value` (see `prove_schema`)."""
    entries = []
    for column in columns:
        default = "NULL" if column.default is None else quoted(column.default)
        entries.append(
            f"{int(column.field_id)}: {{name: {quoted(column.name)}, "
            f"type: {quoted(column.type)}, default_value: {default}}}"
        )
    return "map {" + ", ".join(entries) + "}"


def prove_schema(
    connection: duckdb.DuckDBPyConnection, columns: Sequence[LakeColumn]
) -> str:
    """The literal for columns, once DuckDB says it equals the bound value."""
    literal = schema_literal(columns)
    if not ddl.equals_bound(connection, literal, schema_value(connection, columns)):
        raise lake_refused(
            "view.schema", None, "A view's schema map equals the validated columns."
        )
    return literal


def view_sql(
    connection: duckdb.DuckDBPyConnection,
    mart: LakeMart,
    files: Sequence[Path],
    *,
    empty: Path | None = None,
) -> str:
    """The body of a mart's serving view over the generation's own files.

    `empty` is the generation's Parquet file of no rows. DuckDB reads a single file
    with a schema map on one thread, and a list of two on all of them, so a mart of
    one file names it too (docs/decisions/serve_storage.md)."""
    if len(files) != len(mart.files):
        raise lake_refused(f"marts.{mart.name}.files", len(files), "One file each.")
    if not mart.columns:
        raise lake_refused(f"marts.{mart.name}.columns", None, "A mart has columns.")
    # A name is validated lowercase letters, digits and underscores; quoting keeps
    # a column called `at` or `order` from reading as a keyword.
    names = ", ".join(f'"{ddl.identifier(column.name)}"' for column in mart.columns)
    if not files:
        return (
            "select "
            + ", ".join(
                f'cast(null as {column.type}) as "{ddl.identifier(column.name)}"'
                for column in mart.columns
            )
            + " where false"
        )
    beside = [empty] if empty is not None and len(files) == 1 else []
    paths = ", ".join(ddl.string_literal(path) for path in [*files, *beside])
    schema = prove_schema(connection, mart.columns)
    # With an explicit schema DuckDB reads no footer when it binds the view, so
    # without a count it plans the scan as 0 rows. Its join order then puts big
    # facts on the build side, where no join filter prunes their row groups.
    counts = [item.rows for item in mart.files if item.rows is not None]
    cardinality = (
        # Each file's count is at most 2**62; DuckDB refuses a hint past 2**64.
        f", explicit_cardinality = {min(int(sum(counts)), 2**62)}"
        if len(counts) == len(mart.files)
        else ""
    )
    return (
        f"select {names} from read_parquet([{paths}], schema = {schema}{cardinality})"
    )


ALLOWED_TYPES = frozenset(SCALAR_TYPES.values())
DECIMAL_TYPE = re.compile(r"DECIMAL\(([1-9][0-9]?),([0-9]{1,2})\)", re.ASCII)
RECORD_COLUMN_KEYS = {"field_id", "name", "type", "default"}
RECORD_FILE_KEYS = {"path", "file", "size", "sha256"}
# A record written before publish kept row counts has no "rows".
RECORD_FILE_KEYS_WITH_ROWS = RECORD_FILE_KEYS | {"rows"}


def record_type_ok(text: object) -> bool:
    """A type string a publication record may hold: one this module's table made."""
    if not isinstance(text, str):
        return False
    base = text.removesuffix("[]")
    if base in ALLOWED_TYPES:
        return True
    match = DECIMAL_TYPE.fullmatch(base)
    return match is not None and decimal_ok(match)


def record_columns(
    field: str, items: object, cast_default: "DefaultCaster"
) -> tuple[LakeColumn, ...]:
    if not isinstance(items, list) or not items:
        raise lake_refused(field, None, "A record names a mart's columns.")
    columns, ids, names = [], set(), set()
    for item in items:
        if not isinstance(item, dict) or set(item) != RECORD_COLUMN_KEYS:
            raise lake_refused(field, None, "A record's column has its four keys.")
        field_id = integer(
            field + ".field_id", item["field_id"], low=1, high=MAX_FIELD_ID
        )
        name, kind, default = item["name"], item["type"], item["default"]
        if (
            not isinstance(name, str)
            or not ddl.IDENTIFIER.fullmatch(name)
            or name in names
            or field_id in ids
            or not record_type_ok(kind)
        ):
            raise lake_refused(
                field, str(name)[:64], "A record's column is one the views can read."
            )
        if default is not None:
            if (
                not isinstance(default, str)
                or len(default.encode()) > MAX_DEFAULT_BYTES
            ):
                raise lake_refused(field, str(default)[:64], "A default is short text.")
            cast_default(f"{field}.{name}.default", default, str(kind))
        ids.add(field_id)
        names.add(name)
        columns.append(LakeColumn(field_id, name, str(kind), default))
    return tuple(columns)


def record_files(field: str, items: object) -> tuple[LakeFile, ...]:
    if not isinstance(items, list):
        raise lake_refused(field, None, "A record names a mart's files.")
    files = []
    for index, item in enumerate(items):
        if (
            not isinstance(item, dict)
            or set(item) not in (RECORD_FILE_KEYS, RECORD_FILE_KEYS_WITH_ROWS)
            or item["file"] != f"{index}.parquet"
            or not isinstance(item["path"], str)
            or not all(segment_ok(part) for part in item["path"].split("/"))
            or not isinstance(item["sha256"], str)
        ):
            raise lake_refused(field, index, "A record's file is one publish placed.")
        files.append(
            LakeFile(
                item["path"],
                integer(field + ".size", item["size"], high=2**62),
                integer(field + ".rows", item["rows"], high=2**62)
                if "rows" in item
                else None,
            )
        )
    return tuple(files)


def marts_from_record(
    record: Mapping[str, Any], names: Collection[str]
) -> dict[str, LakeMart]:
    """A generation's marts as its sealed record states them, checked again.

    Rollback, republish and `read_published` build views from this, never from
    the catalog (spec D4): the record is the supervisor's own file, and what it
    holds still has to be a type, name and default the views may carry."""
    files, schema = record.get("files"), record.get("schema")
    if not isinstance(files, dict) or not isinstance(schema, dict):
        raise lake_refused("record", None, "A record names files and a schema.")
    caster = DefaultCaster()
    try:
        result = {}
        for name in names:
            ddl.identifier(name)
            if name not in files or name not in schema:
                raise lake_refused(f"record.{name}", None, "A record names every mart.")
            result[name] = LakeMart(
                name,
                record_columns(f"record.{name}.schema", schema[name], caster),
                record_files(f"record.{name}.files", files[name]),
            )
        return result
    finally:
        caster.close()


def record_of(
    marts: Mapping[str, LakeMart], digests: Mapping[str, Sequence[str]]
) -> dict[str, Any]:
    """The schema and files parts of a generation's record."""
    return {
        "files": {
            name: [
                {
                    "path": item.path,
                    "file": f"{index}.parquet",
                    "size": item.size,
                    "sha256": digests[name][index],
                    **({} if item.rows is None else {"rows": item.rows}),
                }
                for index, item in enumerate(mart.files)
            ]
            for name, mart in marts.items()
        },
        "schema": {
            name: [
                {
                    "field_id": column.field_id,
                    "name": column.name,
                    "type": column.type,
                    "default": column.default,
                }
                for column in mart.columns
            ]
            for name, mart in marts.items()
        },
    }
