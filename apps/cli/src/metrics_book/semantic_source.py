"""Bind an alert query to the exact AML served by its anfra image."""

import hashlib
import os
import re
import stat
import sys
from collections import defaultdict
from collections.abc import Callable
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
_FIXED_CALLS = {
    "abs",
    "and",
    "average",
    "avg",
    "case",
    "coalesce",
    "count",
    "count_distinct",
    "date_diff",
    "day",
    "dimensionalize",
    "filter",
    "group",
    "keep_grains",
    "max",
    "max_by",
    "median",
    "min",
    "month",
    "of_all",
    "or",
    "percent_of_total",
    "r",
    "relationship",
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
_CLOCK = re.compile(
    r"@(?![0-9]{4}-[0-9]{2}-[0-9]{2}(?=[,)}\s]|$))|\b(?:matches|now|today|yesterday|tomorrow|ago|current_(?:date|time|timestamp)|"
    r"localtime|localtimestamp|seconds?|minutes?|hours?)\b",
    re.IGNORECASE | re.ASCII,
)
_CALL = re.compile(r"\b(\w+)\s*\(", re.ASCII)


def _fixed_calendar_source(tokens: list[Token]) -> bool:
    for index, token in enumerate(tokens):
        if token.kind == "tag":
            continue
        if index >= 2 and token.kind in {"string", "heredoc"}:
            prop, opener = tokens[index - 2 : index]
            if (opener.kind == ":" and prop.text in {"description", "label"}) or (
                opener.kind == "(" and prop.kind == "tag"
            ):
                continue
        if _CLOCK.search(token.text):
            return False
        if token.kind == "heredoc" and any(
            marker in token.text for marker in ("/*", "//", "--", "\\")
        ):
            return False
        if (
            token.kind == "word"
            and tokens[index + 1].kind == "("
            and token.text.lower() not in _FIXED_CALLS
        ):
            return False
        if token.kind in {"heredoc", "string"} and any(
            name.lower() not in _FIXED_CALLS for name in _CALL.findall(token.text)
        ):
            return False
    return True


class SemanticSource(NamedTuple):
    digest: str
    blocks: tuple[AmlBlock, ...]
    fixed_calendar_source: bool


def read_semantic_source(
    root: Path, read_file: Callable[[Path], bytes] = _read
) -> tuple[str, tuple[AmlBlock, ...]]:
    source = semantic_source_catalog(root, read_file)
    return source.digest, source.blocks


def semantic_source_catalog(
    root: Path, read_file: Callable[[Path], bytes] = _read
) -> SemanticSource:
    digest = hashlib.sha256()
    files: list[Parsed] = []
    fixed = True
    for path in files_under(root, missing_ok=True):
        parts = path.relative_to(root).parts
        if path.suffix.lower() != ".aml" or any(
            part.startswith(".") or part.endswith(".key") for part in parts
        ):
            continue
        data = read_file(path)
        relative = "/".join(parts).encode()
        digest.update(
            len(relative).to_bytes(8) + relative + hashlib.sha256(data).digest()
        )
        if path.suffix != ".aml":
            fixed = False
            # anfra serves these files; the published catalog parses lowercase AML.
            # The API refuses a query naming the prefix anywhere, in any case,
            # so a name that only contains it could never be asked for.
            if PREFIX.encode() in data.lower():
                raise ValueError(
                    f"{path}: {PREFIX} is reserved for alert source checks"
                )
            continue
        tokens = tokenize(data.decode(), path)
        fixed = fixed and _fixed_calendar_source(tokens)
        parsed = Parser(path, tokens).read()
        for name in (
            name
            for block, _ in parsed.blocks
            for name in (block.name, *(field.name for field in block.fields))
        ):
            if PREFIX in name.casefold():
                raise ValueError(
                    f"{path}: {name} contains {PREFIX}, which is reserved for "
                    "alert source checks. Rename it without that prefix."
                )
        files.append(parsed)
    return SemanticSource(digest.hexdigest(), resolve_files(files), fixed)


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
