"""Bind an alert query to the exact AML served by its anfra image."""

import hashlib
import os
import re
import stat
import sys
from collections import defaultdict
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import NamedTuple

from metrics_book.semantic_rules.aml import (
    AmlBlock,
    Parsed,
    Parser,
    Token,
    files_under,
    resolve_files,
    tokenize,
)

PREFIX = "mb_source_"
MAX_AML_BYTES = 32 * 1024 * 1024


def served_files(root: Path) -> Iterator[tuple[Path, str]]:
    """Each AML file anfra may serve from root, and its path under root."""
    for path in files_under(root, missing_ok=True):
        parts = path.relative_to(root).parts
        if path.suffix.lower() == ".aml" and not any(
            part.startswith(".") or part.endswith(".key") for part in parts
        ):
            yield path, "/".join(parts)


def _read(path: Path) -> bytes:
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_AML_BYTES:
            raise ValueError(f"{path}: expected an AML file of at most 32 MiB")
        data = stream.read(MAX_AML_BYTES + 1)
        if len(data) > MAX_AML_BYTES:
            raise ValueError(f"{path}: expected an AML file of at most 32 MiB")
        return data


# The compiler can expand clock expressions before emitting SQL. Only these
# known functions in served AML qualify a page's fixed-date filters for replay
# without compiling again. New functions take the comparison-compile path.
# Each returns a value from its arguments alone and reads no clock. A string
# one of them turns into a clock read, as cast('today' as date) does on
# Postgres, holds a clock word that the checks below refuse; one built at run
# time, as cast('to' || 'day' as date), keeps the same SQL, and the api never
# keeps its answer (semantic_source_clock_security_test.py).
_FIXED_CALLS = {
    "abs",
    "and",
    "average",
    "avg",
    "case",
    "cast",
    "coalesce",
    "count",
    "count_distinct",
    "date_diff",
    "date_trunc",
    "day",
    "dimensionalize",
    "extract",
    "filter",
    "greatest",
    "group",
    "keep_grains",
    "least",
    "max",
    "max_by",
    "median",
    "min",
    "month",
    "nullif",
    "of_all",
    "or",
    "percent_of_total",
    "r",
    "relationship",
    "round",
    "running_total",
    "safe_divide",
    "select",
    "sum",
    "unique",
    "week",
    "where",
    "with_relationships",
    "year",
}
_CLOCK_WORDS = (
    r"matches|now|today|yesterday|tomorrow|ago|current_(?:date|time|timestamp)|"
    r"localtime|localtimestamp|seconds?|minutes?|hours?"
)
_CLOCK = re.compile(
    r"@(?![0-9]{4}-[0-9]{2}-[0-9]{2}(?=[,)}\s]|$))|\b(?:" + _CLOCK_WORDS + r")\b",
    re.IGNORECASE | re.ASCII,
)
# Postgres reads 'now', 'today', 'tomorrow' and 'yesterday' in a date or time
# string as the clock beside any character but a letter: '_now', 'today_' and
# 'today10:00' too, which \b misses. DuckDB reads none of them. Read across a
# whole heredoc, names and dollar quotes included, which only refuses more.
_CLOCK_STRING = re.compile(
    r"(?<![a-z])(?:now|today|tomorrow|yesterday)(?![a-z])",
    re.IGNORECASE | re.ASCII,
)
# Postgres joins two strings with only whitespace and a line break between
# them, and a carriage return alone is a line break: 'no'\n'w' and 'no'\r'w'
# are 'now'. A string of whitespace and a line break matches too, which only
# refuses more.
_JOINED_STRINGS = re.compile(r"'[ \t\f\v]*[\r\n]\s*'")
# AML properties whose strings name a table, a type or a format, or describe
# a field, and never reach SQL as a string. Every other string, such as a
# filter value or a function argument, is read like SQL.
_NAMING_PROPERTIES = frozenset(
    {"data_source_name", "description", "format", "label", "table_name", "type"}
)
# A Unicode escape string spells a letter without a backslash:
# U&'n!006Fw' UESCAPE '!' is 'now'.
_UNICODE_ESCAPE = re.compile(r"\bu&['\"]|\buescape\b", re.IGNORECASE | re.ASCII)
_CALL = re.compile(r"\b(\w+)\s*\(", re.ASCII)


class CalendarRefusal(NamedTuple):
    """Why a semantic source's SQL may hold a clock read, so a page's answer
    is never replayed on a later day without a compile."""

    path: str
    line: int
    rule: str
    text: str


def calendar_refusal(tokens: list[Token], path: str) -> CalendarRefusal | None:
    """The first construct in one file that anfra may expand from the clock
    when it compiles, so its SQL may differ on a later day.

    A clock read the warehouse makes at run time, such as a string joined by
    || and cast to a date, keeps the same SQL; the api never keeps that
    answer (masked-plan.ts, planFunctionOffList with "replay")."""

    def refused(token: Token, rule: str, text: str) -> CalendarRefusal:
        return CalendarRefusal(path, token.line, rule, text)

    for index, token in enumerate(tokens):
        if token.kind == "tag":
            continue
        if index >= 2 and token.kind in {"string", "heredoc"}:
            prop, opener = tokens[index - 2 : index]
            if (opener.kind == ":" and prop.text in {"description", "label"}) or (
                opener.kind == "(" and prop.kind == "tag"
            ):
                continue
        if found := _CLOCK.search(token.text):
            return refused(token, "clock", found[0])
        if token.kind == "heredoc" and (
            marker := next(
                (m for m in ("/*", "//", "--", "\\") if m in token.text), None
            )
        ):
            return refused(token, "comment_or_escape", marker)
        if (
            token.kind == "word"
            and tokens[index + 1].kind == "("
            and token.text.lower() not in _FIXED_CALLS
        ):
            return refused(token, "call", token.text)
        if token.kind not in {"heredoc", "string"}:
            continue
        if name := next(
            (n for n in _CALL.findall(token.text) if n.lower() not in _FIXED_CALLS),
            None,
        ):
            return refused(token, "call", name)
        if token.kind == "string":
            names = (
                index >= 2
                and tokens[index - 1].kind == ":"
                and tokens[index - 2].text in _NAMING_PROPERTIES
            )
            if names:
                continue
            # Any other string is read like SQL.
            if "\\" in token.text:
                return refused(token, "comment_or_escape", "\\")
        # ${name} puts another AML value into this SQL or AQL, unread here.
        if "${" in token.text:
            return refused(token, "interpolation", "${")
        if found := _CLOCK_STRING.search(token.text):
            return refused(token, "clock", found[0])
        if found := _UNICODE_ESCAPE.search(token.text):
            return refused(token, "unicode_escape", found[0])
        if found := _JOINED_STRINGS.search(token.text):
            return refused(token, "joined_strings", found[0])
    return None


class SemanticSource(NamedTuple):
    digest: str
    blocks: tuple[AmlBlock, ...]
    fixed_calendar_source: bool
    # The first reason the source is not fixed, None when it is.
    fixed_calendar_refusal: CalendarRefusal | None = None
    # Each dataset's compile digest (dataset_digests), when one was asked for
    # and every dataset's inputs could be placed; () otherwise.
    dataset_digests: tuple[tuple[str, str], ...] = ()
    # Every `model.dimension` declared `type: 'text'`, sorted: a value filtered
    # on one is compared as text, so the api holds its SQL across days.
    text_fields: tuple[str, ...] = ()


def text_fields(blocks: tuple[AmlBlock, ...]) -> tuple[str, ...]:
    """The qualified names of the dimensions of models that say `type: 'text'`.
    A dimension that says nothing, or any other type, is not listed: the api
    then judges a value filtered on it as one on a date field. Neither is one
    whose properties the parser could not read plainly (a property written
    twice), or one a dataset declares again through `model:`, which may say
    another type."""
    redeclared = {
        f"{field.model}.{field.name}"
        for block in blocks
        if block.kind == "dataset"
        for field in block.fields
        if field.kind == "dimension" and field.model is not None
    }
    return tuple(
        sorted(
            {
                f"{block.name}.{field.name}"
                for block in blocks
                if block.kind == "model"
                for field in block.fields
                if field.kind == "dimension"
                and field.type == "text"
                and not field.skipped
            }
            - redeclared
        )
    )


# Names what a dataset digest covers; a change to what it covers changes it.
DATASET_DIGEST_FORMAT = b"metrics-book dataset compile digest 2"


# Text anfra shows people and never compiles: a name in it reads nothing.
_PROSE = frozenset({"description", "label"})


def block_words(tokens: list[Token]) -> list[tuple[str, str, frozenset[str]]]:
    """Each top-level block of a file: its keyword, its name and every word in
    its code, strings, SQL and AQL, casefolded, but not in a description or
    label."""
    found: list[tuple[str, str, set[str]]] = []
    depth = 0
    for index, token in enumerate(tokens):
        if (
            depth == 0
            and token.kind == "word"
            and token.text in ("Model", "Dataset", "Relationship")
            and index + 1 < len(tokens)
        ):
            found.append((token.text, tokens[index + 1].text, set()))
        depth += token.kind == "{"
        depth -= token.kind == "}"
        prose = (
            index >= 2
            and tokens[index - 1].kind == ":"
            and tokens[index - 2].text in _PROSE
        )
        if found and token.kind in ("word", "string", "heredoc") and not prose:
            found[-1][2].update(
                word.casefold() for word in re.findall(r"[A-Za-z_]\w*", token.text)
            )
    return [(kind, name, frozenset(words)) for kind, name, words in found]


def dataset_digests(
    blocks: tuple[AmlBlock, ...],
    files: dict[Path, tuple[str, bytes]],
    words: dict[Path, list[tuple[str, str, frozenset[str]]]],
    context: bytes,
) -> tuple[tuple[str, str], ...]:
    """A digest per dataset of everything its compile reads, so compiled SQL
    is kept across a deploy that changes only other datasets.

    The catalog reads only plain Model, Dataset and Relationship blocks; any
    other form is refused before this runs (AmlFormUnsupportedError), so a
    dataset's compile reads no other Dataset. It reads its own block, and every
    Model and Relationship block whose name that block's code, SQL or AQL
    names, and every one those name in turn, to the end: a query model's
    `{{ #base }}` reads base. Besides them, `context`: the warehouse anfra
    compiles for. Each digest covers the whole files that hold them, and the
    dataset's name, so no two datasets share one. A dataset that names a
    model it does not find once, or reaches a name declared more than once,
    gets none, and the api keys it by the whole source digest."""
    declared: dict[str, list[tuple[Path, frozenset[str]]]] = defaultdict(list)
    own: dict[str, frozenset[str]] = {}
    for path, found in words.items():
        for kind, name, mentioned in found:
            if kind == "Dataset":
                own[name] = mentioned
            else:
                # In any case: a name anfra may match in another case reads it.
                declared[name.casefold()].append((path, mentioned))
    result: list[tuple[str, str]] = []
    for block in blocks:
        if block.kind != "dataset" or block.name not in own:
            continue
        required = {
            name.casefold()
            for name in (
                *block.models,
                *(end for join in block.relationships for end in (join[0], join[2])),
                *(detail.name for detail in block.join_details),
            )
        }
        placed = all(len(declared.get(name, [])) == 1 for name in required)
        reads, seen = {block.path}, set(required)
        frontier = [*required, *own[block.name]]
        while frontier and placed:
            entries = declared.get(frontier.pop(), [])
            if not entries:
                continue
            placed = len(entries) == 1
            path, mentioned = entries[0]
            reads.add(path)
            for name in mentioned - seen:
                seen.add(name)
                frontier.append(name)
        if not placed:
            continue
        digest = hashlib.sha256(DATASET_DIGEST_FORMAT)
        for part in (block.name.encode(), context):
            digest.update(len(part).to_bytes(8) + part)
        for relative, data in sorted(files[each] for each in reads):
            encoded = relative.encode()
            digest.update(len(encoded).to_bytes(8) + encoded + data)
        result.append((block.name, digest.hexdigest()))
    return tuple(result)


def read_semantic_source(
    root: Path, read_file: Callable[[Path], bytes] = _read
) -> tuple[str, tuple[AmlBlock, ...]]:
    source = semantic_source_catalog(root, read_file)
    return source.digest, source.blocks


def semantic_source_catalog(
    root: Path,
    read_file: Callable[[Path], bytes] = _read,
    *,
    compile_context: bytes | None = None,
) -> SemanticSource:
    """The served source's digest and blocks, and with `compile_context` (the
    warehouse anfra compiles for) each dataset's compile digest."""
    digest = hashlib.sha256()
    files: list[Parsed] = []
    refusal: CalendarRefusal | None = None
    hashed: dict[Path, tuple[str, bytes]] = {}
    words: dict[Path, list[tuple[str, str, frozenset[str]]]] = {}
    # A file anfra may serve that the reader does not read: no dataset's
    # inputs can then be placed.
    unread = False
    for path, name in served_files(root):
        data = read_file(path)
        relative = name.encode()
        digest.update(
            len(relative).to_bytes(8) + relative + hashlib.sha256(data).digest()
        )
        hashed[path] = (name, hashlib.sha256(data).digest())
        if path.suffix != ".aml":
            unread = True
            refusal = refusal or CalendarRefusal(name, 1, "file_not_read", path.suffix)
            # anfra serves these files; the published catalog parses lowercase AML.
            # The API refuses a query naming the prefix anywhere, in any case,
            # so a name that only contains it could never be asked for.
            if PREFIX.encode() in data.lower():
                raise ValueError(
                    f"{path}: {PREFIX} is reserved for alert source checks"
                )
            continue
        tokens = tokenize(data.decode(), path)
        words[path] = block_words(tokens)
        refusal = refusal or calendar_refusal(tokens, name)
        parsed = Parser(path, tokens).read()
        for declared in (
            declared
            for block, _ in parsed.blocks
            for declared in (block.name, *(field.name for field in block.fields))
        ):
            if PREFIX in declared.casefold():
                raise ValueError(
                    f"{path}: {declared} contains {PREFIX}, which is reserved for "
                    "alert source checks. Rename it without that prefix."
                )
        files.append(parsed)
    blocks = resolve_files(files)
    return SemanticSource(
        digest.hexdigest(),
        blocks,
        refusal is None,
        refusal,
        ()
        if compile_context is None or unread
        else dataset_digests(blocks, hashed, words, compile_context),
        text_fields(blocks),
    )


def fixed_calendar_refusal(root: Path) -> CalendarRefusal | None:
    """Why the semantic source under root may read the clock, or None when
    its compiled SQL holds as long as its dates do. For `mb check` on a working
    tree, whose other rules read a symlinked file too (aml.read_repo) and which
    refuses it as semantic.file_linked; the reader that serves a source fails."""
    return semantic_source_catalog(root, Path.read_bytes).fixed_calendar_refusal


def prepare_serving_source(root: Path) -> str:
    digest, blocks = read_semantic_source(root)
    positions: dict[Path, list[int]] = defaultdict(list)
    for block in blocks:
        if block.kind == "dataset":
            positions[block.path].append(block.closing_offset)
    marker = (
        f"\n  metric {PREFIX}{digest} {{ label: 'Alert source check' type: 'number' "
        "hidden: true definition: @aql 1 ;; }\n"
    )
    for path, offsets in positions.items():
        text = _read(path).decode()
        for offset in reversed(offsets):
            text = text[:offset] + marker + text[offset:]
        path.write_bytes(text.encode())
    return digest


if __name__ == "__main__":
    root = Path(sys.argv[2])
    match sys.argv[1]:
        case "prepare":
            print(prepare_serving_source(root))
        case "digest":
            print(read_semantic_source(root)[0])
        case _:
            sys.exit("expected prepare or digest")
