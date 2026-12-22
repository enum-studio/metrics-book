"""Reads the structure of AML files: blocks, fields, labels, descriptions, tags.

A tokenizer and a parser for the part of AML the checks need; anything else in a
block is skipped by its brackets. A file with a form it cannot read raises
AmlReadError: a check that cannot read a file must fail, never skip it.
"""

import os
import re
from bisect import bisect_left
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from itertools import pairwise
from pathlib import Path
from typing import Literal, NamedTuple, NoReturn, get_args

from metrics_book.templates.generated import GENERATED

FieldKind = Literal["dimension", "measure", "metric"]
FIELD_KINDS: dict[str, FieldKind] = {kind: kind for kind in get_args(FieldKind)}
BRACKETS = {"{": "}", "[": "]", "(": ")"}
# The only escapes a string may hold. anfra reads any other `\X` its own way, and a
# reader that read it as X would call a tag restricted in anfra open (`\s`).
ESCAPES = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"', "$": "$"}
# A comment ends at each line end JavaScript knows. anfra may end it there or
# only at \n, so tokenize refuses one that another line end follows.
# Every character matches something, so an unclosed string or heredoc is a lone
# quote or @ and the parser refuses it at its line.
TOKEN = re.compile(
    r"""(?P<skip>\s+|//[^\n\r\u2028\u2029]*|/\*.*?\*/)
    |(?P<triple>'''(?:\\.|[^\\])*?''')
    |(?P<string>'(?:\\.|[^\\'])*'|"(?:\\.|[^\\"])*")
    |(?P<heredoc>@(?P<language>aql|sql|md)\b(?P<body>.*?);;)
    |(?P<tag>@tag\b)
    |(?P<word>[\w.]+)
    |(?P<punct>.)""",
    re.DOTALL | re.VERBOSE,
)


# The properties of a field that say nothing of what it reads, and those of a
# model over one table. With any other, or a block the parser skips (SKIPPED),
# a field without a `definition` may read something the parser did not see.
PLAIN_FIELD = frozenset(
    {"label", "type", "description", "hidden", "primary_key", "format"}
)
TABLE_MODEL = frozenset(
    {"type", "label", "description", "data_source_name", "table_name"}
)
SKIPPED = "{"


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
    # A dimension of a `type: 'table'` model that writes no `definition`, nor
    # anything this parser does not know; an empty one is None above, not bare.
    bare: bool = False
    # Whether the definition is written in @aql, where a bare word may name a
    # metric. In @sql, which is SQL on the model's table, it names a column.
    aql: bool = False
    # Whether a property was written twice or a block inside it skipped: which
    # of two reads anfra takes is unknown, so nothing is concluded from them.
    skipped: bool = False


# The type: values of a standalone Relationship block, and the `relationship` entry
# of AmlBlock.relationships each one reads as. many_to_many is no equality join.
RELATIONSHIP_TYPES = {
    "many_to_one": ">",
    "one_to_one": "-",
    "many_to_many": "many_to_many",
}
KeyPair = tuple[str, str, str, str]  # from model, from field, to model, to field


@dataclass(frozen=True)
class StandaloneRelationship:
    """A `Relationship <name> { ... }` block, which a dataset lists as
    `relationship(<name>, true)`."""

    name: str
    relation: str  # a value of RELATIONSHIP_TYPES
    key: KeyPair  # the `from` and `to` columns
    pairs: tuple[KeyPair, ...]  # one more per `on { from: to: }`
    match: str | None  # a many_to_many join's condition, as AQL
    path: Path
    line: int


@dataclass(frozen=True)
class JoinDetail:
    """What a dataset's entry of AmlBlock.relationships takes from its standalone
    Relationship block: the entries without one are plain a.x > b.y joins."""

    index: int  # the entry's position in AmlBlock.relationships
    name: str
    pairs: tuple[KeyPair, ...]
    match: str | None

    @property
    def equality(self) -> bool:
        """Whether the join is one column equal to one column, the only join the
        row rule plan checker accepts."""
        return not self.pairs and self.match is None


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
    join_details: tuple[JoinDetail, ...] = ()

    def equality_joins(
        self,
    ) -> tuple[tuple[str, str, str, str, bool, str, str], ...]:
        """The relationships that are one column equal to one column: not an
        interval or other many_to_many match, and not a composite key."""
        beyond = {d.index for d in self.join_details if not d.equality}
        return tuple(
            join
            for index, join in enumerate(self.relationships)
            if index not in beyond and join[6] in (">", "-")
        )


class AmlReadError(Exception):
    """What could not be read, as '<path>:<line>: <what>' ('<path>: <what>' for a
    folder)."""


class AmlFormUnsupportedError(AmlReadError):
    code = "aml_form_unsupported"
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


class AmlJoinUnreadError(AmlFormUnsupportedError):
    """A dataset's relationships entry the reader cannot read for certain. A join
    it skipped would leave the row guard and the catalog blind to it."""

    code = "aml_join_unread"
    rule = (
        "Each relationships entry must be relationship(<from> <operator> <to>, "
        "<active>) with an operator of >, -, <, =, ==, >=, <= or !=, or "
        "relationship(<Relationship name>, <active>), active and direction as "
        "anfra 0.24.0 takes them; the row guard and the catalog read no other form"
    )
    suggestion = (
        "Write relationship(a.x > b.y, true) for many-to-one, "
        "relationship(a.x - b.y, true) for one-to-one, or declare a Relationship "
        "block and write relationship(<name>, true)"
    )

    def __init__(self, path: Path, line: int, form: str) -> None:
        AmlReadError.__init__(
            self,
            f"{path}:{line}: {self.code}: relationships: {form}: {self.rule}; "
            f"{self.suggestion}",
        )
        self.path, self.line, self.field, self.form = path, line, "relationships", form


class Token(NamedTuple):
    kind: str  # word, string, heredoc, tag, eof, or the punctuation itself
    text: str  # a string's value, a heredoc's body, else the source text
    line: int
    offset: int
    language: str = ""  # a heredoc's: aql, sql or md


def read_blocks(
    path: Path, *, read_text: Callable[[Path], str] = Path.read_text
) -> tuple[AmlBlock, ...]:
    """One file's blocks as written, their `relationship(...)` entries left
    unresolved: what an edit to that one file needs."""
    parsed = Parser(path, tokenize(read_text(path), path)).read()
    return tuple(block for block, _ in parsed.blocks)


class Parsed(NamedTuple):
    """One file as read: its datasets and models with their `relationships:` still
    to resolve, and the Relationship blocks it declares."""

    blocks: list[tuple[AmlBlock, list[Token]]]
    relationships: dict[str, StandaloneRelationship]


def twice(
    second: StandaloneRelationship, first: StandaloneRelationship
) -> AmlReadError:
    return AmlReadError(
        f"{second.path}:{second.line}: relationship {second.name} is declared twice, "
        f"first at {first.path}:{first.line}"
    )


def resolve_files(files: Sequence[Parsed]) -> tuple[AmlBlock, ...]:
    """Every file's blocks, in order, each dataset's `relationship(...)` entries
    read against the Relationship blocks all the files declare. A name declared
    twice raises AmlReadError."""
    declared: dict[str, StandaloneRelationship] = {}
    for file in files:
        for name, relationship in file.relationships.items():
            if (first := declared.setdefault(name, relationship)) is not relationship:
                raise twice(relationship, first)
    return tuple(block for file in files for block in resolve(file, declared))


def resolve(
    parsed: Parsed, declared: dict[str, StandaloneRelationship]
) -> tuple[AmlBlock, ...]:
    """The file's blocks, each dataset's `relationship(...)` entries read against
    the Relationship blocks declared."""
    found = []
    for block, tokens in parsed.blocks:
        joins, details = relationships(tokens, block.path, declared)
        found.append(replace(block, relationships=joins, join_details=details))
    return tuple(found)


def refuse_folder(error: OSError) -> NoReturn:
    raise AmlReadError(f"{error.filename}: {error.strerror}") from error


def files_under(folder: Path, *, missing_ok: bool = False) -> list[Path]:
    """Every file under folder, sorted, skipping the folders
    metrics_book.templates.generated.GENERATED names (.claude and .agents among
    them: synced skills hold AML examples) and .anfra, anfra's own output.
    A folder it cannot list raises AmlReadError, and so does one that is not there
    unless missing_ok."""
    if missing_ok and not folder.is_dir():
        return []
    found: list[Path] = []
    if folder.is_symlink():
        raise AmlReadError(f"{folder}: replace the symlinked folder with a real folder")
    for directory, names, files in os.walk(folder, onerror=refuse_folder):
        names[:] = [name for name in names if name not in GENERATED | {".anfra"}]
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
    return resolve_files(
        [Parser(path, tokenize(read_text(path), path)).read() for path in paths]
    )


def tokenize(text: str, path: Path = Path("<text>")) -> list[Token]:
    newlines = [i for i, character in enumerate(text) if character == "\n"]
    tokens = []

    def line_of(offset: int) -> int:
        return bisect_left(newlines, offset) + 1

    for match in TOKEN.finditer(text):
        kind, value, language = str(match.lastgroup), match[0], ""
        if kind == "triple":
            kind, value = (
                "string",
                unescape(dedent(value[3:-3]), path, line_of(match.start())),
            )
        elif kind == "string":
            value = unescape(value[1:-1], path, line_of(match.start()))
        elif kind == "heredoc":
            value, language = match["body"].strip(), match["language"]
        elif kind == "punct":
            kind = value
        elif kind == "skip" and value.startswith("//"):
            after = text[match.end() : match.end() + 2]
            if after[:1] in ("\r", "\u2028", "\u2029") and after != "\r\n":
                raise AmlReadError(
                    f"{path}:{line_of(match.start())}: a // comment is followed by a "
                    "line end other than \\n or \\r\\n, and anfra may read the next "
                    "line as part of it; write a plain line end"
                )
        if match.lastgroup != "skip":
            tokens.append(
                Token(kind, value, line_of(match.start()), match.start(), language)
            )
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
                # Which of two anfra reads is unknown, so the block is not plain.
                if word.text in properties:
                    properties[SKIPPED] = []
                properties[word.text] = self.value()
            else:
                while self.peek().kind == "word":
                    self.next()
                self.balanced(self.expect("{"))
                properties[SKIPPED] = []

    def field(
        self, kind: FieldKind, owner: str, tags: list[str], first: Token
    ) -> AmlField:
        name = self.next().text
        self.expect("{")
        properties, nested, close = self.body(name)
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
            bare=kind == "dimension" and not nested and set(properties) <= PLAIN_FIELD,
            aql=any(
                token.language == "aql" for token in properties.get("definition", [])
            ),
            skipped=SKIPPED in properties,
        )

    def end(self, properties: dict[str, list[Token]], key: str) -> tuple[str, str]:
        """The model and field of `from: r(model.field)`."""
        value = properties[key]
        if (
            [token.kind for token in value] != ["word", "(", "word", ")"]
            or value[0].text != "r"
            or value[2].text.count(".") != 1
            or not all(value[2].text.split("."))
        ):
            raise self.fail(value[0], f"{key} must be r(model.field)")
        model, field = value[2].text.split(".")
        return model, field

    def pair(self, on: Token) -> KeyPair:
        self.expect("{")
        properties: dict[str, list[Token]] = {}
        while self.peek().kind != "}":
            name = self.expect("word")
            self.expect(":")
            if name.text not in ("from", "to") or name.text in properties:
                raise self.fail(
                    name, f"on takes one from and one to, found {name.text}"
                )
            properties[name.text] = self.value()
        self.expect("}")
        if set(properties) != {"from", "to"}:
            raise self.fail(on, "on needs from and to")
        return (*self.end(properties, "from"), *self.end(properties, "to"))

    def relationship(self, keyword: Token) -> StandaloneRelationship:
        """A `Relationship name { type from to match on }` block, its keyword taken."""
        name = self.expect("word").text
        self.expect("{")
        properties: dict[str, list[Token]] = {}
        pairs: list[KeyPair] = []
        while self.peek().kind != "}":
            word = self.expect("word")
            if word.text == "on" and self.peek().kind == "{":
                pairs.append(self.pair(word))
                continue
            self.expect(":")
            if word.text not in ("type", "from", "to", "match"):
                raise self.fail(word, f"unknown property {word.text} of a Relationship")
            if word.text in properties:
                raise self.fail(word, f"duplicate Relationship property {word.text}")
            properties[word.text] = self.value()
        close = self.expect("}")
        kind = self.scalar(properties, "type", "string")
        if kind is None:
            raise self.fail(close, f"relationship {name} needs a type")
        if kind not in RELATIONSHIP_TYPES:
            raise self.fail(
                properties["type"][0],
                "type must be one of " + ", ".join(RELATIONSHIP_TYPES),
            )
        if not {"from", "to"} <= set(properties):
            raise self.fail(close, f"relationship {name} needs from and to")
        match = self.scalar(properties, "match", "heredoc")
        if kind == "many_to_many" and match is None:
            raise self.fail(close, "many_to_many needs a match condition")
        if kind != "many_to_many" and "match" in properties:
            raise self.fail(properties["match"][0], "match belongs to many_to_many")
        if kind == "many_to_many" and pairs:
            raise self.fail(
                close, "on pairs belong to many_to_one and one_to_one joins"
            )
        return StandaloneRelationship(
            name=name,
            relation=RELATIONSHIP_TYPES[kind],
            key=(*self.end(properties, "from"), *self.end(properties, "to")),
            pairs=tuple(pairs),
            match=match,
            path=self.path,
            line=keyword.line,
        )

    def read(self) -> Parsed:
        found: list[tuple[AmlBlock, list[Token]]] = []
        declared: dict[str, StandaloneRelationship] = {}
        while self.peek().kind != "eof":
            first, tags, keyword = self.peek(), self.tags(), self.next()
            if keyword.kind == "word" and keyword.text == "Relationship":
                if tags:
                    raise self.fail(
                        first, "tags go before a model, dataset or field only"
                    )
                standalone = self.relationship(keyword)
                if (
                    earlier := declared.setdefault(standalone.name, standalone)
                ) is not (standalone):
                    raise twice(standalone, earlier)
                continue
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
            # A name in quotes or any other form could be a model anfra loads and
            # the row guard never sees, so a models list holds words and commas.
            for token in listed:
                if token.kind not in ("word", "[", "]", ","):
                    raise AmlFormUnsupportedError(
                        self.path, token.line, "models", token.text
                    )
            # A query model's fields read its query, whatever table it names too.
            plain = (
                keyword.text == "Model"
                and set(properties) <= TABLE_MODEL
                and [(token.kind, token.text) for token in properties.get("type", [])]
                == [("string", "table")]
            )
            block = AmlBlock(
                kind=kind,
                name=name,
                label=self.scalar(properties, "label", "string"),
                description=self.scalar(properties, "description", "string"),
                tags=tuple(tags),
                models=tuple(token.text for token in listed if token.kind == "word"),
                table_name=self.scalar(properties, "table_name", "string"),
                data_source_name=self.scalar(properties, "data_source_name", "string"),
                relationships=(),
                fields=tuple(replace(f, bare=f.bare and plain) for f in fields),
                path=self.path,
                start_line=first.line,
                end_line=close.line,
                closing_offset=close.offset,
                row_rules=tuple(row_rules),
            )
            found.append((block, properties.get("relationships", [])))
        return Parsed(found, declared)


# The operators of an inline relationship(a.x <operator> b.y, ...) that anfra 0.24.0
# accepts. It shows > as many_to_one and every other one as one_to_one; readers
# that model only > and - (equality_joins, the catalog) leave the rest out, and
# the row guard scopes them both ways.
JOIN_OPERATORS = (">", "-", "<", "=", "==", ">=", "<=", "!=")
JOIN_DIRECTIONS = ("one_way", "two_way")
JOIN_FIELD = re.compile(r"[A-Za-z_]\w*\.[A-Za-z_]\w*")
JoinArgument = list[Token]


def _entries(tokens: list[Token], path: Path) -> list[tuple[Token, list[Token]]]:
    """Each `relationship` keyword of a relationships list, with the tokens between
    its brackets. Anything but a list of such calls raises AmlJoinUnreadError."""
    if not tokens:
        return []
    if tokens[0].kind != "[" or tokens[-1].kind != "]":
        raise AmlJoinUnreadError(path, tokens[0].line, "a value that is not a list")
    entries = []
    position, end = 1, len(tokens) - 1
    while position < end:
        keyword = tokens[position]
        if keyword.kind != "word" or keyword.text != "relationship":
            raise AmlJoinUnreadError(path, keyword.line, keyword.text)
        if tokens[position + 1].kind != "(":
            raise AmlJoinUnreadError(path, keyword.line, "relationship")
        close = position + 2
        while close < end and tokens[close].kind not in BRACKETS.values():
            if tokens[close].kind in BRACKETS:
                raise AmlJoinUnreadError(
                    path, tokens[close].line, f"a bracket {tokens[close].kind} in it"
                )
            close += 1
        if tokens[close].kind != ")":
            raise AmlJoinUnreadError(path, keyword.line, "relationship(")
        entries.append((keyword, tokens[position + 2 : close]))
        position = close + 1
        if tokens[position].kind == ",":
            position += 1
        elif position < end:
            raise AmlJoinUnreadError(path, tokens[position].line, tokens[position].text)
    return entries


def _arguments(keyword: Token, inside: list[Token], path: Path) -> list[JoinArgument]:
    """The call's arguments split at its commas, one trailing comma allowed."""
    arguments: list[JoinArgument] = [[]]
    for token in inside:
        if token.kind == ",":
            arguments.append([])
        else:
            arguments[-1].append(token)
    if len(arguments) > 1 and not arguments[-1]:
        arguments.pop()
    if any(not argument for argument in arguments):
        raise AmlJoinUnreadError(path, keyword.line, "an empty argument")
    return arguments


def _field(pieces: list[Token], path: Path, line: int) -> tuple[str, str]:
    """model.field from the word tokens of one side. anfra reads `orders . country`
    and `orders. country` as orders.country; any other gap is refused."""
    for left, right in pairwise(pieces):
        if not (left.text.endswith(".") or right.text.startswith(".")):
            raise AmlJoinUnreadError(path, line, f"{left.text} {right.text}")
    text = "".join(piece.text for piece in pieces)
    if not JOIN_FIELD.fullmatch(text):
        raise AmlJoinUnreadError(path, line, text or "a missing field")
    model, field = text.split(".")
    return model, field


def _join(argument: JoinArgument, path: Path) -> tuple[str, str, str, str, str]:
    """from model, from field, to model, to field and operator of `a.x <op> b.y`."""
    line = argument[0].line
    words = [i for i, token in enumerate(argument) if token.kind == "word"]
    split = next((i for i, token in enumerate(argument) if token.kind != "word"), 0)
    rest = next(
        (i for i in range(split, len(argument)) if argument[i].kind == "word"),
        len(argument),
    )
    operator = argument[split:rest]
    if (
        not split
        or not operator
        or rest == len(argument)
        or any(i not in words for i in range(rest, len(argument)))
        # == is one token pair to the tokenizer; anfra refuses `= =`.
        or any(right.offset != left.offset + 1 for left, right in pairwise(operator))
    ):
        shown = " ".join(token.text for token in argument)
        raise AmlJoinUnreadError(path, line, shown)
    symbol = "".join(token.text for token in operator)
    if symbol not in JOIN_OPERATORS:
        raise AmlJoinUnreadError(path, line, f"the operator {symbol}")
    return (
        *_field(argument[:split], path, line),
        *_field(argument[rest:], path, line),
        symbol,
    )


def _options(
    keyword: Token, arguments: list[JoinArgument], path: Path
) -> tuple[bool, str]:
    """active and direction: positional first, then named, each at most once."""
    values: dict[str, Token] = {}
    positional = ["active", "direction"]
    named = False
    for argument in arguments:
        if (
            len(argument) == 3
            and argument[0].kind == "word"
            and argument[1].kind == ":"
        ):
            name, value = argument[0].text, argument[2]
            named = True
        elif len(argument) == 1 and not named and positional:
            name, value = positional[0], argument[0]
        else:
            shown = " ".join(token.text for token in argument)
            raise AmlJoinUnreadError(path, argument[0].line, shown)
        if name in positional:
            positional = positional[positional.index(name) + 1 :]
        if name in values or name not in ("active", "direction"):
            raise AmlJoinUnreadError(path, argument[0].line, f"the argument {name}")
        values[name] = value
    active, direction = values.get("active"), values.get("direction")
    if active is None or active.kind != "word" or active.text not in ("true", "false"):
        raise AmlJoinUnreadError(path, keyword.line, "active, true or false")
    if direction is not None and (
        direction.kind != "string" or direction.text not in JOIN_DIRECTIONS
    ):
        raise AmlJoinUnreadError(path, keyword.line, f"direction {direction.text}")
    return active.text == "true", direction.text if direction else "two_way"


def relationships(
    tokens: list[Token],
    path: Path,
    declared: dict[str, StandaloneRelationship] | None = None,
) -> tuple[
    tuple[tuple[str, str, str, str, bool, str, str], ...], tuple[JoinDetail, ...]
]:
    """The dataset joins the catalog needs, in AML declaration order, and what the
    ones named after a Relationship block take from it.

    Every entry is read or refused: a join the reader skipped would leave the row
    guard (row_permissions.py) and the catalog blind to it."""
    for token in tokens:
        if token.text == "RelationshipConfig":
            raise AmlFormUnsupportedError(path, token.line, "relationships", token.text)
    found: list[tuple[str, str, str, str, bool, str, str]] = []
    details: list[JoinDetail] = []
    for keyword, inside in _entries(tokens, path):
        first, *rest = _arguments(keyword, inside, path)
        active, direction = _options(keyword, rest, path)
        if len(first) == 1 and first[0].kind == "word" and "." not in first[0].text:
            standalone = (declared or {}).get(first[0].text)
            if standalone is None:
                raise AmlReadError(
                    f"{path}:{first[0].line}: relationship {first[0].text} has no "
                    f"Relationship block; declare Relationship {first[0].text} "
                    "{ ... } or write relationship(a.x > b.y, true)"
                )
            details.append(
                JoinDetail(
                    len(found), standalone.name, standalone.pairs, standalone.match
                )
            )
            found.append((*standalone.key, active, direction, standalone.relation))
            continue
        from_model, from_field, to_model, to_field, operator = _join(first, path)
        found.append(
            (from_model, from_field, to_model, to_field, active, direction, operator)
        )
    return tuple(found), tuple(details)
