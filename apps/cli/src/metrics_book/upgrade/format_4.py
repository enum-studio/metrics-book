"""Format 3 to 4: marts are built into DuckLake (ducklake-marts spec, D8).

At format 4 a mart on duckdb is a table in the lake, not an external Parquet
file, so a project left on `external` cannot build. In every yml and model SQL
under the project's model-paths, and in `transform/dbt_project.yml`, the
migration:

- rewrites the exact value `"{{ 'external' if target.type == 'duckdb' else
  'table' }}"` of a `materialized:` key (and the same ternary in a model's
  `config(materialized=...)`) to `table`;
- deletes the external-only `options: { compression: zstd }` line, and the
  template's comment directly above it, from a yml it rewrote that way: the
  lake writes zstd itself;
- on a project whose stack.yml warehouse is `duckdb`, renames a model's
  `partition_by` config key to `partitioned_by`, dbt-duckdb's key for a DuckLake
  table: a direct key of a `config:` block, a `+partition_by` under `models:` in
  dbt_project.yml, or a `config()` argument in a model's SQL. A test's argument
  of that name, such as dbt_utils.mutually_exclusive_ranges' `partition_by`, and
  every other warehouse's key stay as they are;
- replaces `transform/macros/generate_schema_name.sql` with the shipped one when
  the project still holds the format 3 text, which has no
  `generate_database_name` to put a mart in the lake.

A copy of a template's file is rewritten too. When the copy matched the hash in
`templates.lock.yml` before, the lock takes the new hash, so it still counts as
unedited; an edited copy stays edited.

It never guesses. It lists, for the agent:

- a mart whose materialization is anything but `table` or `incremental` on a
  duckdb project, where a view or an ephemeral mart leaves nothing in the lake
  to publish and `mb check` refuses it (`dbt_rules.mart_materialization`), or
  anything but those, `view` or `ephemeral` on another warehouse;
- a schema macro that is neither the format 3 text nor the shipped one.

The first run after the upgrade builds every mart into the lake, and no
rollback reaches a run published before it (D13).
"""

import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from pathlib import Path

import yaml

from metrics_book.assets import ASSETS
from metrics_book.brand.assets import ensure_inside
from metrics_book.templates.lock import file_digest, read_lock, sha256, write_lock
from metrics_book.upgrade.format_3 import (
    DBT_PROJECT,
    YAML_SUFFIXES,
    _files,
    _model_folders,
)
from metrics_book.upgrade.stack_file import write_core_format

MATERIALIZATION_RULE = "models.materialization_unrecognised"
SCHEMA_MACRO = "transform/macros/generate_schema_name.sql"
FORMAT_3_SCHEMA_MACRO_SHA256 = (
    "f210921b29b9e42edf4e249b77dd2ee4051719d6b231f4f823a6dc2757feec8c"
)
"""The SHA-256 of the format 3 asset, which a project holds unless it edited it."""
KNOWN = frozenset({"table", "incremental", "view", "ephemeral"})
"""The marts' materializations the migration passes on a warehouse but duckdb."""
LAKE_KNOWN = frozenset({"table", "incremental"})
"""A duckdb mart is a table of the lake: dbt_rules.mart_materialization."""
LAYERS = frozenset({"staging", "intermediate"})

EXTERNAL = "{{ 'external' if target.type == 'duckdb' else 'table' }}"
EXTERNAL_DOUBLED = re.escape(EXTERNAL.replace("'", "''"))
MATERIALIZED = re.compile(
    r"^([ \t]*(?:-[ \t]+)?\+?materialized:[ \t]*)"
    rf"(?:\"{re.escape(EXTERNAL)}\"|'{EXTERNAL_DOUBLED}')"
    r"(?=[ \t]*(?:#.*)?\r?$)",
    re.MULTILINE,
)
SQL_EXTERNAL = re.compile(
    r"""\bmaterialized\s*=\s*(["'])external\1\s+if\s+target\.type\s*==\s*"""
    r"""(["'])duckdb\2\s+else\s+(["'])table\3"""
)
OPTIONS = re.compile(
    r"^[ \t]*options:[ \t]*\{[ \t]*compression:[ \t]*zstd[ \t]*\}[ \t]*(?:#.*)?\r?\n?$"
)
OPTIONS_COMMENT = (
    "# DuckDB writes the mart's Parquet with zstd (docs/standards/performance.md)."
)
PARTITION_BY = re.compile(r"(?<![\w.+])partition_by(?=[ \t]*:)")
PROJECT_PARTITION_BY = re.compile(r"(?<![\w.])\+partition_by(?=[ \t]*:)")
CONFIG_KEY = re.compile(r"^([ \t]*(?:-[ \t]+)?)config:[ \t]*(.*?)\r?\n?$")
MODELS_KEY = re.compile(r"^models:[ \t]*(?:#.*)?\r?\n?$")
STACK = "stack.yml"
SQL_PARTITION_BY = re.compile(r"\bpartition_by(?=\s*=)")
SQL_MATERIALIZED = re.compile(r"\bmaterialized\s*=\s*([^,)]+)")
CONFIG_CALL = re.compile(r"\bconfig\s*\(")

REBUILD_NOTICE = (
    "the first run after this upgrade builds every mart into the lake, and no "
    "rollback reaches a run published before it"
)


@dataclass(frozen=True)
class Rewritten:
    text: str
    changes: tuple[str, ...]


def migrate(root: Path) -> dict[str, object] | None:
    """Moves the project at root to format 4 and says what it did and left; None
    when nothing changed and nothing needs the agent."""
    write_core_format(root)
    lock = read_lock(root)
    locked = {
        path: template_id for template_id, entry in lock.items() for path in entry.files
    }
    duckdb = _warehouse_type(root) == "duckdb"
    rewritten: list[dict[str, object]] = []
    relocked: list[str] = []
    left: list[dict[str, object]] = []
    new_hashes: dict[str, dict[str, str]] = {}
    for path in _project_files(root):
        ensure_inside(root, path)
        file = path.relative_to(root).as_posix()
        try:
            before = path.read_bytes()
            original = before.decode()
        except UnicodeError:
            continue
        done = _rewrite(file, original, duckdb=duckdb)
        if done.text != original:
            after = done.text.encode()
            path.write_bytes(after)
            rewritten.append({"file": file, "changes": list(done.changes)})
            template_id = locked.get(file)
            if (
                template_id is not None
                and file_digest(file, before) == lock[template_id].files[file]
            ):
                new_hashes.setdefault(template_id, {})[file] = file_digest(file, after)
                relocked.append(file)
        left.extend(_unrecognised(root, path, done.text, duckdb=duckdb))
    if new_hashes:
        write_lock(
            root,
            {
                template_id: replace(entry, files=entry.files | new_hashes[template_id])
                if template_id in new_hashes
                else entry
                for template_id, entry in lock.items()
            },
        )
    macro = _schema_macro(root)
    if not (rewritten or left or macro):
        return None
    report: dict[str, object] = {
        "files_rewritten": rewritten,
        "templates_relocked": relocked,
        "materializations_left": left,
        "notice": REBUILD_NOTICE,
    }
    if macro:
        report["schema_macro"] = macro
    return report


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    lines = []
    for done in _list(report, "files_rewritten"):
        changes = ", ".join(str(change) for change in _strings(done["changes"]))
        lines.append(f"rewrote {done['file']}: {changes}")
    for left in _list(report, "materializations_left"):
        lines.append(
            f"left for you: {left['file']} {left['code']} {left['field']} "
            f"{left['value']}: {left['reason']}; {left['suggestion']}"
        )
    macro = report.get("schema_macro")
    if isinstance(macro, dict):
        if macro["status"] == "replaced":
            lines.append(
                f"replaced {SCHEMA_MACRO} with the shipped one, which puts a mart "
                "in the lake"
            )
        else:
            lines.append(f"left for you: {SCHEMA_MACRO}: {macro['suggestion']}")
    notice = report.get("notice")
    if isinstance(notice, str):
        lines.append(notice)
    return lines


def _list(report: Mapping[str, object], key: str) -> list[dict[str, object]]:
    found = report.get(key)
    return found if isinstance(found, list) else []


def _strings(value: object) -> list[object]:
    return value if isinstance(value, list) else []


def _project_files(root: Path) -> Iterator[Path]:
    """The project's yml and SQL under its model-paths, then dbt_project.yml."""
    seen: set[Path] = set()
    for folder in _model_folders(root):
        for path in _files(folder, (*YAML_SUFFIXES, ".sql")):
            if path not in seen:
                seen.add(path)
                yield path
    project = root / DBT_PROJECT
    if project.is_file() and not project.is_symlink() and project not in seen:
        yield project


def _warehouse_type(root: Path) -> object:
    """The warehouse type stack.yml names, or None when it names none."""
    try:
        stack = yaml.safe_load((root / STACK).read_text())
    except (OSError, UnicodeError, yaml.YAMLError):
        return None
    warehouse = stack.get("warehouse") if isinstance(stack, dict) else None
    return warehouse.get("type") if isinstance(warehouse, dict) else None


def _rewrite(file: str, text: str, *, duckdb: bool) -> Rewritten:
    if file.endswith(".sql"):
        return _rewrite_sql(text, duckdb=duckdb)
    changes: list[str] = []
    rewritten, count = MATERIALIZED.subn(r"\1table", text)
    if count:
        changes.append("materialized: table")
        dropped = _drop_options(rewritten)
        if dropped != rewritten:
            changes.append("removed options: { compression: zstd }")
        rewritten = dropped
    renamed = _rename_partition_keys(file, rewritten) if duckdb else rewritten
    if renamed != rewritten:
        changes.append("partition_by to partitioned_by")
    return Rewritten(renamed, tuple(changes))


def _rename_partition_keys(file: str, text: str) -> str:
    """The yml with each model config's `partition_by` key renamed: a direct key
    of a `config:` block (or its flow mapping), and in dbt_project.yml a
    `+partition_by` under `models:`. Keys elsewhere, a test's arguments among
    them, are left."""
    project = file == DBT_PROJECT
    out: list[str] = []
    # The column of the open block's key, and the indent of its direct keys.
    block: int | None = None
    child: int | None = None
    for original in text.splitlines(keepends=True):
        line = original
        content = line.strip()
        indent = len(line) - len(line.lstrip(" \t"))
        if content and not content.startswith("#"):
            if block is not None and indent <= block:
                block = child = None
            elif block is not None and child is None:
                child = indent
        if block is not None and content and not content.startswith("#"):
            if project:
                line = PROJECT_PARTITION_BY.sub("+partitioned_by", line)
            elif indent == child:
                line = PARTITION_BY.sub("partitioned_by", line, count=1)
            out.append(line)
            continue
        if project and MODELS_KEY.match(line):
            block = 0
        elif not project and (match := CONFIG_KEY.match(line)):
            flow = match.group(2)
            if flow and not flow.startswith("#"):
                head = line[: match.start(2)]
                line = head + PARTITION_BY.sub("partitioned_by", line[len(head) :])
            else:
                block = len(match.group(1))
        out.append(line)
    return "".join(out)


def _drop_options(text: str) -> str:
    """The text without its zstd options lines, and the template's comment right
    above each."""
    lines = text.splitlines(keepends=True)
    kept: list[str] = []
    for line in lines:
        if OPTIONS.match(line):
            if kept and kept[-1].strip() == OPTIONS_COMMENT:
                kept.pop()
            continue
        kept.append(line)
    return "".join(kept)


def _rewrite_sql(text: str, *, duckdb: bool) -> Rewritten:
    changes: list[str] = []
    out: list[str] = []
    last = 0
    for start, end in _config_spans(text):
        call = text[start:end]
        fixed = SQL_EXTERNAL.sub("materialized='table'", call)
        if fixed != call:
            changes.append("materialized: table")
        renamed = SQL_PARTITION_BY.sub("partitioned_by", fixed) if duckdb else fixed
        if renamed != fixed:
            changes.append("partition_by to partitioned_by")
        out.extend((text[last:start], renamed))
        last = end
    out.append(text[last:])
    return Rewritten("".join(out), tuple(dict.fromkeys(changes)))


def _config_spans(text: str) -> Iterator[tuple[int, int]]:
    """The start and end of each `config(...)` call in a model's SQL, its quotes
    and nested brackets respected; a call that never closes is skipped."""
    position = 0
    while match := CONFIG_CALL.search(text, position):
        depth, quote, index = 1, "", match.end()
        while index < len(text) and depth:
            char = text[index]
            if quote:
                quote = "" if char == quote else quote
            elif char in "'\"":
                quote = char
            elif char in "([{":
                depth += 1
            elif char in ")]}":
                depth -= 1
            index += 1
        if depth:
            return
        yield match.start(), index
        position = index


def _unrecognised(
    root: Path, path: Path, text: str, *, duckdb: bool
) -> Iterator[dict[str, object]]:
    """The marts' materializations in a rewritten file that the migration does
    not know, or that a duckdb mart cannot have."""
    file = path.relative_to(root).as_posix()
    known = LAKE_KNOWN if duckdb else KNOWN

    def left(field: str, value: str) -> dict[str, object]:
        return _left(file, field, value, duckdb=duckdb)

    if file == DBT_PROJECT:
        for field, value in _project_values(text, known):
            yield left(field, value)
        return
    folder = next(
        (f for f in _model_folders(root) if path.is_relative_to(f)), root / "transform"
    )
    if "marts" not in path.relative_to(folder).parts[:-1]:
        return
    if path.suffix == ".sql":
        for start, end in _config_spans(text):
            for found in SQL_MATERIALIZED.finditer(text[start:end]):
                value = found.group(1).strip()
                if value.strip("'\"") not in known:
                    yield left(f"{path.stem}.config.materialized", value)
        return
    try:
        document = yaml.safe_load(text)
    except (yaml.YAMLError, UnicodeError):
        return
    models = document.get("models") if isinstance(document, dict) else None
    for model in models if isinstance(models, list) else []:
        config = model.get("config") if isinstance(model, dict) else None
        materialized = config.get("materialized") if isinstance(config, dict) else None
        if materialized is not None and str(materialized) not in known:
            yield left(f"{model.get('name')}.config.materialized", str(materialized))


def _project_values(text: str, known: frozenset[str]) -> Iterator[tuple[str, str]]:
    """The `+materialized` values in dbt_project.yml that reach the marts: set in
    a marts folder or on a node above the layer folders."""
    try:
        document = yaml.safe_load(text)
    except (yaml.YAMLError, UnicodeError):
        return
    models = document.get("models") if isinstance(document, dict) else None

    def walk(node: object, path: tuple[str, ...]) -> Iterator[tuple[str, ...]]:
        if not isinstance(node, dict):
            return
        for key, value in node.items():
            if key in ("+materialized", "materialized"):
                reaches = "marts" in path or not LAYERS & set(path)
                if reaches and str(value) not in known:
                    yield (*path, str(key), str(value))
            elif isinstance(key, str) and not key.startswith("+"):
                yield from walk(value, (*path, key))

    for *path, key, value in walk(models, ()):
        yield ".".join(["models", *path, key]), value


def _left(file: str, field: str, value: str, *, duckdb: bool) -> dict[str, object]:
    return {
        "file": file,
        "code": MATERIALIZATION_RULE,
        "field": field,
        "value": value,
        "reason": "a duckdb mart is a table in the lake, and a view or an "
        "ephemeral mart leaves nothing there to publish; the migration passes "
        "only table and incremental"
        if duckdb
        else "the migration knows only table, incremental, view and ephemeral",
        "suggestion": "set the mart's materialized to table, or incremental "
        "for a large fact, then run mb check",
    }


def _schema_macro(root: Path) -> dict[str, object] | None:
    """Replaces the project's schema macro with the shipped one when it is still
    the format 3 text; says so when it is neither."""
    path = root / SCHEMA_MACRO
    if not path.is_file() or path.is_symlink():
        return None
    ensure_inside(root, path)
    shipped = (ASSETS / "project/generate_schema_name.sql").read_bytes()
    current = path.read_bytes()
    if current == shipped:
        return None
    if sha256(current) == FORMAT_3_SCHEMA_MACRO_SHA256:
        path.write_bytes(shipped)
        return {"file": SCHEMA_MACRO, "status": "replaced"}
    return {
        "file": SCHEMA_MACRO,
        "status": "kept",
        "suggestion": "add generate_database_name from the shipped macro "
        "(mb init writes it) so a marts model is built in the lake",
    }
