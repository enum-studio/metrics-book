"""The local DuckLake a dev build, `mb check` and `mb marts` build marts in.

On the `duckdb` warehouse a mart is a table of a DuckLake whose schema is
`marts`, attached as `lake` beside the build file; everything else stays in the
build file (docs/specs/2026-12-09-ducklake-marts.md, D1, D8). The project's
`generate_database_name` puts a `marts/` model in the lake, so a local build
lays marts out as the runner's does: the same options, set when the lake is
made, and the same maintenance after the build, so file counts read here are
the files production would serve.

The extension is DuckDB's signed `ducklake` for the installed DuckDB. Locally
it is installed once per machine from DuckDB's own extension host, then its
digest is checked against the one the jobs image pins (D9). With
`MB_DUCKDB_EXTENSION_DIR` set, as in the jobs image and the tests, nothing is
fetched: the folder must already hold it.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
from collections.abc import Sequence
from pathlib import Path

import duckdb

from metrics_book import duckdb_open
from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import refuse

# The SQL below writes these three names as literal text; test_lake.py keeps
# them equal to it. A name that varies goes through _identifier().
EXTENSION = "ducklake"
# The name dbt-duckdb attaches the lake under, and the schema its marts live in.
ALIAS = "lake"
SCHEMA = "marts"
PLAIN_NAME = re.compile(r"[a-z_][a-z0-9_]*", re.ASCII)
# Beside the build file: the catalog and its data path.
FOLDER = "lake"
# A plain DuckDB file a reader that must not load the extension (the agent-eval
# verdict) attaches under ALIAS in place of the lake.
PLAIN_FILE = "marts.duckdb"
CATALOG_FILE = "lake.ducklake"
DATA_FOLDER = "data"
EXTENSION_DIRECTORY_SETTING = "MB_DUCKDB_EXTENSION_DIR"
# The jobs image's pins, shipped with mb; a test keeps it equal to the stack's.
PINS = ASSETS / "ducklake_extension.json"
# What the runner sets when it makes the lake (D16, D17), so a local lake writes
# files as production does: zstd, no inlined rows, no delete files, one file
# per write rather than per thread.
SET_AT_CREATION: tuple[tuple[str, object], ...] = (
    ("parquet_compression", "zstd"),
    ("data_inlining_row_limit", 0),
    ("rewrite_delete_threshold", 0),
    ("write_deletion_vectors", False),
    ("per_thread_output", False),
)
# The runner's lake_maintain merges files under this size, never a larger one.
SMALL_FILE_BYTES = 128 * 1024**2
# Never fetch, never load anything but the named extension, and never one
# signed only by the community key (D9).
CLOSED = {
    "autoinstall_known_extensions": False,
    "autoload_known_extensions": False,
    "allow_community_extensions": False,
}


def folder_of(build_file: Path) -> Path:
    """The lake beside a build file."""
    return build_file.parent / FOLDER


def catalog_of(folder: Path) -> Path:
    return folder / CATALOG_FILE


def data_of(folder: Path) -> Path:
    return folder / DATA_FOLDER


def data_path(folder: Path) -> str:
    """The lake's data path as DuckLake records it and the runner's publish
    compares it: absolute, with a trailing slash."""
    return f"{data_of(folder)}/"


def _default_directory() -> Path:
    cache = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(cache) / "metrics-book" / "duckdb_extensions"


def _unpinned(field: str, value: str, rule: str, suggestion: str) -> Exception:
    return refuse(
        codes.MARTS_EXTENSION_UNPINNED,
        rule,
        field=field,
        value=value,
        suggestion=suggestion,
    )


def extension_directory() -> Path:
    """A folder of DuckDB extensions holding the pinned `ducklake`, installed into
    the user's cache on first need unless MB_DUCKDB_EXTENSION_DIR names one."""
    pins = json.loads(PINS.read_text())
    version = duckdb.__version__
    if version != pins["duckdb_version"]:
        raise _unpinned(
            "duckdb",
            version,
            f"The jobs image pins DuckDB {pins['duckdb_version']} and its ducklake",
            f"Install the mb release that pins DuckDB {version}, or sync the "
            "environment: uv sync",
        )
    configured = os.environ.get(EXTENSION_DIRECTORY_SETTING)
    folder = Path(configured) if configured else _default_directory()
    with duckdb_open.connect(config=dict(CLOSED)) as connection:
        row = connection.execute("pragma platform").fetchone()
    platform = str(row[0]) if row else ""
    pinned = pins["platforms"].get(platform)
    if pinned is None:
        raise _unpinned(
            "platform",
            platform,
            "The jobs image pins a ducklake build for this platform: "
            + ", ".join(sorted(pins["platforms"])),
            "Build on a pinned platform, or add this platform's digest to "
            "stack/jobs's pins and ducklake_extension.json",
        )
    installed = folder / f"v{version}" / platform / f"{EXTENSION}.duckdb_extension"
    if not installed.is_file():
        if configured:
            raise _unpinned(
                EXTENSION_DIRECTORY_SETTING,
                configured,
                "A configured extension folder already holds ducklake",
                f"Unset {EXTENSION_DIRECTORY_SETTING} to let mb install it, or "
                "point it at the folder that holds it",
            )
        folder.mkdir(parents=True, exist_ok=True)
        # DuckDB checks the extension's signature as it installs and loads it.
        try:
            with duckdb_open.connect(
                config={**CLOSED, "extension_directory": str(folder)}
            ) as connection:
                connection.execute("install ducklake")
        except duckdb.Error as error:
            raise _unpinned(
                "install",
                str(error).splitlines()[0] if str(error) else type(error).__name__,
                f"mb installs the signed ducklake for DuckDB {version} into "
                f"{folder} on first need, from DuckDB's extension host",
                "Connect to the internet and run the command again, or set "
                f"{EXTENSION_DIRECTORY_SETTING} to a folder that already holds it",
            ) from error
    digest = hashlib.sha256(installed.read_bytes()).hexdigest()
    if digest != pinned["sha256"]:
        raise _unpinned(
            str(installed),
            digest,
            f"The ducklake extension is the build the jobs image pins, "
            f"sha256 {pinned['sha256']}",
            f"Delete {installed.parent} and run the command again, so DuckDB "
            "installs it afresh",
        )
    return folder


def copy(source: Path, target: Path) -> None:
    """Copies the lake at source to target, which must not exist: its catalog
    and its data files, every one a regular file in a plain folder. A link,
    source itself included, or anything else is refused, and each file is
    opened without following a link, so a copy never reads outside source."""
    if not stat.S_ISDIR(source.lstat().st_mode):
        raise ValueError(f"{source}: a lake is a plain folder, not a link")
    for folder, names, files in os.walk(source, followlinks=False):
        here = Path(folder)
        (target / here.relative_to(source)).mkdir(exist_ok=here != source)
        for name in [*names, *files]:
            mode = (here / name).lstat().st_mode
            if stat.S_ISDIR(mode) and name in names:
                continue
            if not stat.S_ISREG(mode):
                raise ValueError(f"{here / name}: a lake holds only files and folders")
            _copy_file(here / name, target / here.relative_to(source) / name)


def _copy_file(source: Path, target: Path) -> None:
    """Copies one regular file, refusing a link swapped in since it was listed."""
    descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as reader:
        if not stat.S_ISREG(os.fstat(reader.fileno()).st_mode):
            raise ValueError(f"{source}: a lake holds only files and folders")
        written = os.open(
            target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644
        )
        with os.fdopen(written, "wb") as writer:
            shutil.copyfileobj(reader, writer)


def _literal(text: str) -> str:
    """A SQL string literal: ATTACH binds no parameters."""
    if "\0" in text:
        raise ValueError("a path holds a NUL")
    return "'" + text.replace("'", "''") + "'"


def _identifier(name: str) -> str:
    """A quoted SQL name: ATTACH binds no alias. Only a plain lowercase name
    passes; its quotes are doubled all the same."""
    if not PLAIN_NAME.fullmatch(name):
        raise ValueError(f"{name[:80]!r} is not a plain lowercase name")
    return '"' + name.replace('"', '""') + '"'


def _attach_statement(folder: Path, *, read_only: bool, moved: bool, alias: str) -> str:
    options = f"data_path {_literal(data_path(folder))}"
    if read_only:
        options += ", read_only"
    if read_only or moved:
        options += ", override_data_path true"
    catalog = _literal("ducklake:" + str(catalog_of(folder)))
    return f"attach {catalog} as {_identifier(alias)} ({options})"


def config() -> dict[str, str | bool | int | float | list[str]]:
    """DuckDB's connection options for a session that loads the lake: the pinned
    extension's folder, and nothing installed or loaded unasked."""
    return {**CLOSED, "extension_directory": str(extension_directory())}


def attach(
    connection: duckdb.DuckDBPyConnection,
    folder: Path,
    *,
    read_only: bool = False,
    moved: bool = False,
    alias: str = ALIAS,
) -> None:
    """Loads the extension and attaches the lake at folder as alias, on a
    connection opened with config(). A lake keeps the data path it was made
    with; read_only, or moved for a lake copied there to write in, reads its
    files where they now are."""
    connection.execute("load ducklake")
    connection.execute(
        _attach_statement(folder, read_only=read_only, moved=moved, alias=alias)
    )


def _plain_attach_statement(path: Path, *, read_only: bool) -> str:
    options = " (read_only)" if read_only else ""
    return f"attach {_literal(str(path))} as lake{options}"


def attach_plain(
    connection: duckdb.DuckDBPyConnection, path: Path, *, read_only: bool = False
) -> None:
    """Attaches the plain DuckDB file at path (PLAIN_FILE) as `lake`, for a
    reader that must not load the extension: the agent-eval verdict."""
    connection.execute(_plain_attach_statement(path, read_only=read_only))


def connect(
    folder: Path, *, read_only: bool = False, moved: bool = False
) -> duckdb.DuckDBPyConnection:
    """An in-memory DuckDB with the lake at folder attached as `lake`."""
    connection = duckdb_open.connect(config=config())
    try:
        attach(connection, folder, read_only=read_only, moved=moved)
    except BaseException:
        connection.close()
        raise
    return connection


def prepare(folder: Path, *, moved: bool = False) -> None:
    """Makes the lake at folder with the runner's options and its marts schema;
    a lake already there is kept as it is."""
    data_of(folder).mkdir(parents=True, exist_ok=True)
    new = not catalog_of(folder).exists()
    with connect(folder, moved=moved) as connection:
        if new:
            for option, value in SET_AT_CREATION:
                connection.execute("call lake.set_option(?, ?)", [option, value])
        connection.execute("create schema if not exists lake.marts")


def maintain(folder: Path, *, small_file_bytes: int = SMALL_FILE_BYTES) -> None:
    """What the runner's lake_maintain does to a built lake before publish: no
    inlined row, no delete file, files under small_file_bytes merged and larger
    ones left as they are (D4 step 2). No CHECKPOINT: on a DuckLake it runs a
    full merge_adjacent_files, which would merge the large files too."""
    with connect(folder) as connection:
        connection.execute("call ducklake_flush_inlined_data('lake')")
        connection.execute(
            "call ducklake_rewrite_data_files('lake', delete_threshold => 0)"
        )
        connection.execute(
            "call ducklake_merge_adjacent_files('lake', max_file_size => ?)",
            [int(small_file_bytes)],
        )


def mart_files(folder: Path) -> dict[str, list[Path]]:
    """Each mart of the lake at its latest snapshot, with its data files in the
    order of their lake paths, as a published generation numbers them (D5)."""
    with connect(folder, read_only=True) as connection:
        tables = [
            name
            for (name,) in connection.execute(
                "select table_name from duckdb_tables() "
                "where database_name = ? and schema_name = ? order by table_name",
                [ALIAS, SCHEMA],
            ).fetchall()
        ]
        found: dict[str, list[Path]] = {}
        for table in tables:
            rows = connection.execute(
                "select data_file from ducklake_list_files('lake', ?, "
                "schema => 'marts')",
                [table],
            ).fetchall()
            found[table] = sorted(Path(path) for (path,) in rows)
        return found


def profile_target(build_file: Path, *, moved: bool = False) -> dict[str, object]:
    """The part of a dbt-duckdb target that attaches the lake beside build_file;
    moved for a lake copied there from where it was made."""
    folder = folder_of(build_file)
    options: dict[str, object] = {"data_path": data_path(folder)}
    if moved:
        options["override_data_path"] = True
    return {
        "extensions": [EXTENSION],
        "attach": [
            {
                "path": f"ducklake:{catalog_of(folder)}",
                "alias": ALIAS,
                "options": options,
            }
        ],
    }


def main(argv: Sequence[str] | None = None) -> int:
    """`python -m metrics_book.lake maintain FOLDER`, what dev_build.sh runs on a
    kept build before dev_anfra.py publishes it."""
    parser = argparse.ArgumentParser(prog="python -m metrics_book.lake")
    parser.add_argument("action", choices=("maintain",))
    parser.add_argument("folder", type=Path)
    arguments = parser.parse_args(argv)
    maintain(arguments.folder)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
