"""Refuse a model field whose raw `@sql` calls a function that reads beyond its
arguments (docs/security/threat_model.md, "security review M1").

The API's plan wall refuses such a call in every compiled plan, but anfra's
`show` reply carries no model field definitions, so the API cannot prove a plan
free of one before anfra runs it. A field like
`@sql current_setting('threads') || {{ #SOURCE.channel }};;` would run in the
warehouse once before the answer is refused. This check closes that at build
time: no call, cast or bare session value of the plan wall's deny list
(`plan_wall.py`, generated from `masked-plan.ts`) may appear in the raw SQL of a
model field. A field that needs such a read gets it from a dbt model.

The scan is lexical, not a parse. It skips strings, quoted names, dollar-quoted
text and comments, so text inside them is never a call. Where DuckDB and
Postgres could read the same text two ways (block comments that nest or not,
backslashes in a string or not), it reads it each way and refuses what any of
them calls. A call that is a quoted name, a qualified name
(`pg_catalog.current_setting`) or spaced from its `(` by a comment is refused
all the same. A `U&"..."` quoted identifier, whose escapes spell a name this
scan cannot read, is refused outright (DuckDB has no such form). It is a floor:
the plan wall still refuses what it sees.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, tokenize
from metrics_book.semantic_rules.plan_wall import (
    READS_BEYOND_ARGUMENTS,
    READS_BEYOND_ARGUMENTS_FORMS,
)
from metrics_book.semantic_rules.rules import Problem

# SQL session values a field can name with no parentheses.
SESSION_VALUES = frozenset(
    {
        "current_user",
        "session_user",
        "current_role",
        "current_catalog",
        "current_schema",
        "system_user",
        "user",
    }
)
RULE = (
    "a model field's raw @sql may not call, cast to or name a function that "
    "reads beyond its arguments: files, SQL or relations named by text, "
    "settings, the catalog, sequences, the session (the API's plan wall refuses "
    "each in a plan, but only after anfra ran it)"
)
SUGGESTION = (
    "Read it in a dbt model and expose the result as a column the field reads "
    "with {{ #SOURCE.<column> }}."
)
PLACEHOLDER = re.compile(r"\{\{.*?\}\}", re.S)
WORD = re.compile(r"[^\W\d][\w$]*")
NUMBER = re.compile(r"\d[\w.]*")
DOLLAR_TAG = re.compile(r"\$(?:[^\W\d]\w*)?\$")
# A leading underscore is the array type: _regclass, _xml.
CAST_TYPE = re.compile(r"^_?reg|^_?xml$")
# Types Postgres also lets a field call like a function: regrole('postgres').
# Exact names, never a `reg` prefix: regexp_replace and regr_* are plain.
CAST_FUNCTIONS = frozenset(
    {
        "regclass",
        "regcollation",
        "regconfig",
        "regdictionary",
        "regnamespace",
        "regoper",
        "regoperator",
        "regproc",
        "regprocedure",
        "regrole",
        "regtype",
        "xml",
    }
)
# Calls shaped like CAST( value AS type ): TREAT is Postgres' spelling too.
CAST_CALLS = frozenset({"cast", "try_cast", "treat"})
UNICODE_IDENTIFIER = "U& quoted identifier"


@dataclass(frozen=True)
class Piece:
    """One lexical piece of raw SQL: `word`, `quoted` (a quoted name), `string`,
    `::`, or a single punctuation mark; `at` is its offset."""

    kind: str
    text: str
    at: int


def comment_end(sql: str, at: int, *, nested: bool) -> int:
    """Where the comment starting at `at` ends: its newline, or its closing
    `*/`, which pairs with inner `/*` when `nested`."""
    if sql.startswith("--", at):
        end = sql.find("\n", at)
        return len(sql) if end < 0 else end
    depth, index = 1, at + 2
    while index < len(sql):
        if nested and sql.startswith("/*", index):
            depth, index = depth + 1, index + 2
        elif sql.startswith("*/", index):
            depth, index = depth - 1, index + 2
            if depth == 0:
                return index
        else:
            index += 1
    return len(sql)


def string_prefix(sql: str, at: int) -> str:
    """`E` or `U&` when it starts a string at `at` (touching the quote), else ''."""
    for prefix in ("e", "u&"):
        quote = at + len(prefix)
        if sql[at:quote].casefold() == prefix and sql[quote : quote + 1] == "'":
            return sql[at:quote]
    return ""


def pieces(sql: str, *, nested: bool, backslash: bool) -> list[Piece]:
    """The lexical pieces of SQL, with string and dollar-quoted text kept whole
    and comments dropped. `backslash`: every string escapes with a backslash."""
    found: list[Piece] = []
    at, size = 0, len(sql)
    while at < size:
        character = sql[at]
        if character.isspace():
            at += 1
        elif sql.startswith(("--", "/*"), at):
            at = comment_end(sql, at, nested=nested)
        elif character == "'" or (prefix := string_prefix(sql, at)):
            # E'..' and U&'..' are strings; their prefix is part of the piece,
            # so a typed literal's next piece is the string either way.
            lead = 0 if character == "'" else len(prefix)
            # An E'..' string escapes with a backslash; any other, with ''.
            escaped = backslash or lead == 1
            start, at = at, at + lead
            end = at + 1
            while end < size:
                if escaped and sql[end] == "\\":
                    end += 2
                elif sql[end] == "'":
                    if sql[end + 1 : end + 2] == "'":
                        end += 2
                    else:
                        break
                else:
                    end += 1
            found.append(Piece("string", sql[start : end + 1], start))
            at = end + 1
        elif character == '"':
            end = at + 1
            while end < size:
                if sql[end] == '"':
                    if sql[end + 1 : end + 2] == '"':
                        end += 2
                    else:
                        break
                else:
                    end += 1
            found.append(
                Piece("quoted", sql[at + 1 : end].replace('""', '"').casefold(), at)
            )
            at = end + 1
        elif character == "$" and (tag := DOLLAR_TAG.match(sql, at)):
            end = sql.find(tag[0], tag.end())
            end = size if end < 0 else end + len(tag[0])
            found.append(Piece("string", sql[at:end], at))
            at = end
        elif sql.startswith("::", at):
            found.append(Piece("::", "::", at))
            at += 2
        elif word := WORD.match(sql, at):
            found.append(Piece("word", word[0].casefold(), at))
            at = word.end()
        elif number := NUMBER.match(sql, at):
            at = number.end()
        else:
            found.append(Piece(character, character, at))
            at += 1
    return found


def _name_chain(found: Sequence[Piece], start: int) -> str | None:
    """The last name of a possibly qualified type name starting at `start`."""
    last = None
    index = start
    while index < len(found) and found[index].kind in ("word", "quoted"):
        last = found[index].text
        if index + 1 < len(found) and found[index + 1].kind == ".":
            index += 2
            continue
        break
    return last


def _cast_type(found: Sequence[Piece], open_at: int) -> tuple[str, int] | None:
    """The type of the CAST( ... AS type ) whose `(` is at `open_at`, and the
    offset of its name, or None."""
    depth, as_at = 0, None
    for index in range(open_at, len(found)):
        kind = found[index].kind
        if kind == "(":
            depth += 1
        elif kind == ")":
            depth -= 1
            if depth == 0:
                break
        elif depth == 1 and kind == "word" and found[index].text == "as":
            as_at = index
    if as_at is None:
        return None
    name = _name_chain(found, as_at + 1)
    return None if name is None else (name, found[as_at + 1].at)


def _denied(name: str) -> bool:
    return name in READS_BEYOND_ARGUMENTS or bool(
        READS_BEYOND_ARGUMENTS_FORMS.search(name)
    )


def _refused_at(stream: Sequence[Piece], index: int) -> tuple[str, int] | None:
    """What the plan wall would refuse at one piece of a stream: (what, offset)."""
    piece = stream[index]
    before = stream[index - 1].kind if index else ""
    after = stream[index + 1].kind if index + 1 < len(stream) else ""
    name = piece.text
    if piece.kind == "::":
        target = _name_chain(stream, index + 1)
        if target and CAST_TYPE.search(target):
            return f"cast to {target}", piece.at
        return None
    if piece.kind not in ("word", "quoted"):
        return None
    if piece.kind == "quoted" and index >= 2:
        # U&"!0063urrent_setting" UESCAPE '!' decodes to a name this scan
        # cannot see; DuckDB has no such form, so it is refused outright.
        amp, lead = stream[index - 1], stream[index - 2]
        if (
            amp.kind == "&"
            and lead.kind == "word"
            and lead.text == "u"
            and lead.at + 1 == amp.at
            and amp.at + 1 == piece.at
        ):
            return UNICODE_IDENTIFIER, lead.at
    if after == "string" and CAST_TYPE.search(name):
        # A typed literal, however the type is written: pg_catalog.regclass 'x'.
        return f"cast to {name}", piece.at
    if after == "(":
        if _denied(name):
            return name, piece.at
        if name.removeprefix("_") in CAST_FUNCTIONS:
            return f"cast to {name}", piece.at
        if piece.kind == "word" and name in CAST_CALLS:
            cast = _cast_type(stream, index + 1)
            if cast and CAST_TYPE.search(cast[0]):
                return f"cast to {cast[0]}", cast[1]
        return None
    if piece.kind != "word" or before == ".":
        return None
    if name in SESSION_VALUES and after != ".":
        return name, piece.at
    return None


def refusals(sql: str) -> list[tuple[str, int]]:
    """Each thing in raw SQL the plan wall would refuse, as (what, offset): the
    name of a call, `cast to <type>`, or a bare session value."""
    found: dict[tuple[str, int], None] = {}
    for nested in (False, True):
        for backslash in (False, True):
            stream = pieces(sql, nested=nested, backslash=backslash)
            for index in range(len(stream)):
                if refused := _refused_at(stream, index):
                    found[refused] = None
    return sorted(found, key=lambda each: each[1])


def _fields(block: AmlBlock) -> list[tuple[AmlField | None, str, int]]:
    """Every `@sql` body in a block, with the field it belongs to (None when it
    sits outside every field) and its line. Metrics are left out: anfra shows a
    dataset's metric definitions, so the API reads those before the plan runs."""
    found = []
    for token in tokenize(block.path.read_text(), block.path):
        if token.kind != "heredoc" or not (
            block.start_line <= token.line <= block.end_line
        ):
            continue
        if not block.path.read_text().startswith("@sql", token.offset):
            continue
        owner = next(
            (
                field
                for field in block.fields
                if field.start_line <= token.line <= field.end_line
            ),
            None,
        )
        if owner is not None and owner.kind == "metric":
            continue
        found.append((owner, token.text, token.line))
    return found


def check_raw_sql(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    problems = []
    for block in blocks:
        for owner, body, line in _fields(block):
            sql = PLACEHOLDER.sub(" __mb_field ", body)
            for what, at in refusals(sql):
                field = f"{block.name}.{owner.name}" if owner else block.name
                problems.append(
                    Problem(
                        block.path,
                        line + sql.count("\n", 0, at),
                        f"{block.kind} {field}: its raw @sql uses {what}, which "
                        "reads beyond its arguments",
                        codes.SEMANTIC_RAW_SQL_READS_BEYOND_ARGUMENTS,
                        field,
                        what,
                        RULE,
                        SUGGESTION,
                    )
                )
    return problems
