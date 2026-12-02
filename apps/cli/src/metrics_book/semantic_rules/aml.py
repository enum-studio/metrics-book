"""Reads the structure of AML files: blocks, fields, labels, descriptions, tags.

A tokenizer and a parser for the part of AML the checks need; anything else in a
block is skipped by its brackets. A file with a form it cannot read raises
AmlReadError: a check that cannot read a file must fail, never skip it.
"""

import os
import re
from bisect import bisect_left
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, NamedTuple, NoReturn, get_args

from metrics_book.templates.generated import GENERATED

FieldKind = Literal["dimension", "measure", "metric"]
FIELD_KINDS: dict[str, FieldKind] = {kind: kind for kind in get_args(FieldKind)}
BRACKETS = {"{": "}", "[": "]", "(": ")"}
# The only escapes a string may hold. anfra reads any other `\X` its own way, and a
# reader that read it as X would call a tag restricted in anfra open (`\s`).
ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"', "$": "$"}
# Every character matches something, so an unclosed string or heredoc is a lone
# quote or @ and the parser refuses it at its line.
TOKEN = re.compile(
    r"""(?P<skip>\s+|//[^\n]*|/\*.*?\*/)
    |(?P<triple>'''(?:\\.|[^\\])*?''')
    |(?P<string>'(?:\\.|[^\\'])*'|"(?:\\.|[^\\"])*")
    |(?P<heredoc>@(?:aql|sql|md)\b(?P<body>.*?);;)
    |(?P<tag>@tag\b)
    |(?P<word>[\w.]+)
    |(?P<punct>.)""",
    re.DOTALL | re.VERBOSE,
)


@dataclass(frozen=True)
class AmlField:
    kind: FieldKind
    name: str
    owner: str  # the model or dataset it is declared in
    label: str | None
    type: str | None
    description: str | None  # as `anfra show` gives it
    hidden: bool
    primary_key: bool
    tags: tuple[str, ...]  # the @tag('...') values right before it, in order
    definition: str | None  # the text after @aql or @sql up to ;; , stripped
    format: str | None
    path: Path
    start_line: int  # 1-based: its first @tag line, or its keyword line
    end_line: int  # 1-based: its closing brace
    model: str | None = None  # a dimension declared by a dataset


@dataclass(frozen=True)
class AmlBlock:
    kind: Literal["model", "dataset"]
    name: str
    label: str | None
    description: str | None
    tags: tuple[str, ...]
    models: tuple[str, ...]  # a dataset's `models: [...]`; () for a model
    table_name: str | None
    data_source_name: str | None
    relationships: tuple[tuple[str, str, str, str, bool, str, str], ...]
    fields: tuple[AmlField, ...]
    path: Path
    start_line: int
    end_line: int
    closing_offset: int
    row_rules: tuple[tuple[str, str], ...] = ()


class AmlReadError(Exception):
    """What could not be read, as '<path>:<line>: <what>' ('<path>: <what>' for a
    folder)."""


class AmlFormUnsupportedError(AmlReadError):
    rule = (
        "The catalog reader sees only plain Model and Dataset blocks; other forms "
        "could serve a metric with no catalog entry and no rule applied"
    )
    suggestion = (
        "Write it as a plain Model or Dataset block with relationship(...) joins"
    )

    def __init__(self, path: Path, line: int, field: str, form: str) -> None:
        self.path, self.line, self.field, self.form = path, line, field, form
        super().__init__(f"{path}:{line}: {form}: {self.rule}; {self.suggestion}")


class Token(NamedTuple):
    kind: str  # word, string, heredoc, tag, eof, or the punctuation itself
    text: str  # a string's value, a heredoc's body, else the source text
    line: int
    offset: int


def read_aml(
    path: Path, *, read_text: Callable[[Path], str] = Path.read_text
) -> tuple[AmlBlock, ...]:
    return Parser(path, tokenize(read_text(path), path)).blocks()


def refuse_folder(error: OSError) -> NoReturn:
    raise AmlReadError(f"{error.filename}: {error.strerror}") from error


def files_under(folder: Path, *, missing_ok: bool = False) -> list[Path]:
    """Every file under folder, sorted, skipping the folders
    metrics_book.templates.generated.GENERATED names (.claude and .agents among
    them: synced skills hold AML examples). A folder it cannot list raises
    AmlReadError, and so does one that is not there unless missing_ok."""
    if missing_ok and not folder.is_dir():
        return []
    found: list[Path] = []
    if folder.is_symlink():
        raise AmlReadError(f"{folder}: replace the symlinked folder with a real folder")
    for directory, names, files in os.walk(folder, onerror=refuse_folder):
        names[:] = [name for name in names if name not in GENERATED]
        for name in names:
            if (path := Path(directory, name)).is_symlink():
                raise AmlReadError(
                    f"{path}: replace the symlinked folder with a real folder"
                )
        found += [Path(directory, name) for name in files]
    return sorted(found)


def read_repo(
    root: Path, *, read_text: Callable[[Path], str] = Path.read_text
) -> tuple[AmlBlock, ...]:
    """Every *.aml under root, in path order, from the
    folders files_under reads. A root or folder it cannot list raises AmlReadError."""
    paths = [path for path in files_under(root) if path.suffix == ".aml"]
    return tuple(
        block for path in paths for block in read_aml(path, read_text=read_text)
    )


def tokenize(text: str, path: Path = Path("<text>")) -> list[Token]:
    newlines = [i for i, character in enumerate(text) if character == "\n"]
    tokens = []

    def line_of(offset: int) -> int:
        return bisect_left(newlines, offset) + 1

    for match in TOKEN.finditer(text):
        kind, value = str(match.lastgroup), match[0]
        if kind == "triple":
            kind, value = (
                "string",
                unescape(dedent(value[3:-3]), path, line_of(match.start())),
            )
        elif kind == "string":
            value = unescape(value[1:-1], path, line_of(match.start()))
        elif kind == "heredoc":
            value = match["body"].strip()
        elif kind == "punct":
            kind = value
        if match.lastgroup != "skip":
            tokens.append(Token(kind, value, line_of(match.start()), match.start()))
    tokens.append(
        Token("eof", "end of file", tokens[-1].line if tokens else 1, len(text))
    )
    return tokens


def metric_references(text: str, metric_names: set[str]) -> set[str]:
    tokens = [token for token in TOKEN.finditer(text) if token.lastgroup != "skip"]
    return {
        token[0]
        for index, token in enumerate(tokens)
        if token.lastgroup == "word"
        and token[0] in metric_names
        and (index + 1 == len(tokens) or tokens[index + 1][0] not in (":", "("))
    }


def dedent(raw: str) -> str:
    """A '''-string as anfra shows it: the common indent of spaces taken off, trailing
    spaces kept, and the first and last line dropped if blank."""
    lines = raw.split("\n")
    indent = min(
        (len(line) - len(line.lstrip(" ")) for line in lines if line.strip()),
        default=0,
    )
    lines = [line[indent:] for line in lines]
    if lines and not lines[0].strip():
        del lines[0]
    if lines and not lines[-1].strip():
        del lines[-1]
    return "\n".join(lines)


def unescape(text: str, path: Path, line: int) -> str:
    """text with its escapes read. An escape ESCAPES lacks (\\s, \\x73, \\u{73}) raises
    AmlReadError: a check that reads a string differently from anfra must fail,
    never guess."""

    def read(escape: re.Match[str]) -> str:
        if escape[1] not in ESCAPES:
            raise AmlReadError(
                f"{path}:{line}: the escape {escape[0]} is not one of \\\\, \\', "
                '\\", \\$, \\n, \\t or \\r, and anfra may read it as another character'
            )
        return ESCAPES[escape[1]]

    return re.sub(r"\\(.)", read, text, flags=re.DOTALL)


class Parser:
    def __init__(self, path: Path, tokens: list[Token]) -> None:
        self.path, self.tokens, self.position = path, tokens, 0

    def fail(self, token: Token, what: str) -> AmlReadError:
        return AmlReadError(f"{self.path}:{token.line}: {what}")

    def peek(self) -> Token:
        return self.tokens[self.position]

    def next(self) -> Token:
        token = self.peek()
        self.position += token.kind != "eof"
        return token

    def expect(self, kind: str) -> Token:
        token = self.next()
        if token.kind != kind:
            raise self.fail(token, f"expected {kind}, found {token.text!r}")
        return token

    def balanced(self, opener: Token) -> list[Token]:
        """The opening bracket, already taken, and the tokens up to its closer."""
        taken, expected = [opener], [BRACKETS[opener.kind]]
        while expected:
            taken.append(self.next())
            if taken[-1].kind in BRACKETS:
                expected.append(BRACKETS[taken[-1].kind])
            elif (
                taken[-1].kind in BRACKETS.values() and taken[-1].kind != expected.pop()
            ):
                raise self.fail(taken[-1], f"unbalanced {taken[-1].kind}")
            elif taken[-1].kind == "eof":
                raise self.fail(opener, f"{opener.kind} is never closed")
        return taken

    def tags(self) -> list[str]:
        found = []
        while self.peek().kind == "tag":
            self.next()
            self.expect("(")
            found.append(self.expect("string").text)
            self.expect(")")
        return found

    def value(self) -> list[Token]:
        """One property value: a string, a heredoc, a word with its call, a bracket."""
        taken = [self.next()]
        if taken[0].kind in BRACKETS:
            return self.balanced(taken[0])
        if taken[0].kind not in ("word", "string", "heredoc"):
            raise self.fail(taken[0], f"expected a value, found {taken[0].text!r}")
        if taken[0].kind == "word" and self.peek().kind == "(":
            taken += self.balanced(self.next())
        return taken

    def scalar(
        self, properties: dict[str, list[Token]], key: str, kind: str
    ) -> str | None:
        """A property's text, which must be one token of kind; None if it has none."""
        value = properties.get(key)
        if value is None:
            return None
        if len(value) != 1 or value[0].kind != kind:
            raise self.fail(value[0], f"{key} must be a {kind}")
        return value[0].text or None

    def permission(self) -> tuple[str, str]:
        self.expect("word")
        self.expect("{")
        properties: dict[str, list[Token]] = {}
        while self.peek().kind != "}":
            name = self.expect("word")
            if name.text in properties:
                raise self.fail(name, "duplicate row permission property")
            self.expect(":")
            properties[name.text] = self.value()
        close = self.expect("}")
        field = properties.get("field", [])
        if (
            set(properties) != {"field", "value", "operator"}
            or [token.kind for token in field] != ["word", "(", "word", ")"]
            or field[0].text != "r"
            or not re.fullmatch(
                r"[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}", field[2].text
            )
            or self.scalar(properties, "operator", "string") != "matches_user_attribute"
        ):
            raise self.fail(
                close, "use a mapped model dimension and matches_user_attribute"
            )
        attribute = self.scalar(properties, "value", "string") or ""
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", attribute):
            raise self.fail(close, "row permission needs a named principal attribute")
        return field[2].text, attribute

    def body(
        self, owner: str, row_rules: list[tuple[str, str]] | None = None
    ) -> tuple[dict[str, list[Token]], list[AmlField], Token]:
        """The properties and fields of a block, up to its closing brace. Any other
        block inside it is skipped."""
        properties: dict[str, list[Token]] = {}
        fields: list[AmlField] = []
        while True:
            first, tags, word = self.peek(), self.tags(), self.next()
            if word.kind == "}" and not tags:
                return properties, fields, word
            if word.kind != "word":
                raise self.fail(
                    word, f"expected a property or a block, found {word.text!r}"
                )
            if (kind := FIELD_KINDS.get(word.text)) and self.peek().kind == "word":
                fields.append(self.field(kind, owner, tags, first))
            elif word.text == "permission":
                if row_rules is None or tags:
                    raise self.fail(word, "row permissions belong directly to datasets")
                row_rules.append(self.permission())
            elif tags:
                raise self.fail(first, "tags go before a model, dataset or field only")
            elif self.peek().kind == ":":
                self.next()
                properties[word.text] = self.value()
            else:
                while self.peek().kind == "word":
                    self.next()
                self.balanced(self.expect("{"))

    def field(
        self, kind: FieldKind, owner: str, tags: list[str], first: Token
    ) -> AmlField:
        name = self.next().text
        self.expect("{")
        properties, _, close = self.body(name)
        return AmlField(
            kind=kind,
            name=name,
            owner=owner,
            label=self.scalar(properties, "label", "string"),
            type=self.scalar(properties, "type", "string"),
            description=self.scalar(properties, "description", "string"),
            hidden=self.scalar(properties, "hidden", "word") == "true",
            primary_key=self.scalar(properties, "primary_key", "word") == "true",
            tags=tuple(tags),
            definition=self.scalar(properties, "definition", "heredoc"),
            format=self.scalar(properties, "format", "string"),
            path=self.path,
            start_line=first.line,
            end_line=close.line,
            model=self.scalar(properties, "model", "word"),
        )

    def blocks(self) -> tuple[AmlBlock, ...]:
        found = []
        while self.peek().kind != "eof":
            first, tags, keyword = self.peek(), self.tags(), self.next()
            if keyword.kind != "word" or keyword.text not in ("Model", "Dataset"):
                raise AmlFormUnsupportedError(
                    self.path, keyword.line, self.peek().text, keyword.text
                )
            name = self.expect("word").text
            if self.peek().kind == "=":
                raise AmlFormUnsupportedError(
                    self.path, keyword.line, name, f"{keyword.text} assignment"
                )
            self.expect("{")
            row_rules: list[tuple[str, str]] = []
            properties, fields, close = self.body(
                name, row_rules if keyword.text == "Dataset" else None
            )
            kind: Literal["model", "dataset"] = (
                "model" if keyword.text == "Model" else "dataset"
            )
            listed = properties.get("models", []) if kind == "dataset" else []
            found.append(
                AmlBlock(
                    kind=kind,
                    name=name,
                    label=self.scalar(properties, "label", "string"),
                    description=self.scalar(properties, "description", "string"),
                    tags=tuple(tags),
                    models=tuple(
                        token.text for token in listed if token.kind == "word"
                    ),
                    table_name=self.scalar(properties, "table_name", "string"),
                    data_source_name=self.scalar(
                        properties, "data_source_name", "string"
                    ),
                    relationships=relationships(
                        properties.get("relationships", []), self.path
                    ),
                    fields=tuple(fields),
                    path=self.path,
                    start_line=first.line,
                    end_line=close.line,
                    closing_offset=close.offset,
                    row_rules=tuple(row_rules),
                )
            )
        return tuple(found)


def relationships(
    tokens: list[Token],
    path: Path,
) -> tuple[tuple[str, str, str, str, bool, str, str], ...]:
    """The dataset joins the catalog needs, in AML declaration order."""
    found = []
    for index, token in enumerate(tokens):
        if token.text == "RelationshipConfig":
            raise AmlFormUnsupportedError(path, token.line, "relationships", token.text)
        if token.kind != "word" or token.text != "relationship":
            continue
        call = tokens[index + 1 :]
        if len(call) < 7 or call[0].kind != "(":
            continue
        source, operator, target = call[1], call[2], call[3]
        active = call[5]
        if (
            source.kind != "word"
            or operator.kind not in (">", "-")
            or target.kind != "word"
            or active.kind != "word"
            or "." not in source.text
            or "." not in target.text
        ):
            continue
        direction = "two_way"
        if len(call) > 7 and call[6].kind == "," and call[7].kind == "string":
            direction = call[7].text
        elif len(call) > 9 and [t.text for t in call[7:9]] == ["direction", ":"]:
            direction = call[9].text
        from_model, from_field = source.text.rsplit(".", 1)
        to_model, to_field = target.text.rsplit(".", 1)
        found.append(
            (
                from_model,
                from_field,
                to_model,
                to_field,
                active.text == "true",
                direction,
                operator.kind,
            )
        )
    return tuple(found)
