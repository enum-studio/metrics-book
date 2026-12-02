"""The project-owned mapping from staging contracts to their fillers."""

import ast
import json
import tomllib
from collections.abc import Mapping, Sequence
from pathlib import Path

from jinja2 import Environment, TemplateSyntaxError
from sqlfmt.api import format_string
from sqlfmt.exception import SqlfmtError
from sqlfmt.mode import Mode

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.templates import TemplateError
from metrics_book.templates.paths import project_path

ADAPTER_ID = "transform/macros/adapter_id.sql"
FILLS = "transform/macros/staging_adapters.sql"
HEADER = """{#
    Which staging models fill each staging contract. mb templates install and
    remove edit only the lines templates.lock.yml says they added. Add your own
    source's staging models here.
#}
{% macro staging_adapters() %}
"""


def _fills_literal(fills: Mapping[str, Sequence[str]]) -> str:
    entries = [
        f"        {json.dumps(key)}: {json.dumps(sorted(set(models)))},\n"
        for key, models in sorted(fills.items())
    ]
    return "{\n" + "".join(entries) + "    }" if entries else "{}"


def render_fills(fills: Mapping[str, Sequence[str]]) -> str:
    return _format_fills(
        HEADER
        + "    {% set fills = "
        + _fills_literal(fills)
        + " %}\n    {{ return(fills) }}\n{% endmacro %}\n"
    )


def unreadable_fills(value: str) -> RefusalError:
    return refuse(
        codes.TEMPLATE_FILLS_UNREADABLE,
        f"{FILLS}: {value}. Expected a literal dictionary of model-name lists.",
        field=FILLS,
        value=value,
        suggestion=(
            "Restore one macro staging_adapters() with "
            '{% set fills = {"<contract>": ["<filler>"]} %}.'
        ),
    )


def read_fills_text(root: Path) -> str | None:
    try:
        path = project_path(root, FILLS)
    except TemplateError as error:
        raise refuse(
            codes.TEMPLATE_FILLS_UNREADABLE,
            str(error),
            field=FILLS,
            value="symlink",
            suggestion=f"Replace {FILLS} with the file itself, then run again.",
        ) from error
    for parent in path.parents:
        if parent == root:
            break
        if parent.exists() and not parent.is_dir():
            raise unreadable_fills(f"{parent.relative_to(root)} is not a directory")
    try:
        return path.read_text(newline="") if path.exists() else None
    except (OSError, UnicodeError) as error:
        raise unreadable_fills(f"{type(error).__name__}: {error}") from error


def _literal_span(text: str) -> tuple[int, int]:
    matches: list[tuple[int, int]] = []
    macros: list[str] = []
    definitions = 0
    offset = 0
    statement: list[tuple[str, int, int]] = []
    try:
        for _, kind, value in Environment(
            keep_trailing_newline=True, autoescape=True
        ).lex(text):
            start = text.index(value, offset)
            offset = start + len(value)
            if kind == "block_begin":
                statement = []
            elif kind == "block_end" and statement:
                words = [token[0] for token in statement]
                if words[0] == "macro" and len(words) > 1:
                    macros.append(words[1])
                    definitions += words[1] == "staging_adapters"
                elif words[0] == "endmacro" and macros:
                    macros.pop()
                elif (
                    macros
                    and macros[-1] == "staging_adapters"
                    and words[:3] == ["set", "fills", "="]
                ):
                    matches.append(
                        (statement[3][1], statement[-1][2])
                        if len(statement) > 3
                        else (start, start)
                    )
                statement = []
            elif kind not in ("whitespace", "comment", "data"):
                statement.append((value, start, offset))
    except TemplateSyntaxError as error:
        raise unreadable_fills(f"{type(error).__name__}: {error}") from error
    if definitions != 1 or len(matches) != 1:
        raise refuse(
            codes.TEMPLATE_FILLS_UNREADABLE,
            f"{FILLS}: found {definitions} staging_adapters macros and "
            f"{len(matches)} set fills assignments; exactly one of each is required.",
            field=FILLS,
            value=definitions if definitions != 1 else len(matches),
            suggestion=f"Correct {FILLS}: keep one macro staging_adapters() "
            "with one literal set fills assignment.",
        )
    return matches[0]


def replace_fills(text: str, fills: Mapping[str, Sequence[str]]) -> str:
    """Replace the fills literal and format the file, retaining other project code."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    start, end = _literal_span(text)
    return _format_fills(text[:start] + _fills_literal(fills) + text[end:])


def _format_fills(text: str) -> str:
    settings = tomllib.loads((ASSETS / "config/sqlfmt.toml").read_text())["tool"][
        "sqlfmt"
    ]
    mode = Mode(**settings)
    try:
        return format_string(text, mode)
    except SqlfmtError as error:
        raise unreadable_fills(f"{type(error).__name__}: {error}") from error


def read_fills(text: str) -> dict[str, list[str]]:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    start, end = _literal_span(text)
    try:
        fills = ast.literal_eval(text[start:end])
    except (SyntaxError, ValueError, TypeError) as error:
        raise unreadable_fills(f"{type(error).__name__}: {error}") from error
    if not isinstance(fills, dict):
        raise unreadable_fills(f"fills has type {type(fills).__name__}")
    for key, models in fills.items():
        if not isinstance(key, str):
            raise unreadable_fills(f"contract key has type {type(key).__name__}")
        if not isinstance(models, list):
            raise unreadable_fills(f"filler list has type {type(models).__name__}")
        for model in models:
            if not isinstance(model, str):
                raise unreadable_fills(f"filler name has type {type(model).__name__}")
    return fills


def add_fills(
    fills: Mapping[str, Sequence[str]], adding: Mapping[str, Sequence[str]]
) -> dict[str, list[str]]:
    return {
        key: sorted(set(fills.get(key, ())) | set(adding.get(key, ())))
        for key in sorted(fills.keys() | adding.keys())
    }


def drop_fills(
    fills: Mapping[str, Sequence[str]], dropping: Mapping[str, Sequence[str]]
) -> dict[str, list[str]]:
    return {
        key: sorted(remaining)
        for key, models in fills.items()
        if (remaining := set(models) - set(dropping.get(key, ())))
    }
