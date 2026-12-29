"""Format 4 to 5: DuckDB serves every project (build-in-cloud spec, D1 and D15).

A cloud warehouse no longer serves, and `postgres` is no longer a warehouse. The
migration:

- deletes `compose.warehouse_gateway.yml`; `mb upgrade` itself deletes the
  gateway's script, a managed file the core no longer ships;
- on a `bigquery` or `snowflake` project removes the settings that only its
  serving half read, and keeps the type;
- on a `postgres` project sets `type: duckdb` with no settings.

It never guesses. On a `postgres` project it lists, for the agent:

- a mart whose materialization a lake cannot hold (format 4's rule for a duckdb
  project);
- a function, an operator, a type or a Jinja branch in a model's SQL that only
  Postgres has. It reads the SQL as text, so `mb check` has the last word.

Under sops it also lists each stored secret name this version no longer has, with
the command a person runs to remove it, and each secrets file it cannot read. It
reads names, never a value, and removes none itself.

It converts no data. What is lost or left for a person to do is in the report's
`notices`, the loss first, then what to do with the old secrets.
"""

import os
import re
from collections.abc import Iterable, Iterator, Mapping
from pathlib import Path

import sqlglot
from sqlglot.errors import SqlglotError
from sqlglot.tokenizer_core import TokenType

from metrics_book import project
from metrics_book.brand.assets import ensure_inside
from metrics_book.output.refusal import RefusalError
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.providers import SopsProvider
from metrics_book.upgrade.format_4 import (
    _list,
    _project_files,
    _unrecognised,
    _warehouse_type,
)
from metrics_book.upgrade.stack_file import current_warehouse, write_core_format

OVERLAY = "compose.warehouse_gateway.yml"
SQL_RULE = "models.sql_only_postgres"

ROWS_LOST = (
    "rows that no source still holds are lost unless you exported them before this "
    "upgrade: the next chain loads from the sources and builds every mart again, "
    "and nothing is copied out of the old warehouse database"
)
OLD_DATABASE = (
    "the databases warehouse and warehouse_benchmark, their login roles and "
    "passwords are left in every deployment's Postgres, on duckdb too: a person "
    "drops them once the new version serves (Upgrading to format 5, Every project)"
)
SECRETS_LEFT = (
    "before the build a person removes each old secret name below: mb check and "
    "mb build refuse a stored name this version does not have, and anfra does not "
    "start with one. The commit before this upgrade keeps the encrypted files, for "
    "going back"
)
SECRETS_UNREAD = (
    "these secrets files could not be read, so an old name in one is not listed: "
)
SECRETS_IN_INFISICAL = (
    "just before the deploy, and not sooner, a person removes the old warehouse names "
    "from the folders /jobs, /serve_init and /anfra in Infisical, and keeps a copy "
    "for going back: the version you run needs them if it restarts, and this version "
    "does not start with one in /serve_init or /anfra. Then mb secrets check of this "
    "version names any that is left, in /jobs too"
)
SECRETS_IN_ENV = (
    "at the deploy a person runs mb secrets provision again with the same options, "
    "which writes the Compose override without the old warehouse names, and only then "
    "deletes their lines from the host file (Upgrading to format 5, Every project): "
    "in the other order Compose refuses to start"
)
DELIVERY = (
    "a deployment that sets MB_DELIVERY_ROLES=sync_postgres does not start: a person "
    "runs mb secrets provision --enable-delivery again, which writes sync"
)
DELIVERY_BY_HAND = (
    "a deployment that sets MB_DELIVERY_ROLES=sync_postgres does not start: a person "
    "sets it to sync by hand, and takes WAREHOUSE_EXPORT_READER_PASSWORD out of the "
    "Compose override before its line leaves the host file"
)
CLOUD_NOT_READY = (
    "snowflake is planned as a place to build and mb check refuses it, so stay on "
    "the version you run or set warehouse.type: duckdb"
)
CLOUD = ("bigquery", "snowflake")
CLOUD_BUILDS = (
    "bigquery now only builds, and DuckDB serves. "
    "The first run builds and copies every mart, so an incremental mart keeps only "
    "the rows its sources still hold, and it refuses a raw, staging or intermediate "
    "dataset this version did not make (Upgrading to format 5)"
)
CLOUD_LEFT = (
    "the old marts, serving and marts__* datasets and the reader's service account "
    "or user are left in place: a person deletes them once the new version serves, "
    f"and takes {OVERLAY} out of COMPOSE_FILE"
)
# The names format 4 had for a container and format 5 has not.
GONE_SECRETS: Mapping[str, tuple[str, ...]] = {
    "jobs": (
        "BENCHMARK_WAREHOUSE_DATABASE_URL",
        "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
        "WAREHOUSE_DATABASE_URL",
        "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
        "WAREHOUSE_PUBLISHER_DATABASE_URL",
        "WAREHOUSE_READER_DATABASE_URL",
        "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
    ),
    "serve_init": ("WAREHOUSE_READER_DATABASE_URL",),
    "anfra": (
        "PGPASSWORD",
        "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
    ),
}

# A statement or an expression that names postgres, such as an if on target.type.
JINJA_BRANCH = re.compile(
    r"""\{%(?:(?!%\}).)*?(["'])postgres\1.*?%\}"""
    r"""|\{\{(?:(?!\}\}).)*?(["'])postgres\2.*?\}\}""",
    re.DOTALL,
)
JINJA = re.compile(r"\{#.*?#\}|\{%.*?%\}|\{\{.*?\}\}", re.DOTALL)
OPERATORS = re.compile(r"!~\*|~\*|#>>|#>|\?\||\?&")
TYPES = frozenset({"JSONB", "CITEXT", "TSVECTOR", "HSTORE"})
# DuckDB reads these as grammar, so its function and keyword lists lack them.
GRAMMAR = frozenset({"IFNULL", "PERCENTILE_CONT", "PERCENTILE_DISC", "TRY"})


def migrate(root: Path) -> dict[str, object] | None:
    """Moves the project at root to format 5 and says what it did and left; None
    when nothing changed."""
    write_core_format(root)
    kind = _warehouse_type(root)
    stack = root / project.STACK_FILE
    before = stack.read_text(newline="")
    after = current_warehouse(before)
    if after != before:
        stack.write_text(after, newline="")
    overlay = root / OVERLAY
    ensure_inside(root, overlay)
    removed = overlay.is_file()
    overlay.unlink(missing_ok=True)
    if after == before and not removed:
        return None
    postgres = kind == "postgres"
    models = list(_models(root)) if postgres else []
    provider = _provider(after)
    secrets, unread = _secrets_left(root) if provider == "sops" else ([], [])
    notices: list[str] = []
    if postgres:
        notices.append(ROWS_LOST)
    elif after != before:
        notices.append(CLOUD_BUILDS if kind == "bigquery" else CLOUD_NOT_READY)
    if secrets:
        notices.append(SECRETS_LEFT)
    if unread:
        notices.append(SECRETS_UNREAD + ", ".join(unread))
    held_secrets = postgres or kind in CLOUD
    if held_secrets and provider == "infisical":
        notices.append(SECRETS_IN_INFISICAL)
    elif held_secrets and provider == "env":
        notices.append(SECRETS_IN_ENV)
    if postgres:
        # mb secrets provision refuses infisical, whose setup is a person's.
        notices.append(DELIVERY_BY_HAND if provider == "infisical" else DELIVERY)
    elif after != before:
        notices.append(CLOUD_LEFT)
    notices.append(OLD_DATABASE)
    return {
        "files_removed": [OVERLAY] if removed else [],
        "warehouse": {
            "from": kind,
            "to": "duckdb" if postgres else kind,
            "settings_removed": _settings_removed(before, after),
        },
        "materializations_left": [
            left
            for path, text in models
            for left in _unrecognised(root, path, text, duckdb=True)
        ],
        "sql_left": [
            _left(path.relative_to(root).as_posix(), line, value)
            for path, text in models
            if path.suffix == ".sql"
            for line, value in postgres_only(text)
        ],
        "secrets_left": secrets,
        "notices": notices,
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    notices = report.get("notices")
    lines = [str(notice) for notice in notices] if isinstance(notices, list) else []
    lines += [
        f"before the build: {left['command']}" for left in _list(report, "secrets_left")
    ]
    files = report.get("files_removed")
    lines += [f"removed {file}" for file in files] if isinstance(files, list) else []
    warehouse = report.get("warehouse")
    if isinstance(warehouse, dict):
        if warehouse["from"] != warehouse["to"]:
            lines.append(
                f"set warehouse.type from {warehouse['from']} to {warehouse['to']}"
            )
        lines += [
            f"removed warehouse.settings.{name}"
            for name in warehouse["settings_removed"]
        ]
    for left in (
        *_list(report, "materializations_left"),
        *_list(report, "sql_left"),
    ):
        lines.append(
            f"left for you: {left['file']} {left['code']} {left['field']} "
            f"{left['value']}: {left['reason']}; {left['suggestion']}"
        )
    return lines


def postgres_only(text: str) -> list[tuple[int, str]]:
    """The line and the text of each form in a model's SQL that DuckDB has not."""
    found = [
        (_line(text, match.start()), match.group(0))
        for match in JINJA_BRANCH.finditer(text)
    ]
    # Blanked in place, so every line number is still the file's.
    sql = JINJA.sub(lambda match: re.sub(r"[^\n]", " ", match.group(0)), text)
    try:
        tokens = sqlglot.tokenize(sql, read="postgres")
    except SqlglotError:
        return [*found, (1, "SQL that cannot be read")]
    known = _duckdb_names()
    for index, token in enumerate(tokens):
        name = token.text.upper()
        called = index + 1 < len(tokens) and tokens[index + 1].text == "("
        # `x.name(`, `as name(` and `) name(` are a method, and two table aliases.
        named = index > 0 and tokens[index - 1].text.upper() in {".", "AS", ")"}
        if token.token_type == TokenType.STRING:
            continue
        only_postgres = name in TYPES or (
            called
            and not named
            and token.token_type == TokenType.VAR
            and name not in known
            and not _names_a_cte(sql, token.text)
        )
        if only_postgres:
            found.append((_line(sql, token.start), token.text))
    plain = list(sql)
    for token in tokens:
        if token.token_type == TokenType.STRING:
            plain[token.start : token.end + 1] = " " * (token.end + 1 - token.start)
    code = re.sub(
        r"--[^\n]*|/\*.*?\*/",
        lambda match: re.sub(r"[^\n]", " ", match.group(0)),
        "".join(plain),
        flags=re.DOTALL,
    )
    found += [
        (_line(code, match.start()), match.group(0))
        for match in OPERATORS.finditer(code)
    ]
    return sorted(dict.fromkeys(found))


def _models(root: Path) -> Iterator[tuple[Path, str]]:
    for path in _project_files(root):
        ensure_inside(root, path)
        try:
            yield path, path.read_text()
        except UnicodeError:
            continue


def _provider(text: str) -> object:
    secrets = project.parse_yaml(project.STACK_FILE, text).get("secrets")
    return secrets.get("provider") if isinstance(secrets, dict) else None


def _secrets_left(root: Path) -> tuple[list[dict[str, str]], list[str]]:
    """Each stored name this version no longer has, and each file it cannot read.
    sops leaves names in the clear, so no key is needed and no value is read."""
    provider = SopsProvider(root, Path(os.devnull))
    left: list[dict[str, str]] = []
    unread = []
    for container, gone in GONE_SECRETS.items():
        path = provider.file(container)
        ensure_inside(root, path)
        try:
            stored = provider.names(container)
        except (SecretsError, RefusalError):
            # The error can quote the file, so only its path is told.
            unread.append(path.relative_to(root).as_posix())
            continue
        left += [
            {
                "name": name,
                "container": container,
                "command": f"mb secrets remove {name} --container {container}",
            }
            for name in gone
            if name in stored
        ]
    return left, unread


def _settings_removed(before: str, after: str) -> list[str]:
    def settings(text: str) -> Iterable[str]:
        warehouse = project.parse_yaml(project.STACK_FILE, text).get("warehouse")
        found = warehouse.get("settings") if isinstance(warehouse, dict) else None
        return found if isinstance(found, dict) else ()

    return sorted(set(settings(before)) - set(settings(after)))


def _duckdb_names() -> frozenset[str]:
    """Every name the pinned DuckDB calls or reads as a keyword."""
    from metrics_book import duckdb_open

    with duckdb_open.connect(":memory:") as connection:
        rows = connection.execute(
            "select function_name from duckdb_functions() "
            "union select keyword_name from duckdb_keywords()"
        ).fetchall()
    return GRAMMAR | {str(name).upper() for (name,) in rows}


def _names_a_cte(sql: str, name: str) -> bool:
    return bool(
        re.search(
            rf"\b{re.escape(name)}\s*\([^()]*\)\s*as\s*(?:(?:not\s+)?materialized\s*)?\(",
            sql,
            re.IGNORECASE,
        )
    )


def _line(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _left(file: str, line: int, value: str) -> dict[str, object]:
    return {
        "file": file,
        "code": SQL_RULE,
        "field": f"line {line}",
        "value": value,
        "reason": "DuckDB builds this model now, and it has no such form",
        "suggestion": "write it in DuckDB SQL, then run mb check",
    }
