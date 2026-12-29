"""Format 7 to 8: DuckDB 2 loads, builds and serves.

DuckDB 2 answers some SQL in another way than 1.5 did, and refuses some that 1.5
ran. Whether a place matters is for its author to say, so this migration changes
no file but the format line. It lists each place it finds:

- in the `.sql` files under `transform/` of a project that builds on DuckDB, and in
  the SQL of the fields under `semantic/` of any project: a division that stops at
  zero, a `try()` around a logarithm or a root that is no longer null, a `~` that now
  matches a part of a text, and a lambda written with an arrow;
- in the same `.sql` files: a macro of the project that replaces one of the DuckDB
  adapter's and lacks an argument it is called with now;
- in the fields under `semantic/`: a call of a macro whose name DuckDB 2 has for
  itself;
- in the `.py` files under `pipelines/`: calls that DuckDB's Python package lost,
  dlt's `sql_client()`, which reads the load's files alone and has to be closed, and a
  transaction, which an error in `execute()` ends now.

It names a file it cannot read. It reads words, not meaning: it can name a place that
is fine, and it reads no SQL in YAML or in a Python text. The guide has the whole list
(apps/docs/src/content/docs/guides/upgrading.md, Moving to DuckDB 2).
"""

import ast
import re
from collections.abc import Iterator, Mapping
from pathlib import Path

from metrics_book.brand.assets import ensure_inside
from metrics_book.project import STACK_FILE, parse_yaml
from metrics_book.upgrade.format_3 import TRANSFORM, _files
from metrics_book.upgrade.stack_file import write_core_format

ZERO = "stops the query where the divisor is 0, and gave null; use nullif(..., 0)"
MATCH = (
    "is true when the pattern matches a part of the text; write ^(?: and )$ around it "
    "for the whole"
)
TRY = (
    "gives -inf, inf or nan where the value is out of range, and gave null; use a case "
    "or nullif(..., 0)"
)
ARROW = "is refused; write lambda x: ..."
MACRO = "is called with one more argument now; add {}={} to its own"
NAME = "calls a name that DuckDB 2 may have for itself; rename a macro of yours"
GONE = "is gone from {} in DuckDB's Python package; use {}"
CLIENT = (
    "opens the load's own files and nothing else, and has to be closed before the "
    "source ends"
)
TRANSACTION = (
    "is ended by an error in execute() now, one you catch too: the next statement is "
    "refused, and a commit saves nothing and raises nothing; roll back and start again"
)
NOTICE = (
    "Copy the volumes build, marts and anfra_config before you deploy: after the "
    "first load or build there is no way back without them. The guide has the steps, "
    "under Moving to DuckDB 2."
)
FOUND_LENGTH = 160

# What is no SQL of the file's own: a template's tags and comments, comments, texts.
# A value in {{ }} and a quoted name stand for a word.
NOT_SQL = re.compile(
    r"(?P<blank>{#.*?#}|{%.*?%}|--[^\n]*|/\*.*?\*/)"
    r"|(?P<word>{{.*?}}|\"(?:\"\"|[^\"])*\")"
    r"|(?P<text>'(?:''|[^'])*')",
    re.DOTALL,
)
AML_SQL = re.compile(r"@sql\b(.*?);;", re.DOTALL)
DIVISION = re.compile(r"(?<!/)//(?!/)|%")
DIVIDING_CALL = re.compile(r"\b(?:divide|mod)\s*\(", re.IGNORECASE)
NUMBER = r"0*\.?0*[1-9][\d_.]*"
NEVER_ZERO = re.compile(rf"\s*(?:nullif\s*\(|{NUMBER})", re.IGNORECASE)
NUMBER_ALONE = re.compile(rf"\s*{NUMBER}\s*")
NULLIF = re.compile(r"\s*nullif\s*\(", re.IGNORECASE)
TRY_CALL = re.compile(r"\btry\s*\(", re.IGNORECASE)
HAS_A_RANGE = re.compile(
    r"\b(?:ln|log|log2|log10|sqrt|acos|asin|atanh|gamma|lgamma|cot)\s*\(",
    re.IGNORECASE,
)
PATTERN = re.compile(r"(?<![~!])!?~(?![~*])")
# With a | the ^ and the $ may each hold for one side alone, but not around one group.
WHOLE_TEXT = re.compile(r"\s*'\^(?:(?:''|[^'|])*(?<!\\)|\((?:''|[^'()\\])*\))\$'")
LAMBDA = re.compile(r"[(,]\s*(?:\w+|\(\s*\w+(?:\s*,\s*\w+)*\s*\))\s*(->)(?!>|\s*['\d])")
DUCKDB_NAME = re.compile(
    r"\b(?:aws|avro|glue|s3|s3tables|cloudformation|quack|sirius)_\w*\s*\(",
    re.IGNORECASE,
)
# What dbt's DuckDB adapter calls a macro with since 1.12, where a project may have one
# of the same name. It looks for a prefixed one of create_table_as alone.
NEW_ARGUMENTS = {
    "create_table_as": ("table_options", "none"),
    "py_write_table": ("table_options", "none"),
    "store_relation": ("wrote_sentinel", "false"),
}
MACRO_MADE = re.compile(
    r"{%[-+]?\s*macro\s+((?:duckdb__|default__)?create_table_as|py_write_table"
    r"|store_relation)\s*\((.*?)\)\s*[-+]?%}",
    re.DOTALL,
)
INSTEAD = {
    "arrow": "to_arrow_reader()",
    "fetch_arrow_table": "to_arrow_table()",
    "fetch_record_batch": "to_arrow_reader()",
    "pl": "sql(...).pl()",
}
RUNS = {"execute", "sql", "query"}
BEGIN = re.compile(r"\s*(?:begin|start\s+transaction)\b", re.IGNORECASE)
RELATION = {"sql", "query"}
GONE_FROM_RELATION = {"fetchone", "fetchmany", "fetch_df_chunk", "execute"}


def migrate(root: Path) -> dict[str, object]:
    """Moves the project at root to format 8 and lists what to look at."""
    write_core_format(root)
    stack = parse_yaml(STACK_FILE, (root / STACK_FILE).read_text())
    warehouse = stack.get("warehouse")
    builds = warehouse.get("type") if isinstance(warehouse, dict) else None
    places: list[dict[str, object]] = []
    unreadable: list[str] = []
    for folder, suffix, read in (
        (TRANSFORM, ".sql", transform_places),
        ("semantic", ".aml", field_places),
        ("pipelines", ".py", python_places),
    ):
        if folder == TRANSFORM and builds != "duckdb":
            continue
        if not (root / folder).is_dir():
            continue
        for path in _files(root / folder, (suffix,)):
            ensure_inside(root, path)
            file = path.relative_to(root).as_posix()
            try:
                text = path.read_text(encoding="utf-8-sig")
                found = sorted(set(read(text)))
            except (UnicodeError, SyntaxError, ValueError, RecursionError):
                unreadable.append(file)
                continue
            lines = text.split("\n")
            places += [
                {
                    "file": file,
                    "line": line,
                    "found": lines[line - 1].strip()[:FOUND_LENGTH],
                    "reason": reason,
                }
                for line, reason in found
            ]
    return {
        "places_to_check": places,
        "files_unreadable": unreadable,
        "notice": NOTICE,
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    places = report.get("places_to_check")
    unreadable = report.get("files_unreadable")
    return [
        *(
            f"look at {each['file']}:{each['line']}: {each['reason']}: {each['found']}"
            for each in (places if isinstance(places, list) else [])
        ),
        *(
            f"look at {file} yourself: it could not be read"
            for file in (unreadable if isinstance(unreadable, list) else [])
        ),
        str(report.get("notice", NOTICE)),
    ]


def transform_places(text: str) -> Iterator[tuple[int, str]]:
    """The same of a file under transform/, and the macros it replaces."""
    yield from sql_places(text)
    for match in MACRO_MADE.finditer(text):
        argument, value = NEW_ARGUMENTS[match[1].split("__")[-1]]
        if not re.search(rf"\b{argument}\b", match[2]):
            line = text.count("\n", 0, match.start()) + 1
            yield line, f"`{match[1]}` {MACRO.format(argument, value)}"


def sql_places(text: str) -> Iterator[tuple[int, str]]:
    """The line and the reason of each place in a file of SQL."""
    sql = NOT_SQL.sub(_masked, text)

    def at(position: int, what: str, reason: str) -> tuple[int, str]:
        return text.count("\n", 0, position) + 1, f"`{what}` {reason}"

    for match in DIVISION.finditer(sql):
        if not NEVER_ZERO.match(sql, match.end()):
            yield at(match.start(), match[0], ZERO)
    for match in DIVIDING_CALL.finditer(sql):
        if not _never_zero(_arguments(sql, match.end())):
            yield at(match.start(), match[0].rstrip("( \n") + "()", ZERO)
    for match in TRY_CALL.finditer(sql):
        if HAS_A_RANGE.search(",".join(_arguments(sql, match.end()))):
            yield at(match.start(), "try()", TRY)
    for match in PATTERN.finditer(sql):
        if not WHOLE_TEXT.match(text, match.end()):
            yield at(match.start(), match[0], MATCH)
    for match in LAMBDA.finditer(sql):
        yield at(match.start(1), "->", ARROW)


def field_places(text: str) -> Iterator[tuple[int, str]]:
    """The same of an AML file, in the SQL of its fields."""
    for field in AML_SQL.finditer(text):
        before = text.count("\n", 0, field.start(1))
        for line, reason in sql_places(field[1]):
            yield before + line, reason
        sql = NOT_SQL.sub(_masked, field[1])
        for match in DUCKDB_NAME.finditer(sql):
            line = sql.count("\n", 0, match.start()) + 1
            yield before + line, f"`{match[0].rstrip('( ')}()` {NAME}"


def python_places(text: str) -> Iterator[tuple[int, str]]:
    """The line and the reason of each call in a pipeline. SyntaxError or ValueError
    for a text that is no Python."""
    tree = ast.parse(text)
    asks_duckdb = "duckdb" in text or "sql_client" in text
    nodes = list(ast.walk(tree))
    modules = {
        each.asname or each.name
        for node in nodes
        if isinstance(node, ast.Import)
        for each in node.names
        if each.name == "duckdb"
    }
    for node in nodes:
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
            continue
        name, line = node.func.attr, node.func.end_lineno or node.lineno
        of = node.func.value
        # What the call is made on, where that is a call itself: sql() of c.sql(...).
        made_by = (
            of.func.attr
            if isinstance(of, ast.Call) and isinstance(of.func, ast.Attribute)
            else None
        )
        if name == "sql_client":
            yield line, f"`sql_client()` {CLIENT}"
        elif not asks_duckdb:
            continue
        elif name == "begin" or (name in RUNS and _begins(node.args)):
            yield line, f"`{name}()` of a transaction {TRANSACTION}"
        elif made_by in RELATION:
            if name in GONE_FROM_RELATION:
                gone = GONE.format("a relation", "connection.execute(...).fetchall()")
                yield line, f"`{made_by}().{name}()` {gone}"
        elif name in INSTEAD:
            # duckdb.arrow(table) makes a relation, and stays.
            if name == "arrow" and node.args and _is_one_of(of, modules):
                continue
            yield line, f"`{name}()` {GONE.format('a connection', INSTEAD[name])}"


def _masked(match: re.Match[str]) -> str:
    """As long as what it stands for, with its lines."""
    if match.lastgroup == "text":
        return "'" + re.sub(r"[^\n]", " ", match[0][1:-1]) + "'"
    return re.sub(r"[^\n]", "_" if match.lastgroup == "word" else " ", match[0])


def _begins(arguments: list[ast.expr]) -> bool:
    """Whether the first argument is a text that starts a transaction."""
    return (
        bool(arguments)
        and isinstance(arguments[0], ast.Constant)
        and isinstance(arguments[0].value, str)
        and BEGIN.match(arguments[0].value) is not None
    )


def _is_one_of(node: ast.expr, names: set[str]) -> bool:
    return isinstance(node, ast.Name) and node.id in names


def _never_zero(arguments: list[str]) -> bool:
    """Whether the whole last argument is a number other than 0, or one nullif()."""
    if not arguments:
        return False
    divisor = arguments[-1]
    if NUMBER_ALONE.fullmatch(divisor):
        return True
    call = NULLIF.match(divisor)
    if call is None:
        return False
    depth = 1
    for position in range(call.end(), len(divisor)):
        depth += {"(": 1, ")": -1}.get(divisor[position], 0)
        if depth == 0:
            return not divisor[position + 1 :].strip()
    return False


def _arguments(sql: str, start: int) -> list[str]:
    """The arguments of the call whose first begins at start; none for a call that
    does not end."""
    depth, last = 0, start
    found: list[str] = []
    for position in range(start, len(sql)):
        character = sql[position]
        if character in "([":
            depth += 1
        elif character in ")]":
            if depth == 0:
                return [*found, sql[last:position]]
            depth -= 1
        elif character == "," and depth == 0:
            found.append(sql[last:position])
            last = position + 1
    return []
