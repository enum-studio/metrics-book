"""Whether the parsed query lost a word of its SQL that may name a column.

Both readings of a query, sqlglot's lineage and `column_proof`, start from what
sqlglot's parser made of it. The parser takes `json['email']` for a type and a column
called current_date for the clock, and then no column is left for either to find.

So each word of the SQL has to be a name in the tree at the same place, be reserved, or
stand where the grammar lets no column stand. Any other word is lost. It is a list of
places, not of words: `day` is a unit after `interval 1` and a column elsewhere.
"""

import re
from dataclasses import dataclass

from sqlglot import exp
from sqlglot.dialects.dialect import Dialect
from sqlglot.tokenizer_core import Token, TokenType

from metrics_book.project.cloud_types import sql_rules

CORE = "duckdb"
# The words DuckDB never reads as a column when they stand alone and unquoted. Its
# own list has a few more, `map` and `struct` among them, that it does read as one.
CORE_RESERVED = frozenset(
    {"all", "analyse", "analyze", "and", "anti", "any", "array", "as", "asc"}
    | {"asof", "asymmetric", "at", "authorization", "binary", "both", "by", "case"}
    | {"cast", "check", "collate", "collation", "column", "concurrently"}
    | {"constraint", "create", "cross", "default", "deferrable", "desc", "describe"}
    | {"distinct", "do", "else", "end", "except", "false", "fetch", "for"}
    | {"foreign", "freeze", "from", "full", "glob", "group", "having", "ilike"}
    | {"in", "initially", "inner", "intersect", "into", "is", "isnull", "join"}
    | {"lambda", "lateral", "leading", "left", "like", "limit", "natural", "not"}
    | {"notnull", "null", "offset", "on", "only", "or", "order", "outer"}
    | {"overlaps", "pivot", "pivot_longer", "pivot_wider", "placing", "positional"}
    | {"primary", "qualify", "references", "returning", "right", "select", "semi"}
    | {"show", "similar", "some", "summarize", "symmetric", "table", "tablesample"}
    | {"then", "to", "trailing", "true", "union", "unique", "unpack", "unpivot"}
    | {"using", "variadic", "verbose", "when", "where", "window", "with"}
)
# Where `free_joins` holds, these can only go on after a value or a table.
_GO_ON = frozenset({"asc", "cross", "desc", "end", "except", "full", "inner", "join"})
_GO_ON |= {"left", "limit", "natural", "offset", "right"}
_JOINS = frozenset({"cross", "full", "inner", "left", "natural", "outer", "right"})
_WORD = re.compile(r"[^\W\d]\w*(\s+\w+)*")
_LETTER = re.compile(r"[^\W\d]")
_UNIT = re.compile(
    r"(nano|micro|milli)?seconds?|minutes?|hours?|days?|weeks?|months?|quarters?"
    r"|years?|decades?|century|centuries|millenni(um|a)|iso(week|year)|dayof(week|year)"
)
_CLOCK = frozenset(
    {"current_date", "current_time", "current_timestamp", "current_datetime"}
    | {"localtime", "localtimestamp"}
)
_CASTS = frozenset({"cast", "try_cast", "safe_cast"})
_FRAMES = frozenset({"rows", "range", "groups"})
_VALUES = frozenset(
    {TokenType.STRING, TokenType.RAW_STRING, TokenType.HEREDOC_STRING}
    | {TokenType.NATIONAL_STRING, TokenType.BYTE_STRING, TokenType.UNICODE_STRING}
    | {TokenType.HEX_STRING, TokenType.BIT_STRING}
)
# What reads a part of the value before it.
_GOES_IN = (TokenType.DOT, TokenType.L_BRACKET)
_ENDS = frozenset({TokenType.R_PAREN, TokenType.R_BRACKET, TokenType.NUMBER}) | _VALUES


@dataclass(frozen=True)
class Words:
    # The first word the tree lost, or a + it lost; empty when it has them all.
    lost: str
    # Each word that reads the clock, or a column of that name where there is one.
    clocks: frozenset[str]


def read_words(sql: str, parsed: exp.Expr, dialect: str) -> Words:
    """Compares `parsed` with the SQL it was parsed from."""
    words = _Words(sql, parsed, dialect)
    lost = words.lost()
    return Words(lost, frozenset(words.clocks))


class _Words:
    def __init__(self, sql: str, parsed: exp.Expr, dialect: str) -> None:
        engine = Dialect.get_or_raise(dialect)
        self.sql = sql
        self.core = dialect == CORE
        rules = sql_rules(dialect)
        self.bare_units = rules.bare_units
        self.free_joins = rules.free_joins
        self.clocks: set[str] = set()
        self.reserved = CORE_RESERVED if self.core else rules.reserved
        self.tokens: list[Token] = engine.tokenize(sql)
        # The names of the tree by where they start. One pair of backticks may hold
        # several parts of a name.
        self.named: dict[int, set[str]] = {}
        for node in parsed.find_all(exp.Identifier):
            if "start" in node.meta:
                self.named.setdefault(node.meta["start"], set()).add(node.name.lower())
        self.texts = [self._text(token) for token in self.tokens]

    def lost(self) -> str:
        # For each open bracket the word before it, and whether a cast's type began.
        open_: list[tuple[str, bool]] = []
        starts: list[int] = []
        # Where the bracket that ends at a place began.
        self.began: dict[int, int] = {}
        for i, token in enumerate(self.tokens):
            text = self.texts[i]
            if token.token_type == TokenType.L_PAREN:
                open_.append((self._word(i - 1), bool(open_) and open_[-1][1]))
                starts.append(i)
            elif token.token_type == TokenType.R_PAREN:
                if open_:
                    open_.pop()
                    self.began[i] = starts.pop()
            elif token.token_type == TokenType.PLUS:
                if self._begins_value(i):
                    return text
            elif token.token_type == TokenType.IDENTIFIER:
                if not self._in_tree(i):
                    return text
            elif token.token_type not in _VALUES and _LETTER.search(text):
                if token.token_type == TokenType.NUMBER:
                    continue
                within, typed = open_[-1] if open_ else ("", False)
                if not _WORD.fullmatch(text):
                    return text
                if text == "as" and within in _CASTS:
                    open_[-1] = (within, True)
                elif text == "format" and typed:
                    open_[-1] = (within, False)
                elif not (typed or self._in_tree(i) or self._no_column(i, within)):
                    return text
        return ""

    def _text(self, token: Token) -> str:
        if token.token_type == TokenType.IDENTIFIER:
            return token.text.lower()
        return self.sql[token.start : token.end + 1].lower()

    def _type(self, i: int) -> TokenType | None:
        return self.tokens[i].token_type if 0 <= i < len(self.tokens) else None

    def _word(self, i: int) -> str:
        """The unquoted word at `i`; empty when something else stands there."""
        if self._type(i) in (None, TokenType.IDENTIFIER, TokenType.NUMBER, *_VALUES):
            return ""
        return self.texts[i] if _WORD.fullmatch(self.texts[i]) else ""

    def _in_tree(self, i: int) -> bool:
        names = self.named.get(self.tokens[i].start, set())
        text = self.texts[i]
        return bool(names) and (text in names or names <= set(text.split(".")))

    def _is_value(self, i: int) -> bool:
        """Whether a value ends at `i`, so that no other one can begin after it."""
        return (
            self._type(i) in _ENDS
            or (0 <= i < len(self.tokens) and self._in_tree(i))
            or self._word(i) in ("end", "null", "true", "false")
        )

    def _begins_value(self, sign: int) -> bool:
        """Whether a sign stands before a value and not between two. The parser drops
        such a +, and DuckDB names `+id` otherwise than `id`."""
        if self._is_value(sign - 1):
            return False
        before = self._word(sign - 1)
        return not before or before in self.reserved

    def _no_column(self, i: int, within: str) -> bool:
        """Whether no column can stand at `i`, by what stands around it."""
        text, before, after = self.texts[i], self._word(i - 1), self._word(i + 1)
        if self._type(i + 1) == TokenType.L_PAREN:
            return True  # A call, or a keyword before brackets.
        if self._type(i - 1) == TokenType.DOT:
            return False  # After a dot even a reserved word is a name.
        if text in self.reserved or text.endswith(" by"):
            return True
        if self._type(i - 1) == TokenType.DCOLON or self._type(i + 1) in _VALUES:
            return True  # x::date, and date '2026-01-01'.
        if self._type(i + 1) in (TokenType.COLON_EQ, TokenType.FARROW):
            return True  # The name of a function's argument.
        if text in _CLOCK and self._type(i + 1) not in _GOES_IN:
            self.clocks.add(text)
            return True
        return (
            self._in_interval(i)
            or self._is_date_part(i, within)
            or self._in_frame(i, within)
            or self._after_value(i)
            or self._elsewhere(i, before, after)
            # * exclude id.
            or (
                text in ("exclude", "except", "replace", "rename")
                and self._type(i - 1) == TokenType.STAR
                and self._is_item(i - 1)
            )
        )

    def _elsewhere(self, i: int, before: str, after: str) -> bool:
        text = self.texts[i]
        if text == "name" and before == "by":
            return self._word(i - 2) in ("union", "all", "distinct")
        if text in ("without", "time", "zone"):
            # x at time zone 'utc', and x::timestamp with time zone.
            at = i - ("without", "time", "zone").index(text)
            phrase = [self._word(at), self._word(at + 1), self._word(at + 2)]
            return phrase[1:] == ["time", "zone"] and (
                phrase[0] == "at"
                or (
                    (phrase[0] in ("with", "without"))
                    and self._type(at - 2) == TokenType.DCOLON
                )
            )
        if not self.bare_units:
            return before == "with" and text in ("recursive", "ordinality")
        return (
            (before == "with" and text in ("offset", "recursive"))
            or (before == "having" and text in ("max", "min") and self._is_value(i + 1))
            # safe.timestamp(x)
            or (
                text == "safe"
                and self._type(i + 1) == TokenType.DOT
                and self._type(i + 3) == TokenType.L_PAREN
            )
        )

    def _is_item(self, star: int) -> bool:
        """Whether a * brings columns, and does not multiply."""
        if self._type(star - 1) in (TokenType.COMMA, TokenType.DOT, TokenType.L_PAREN):
            return True
        return self._word(star - 1) in ("select", "distinct", "all")

    def _in_interval(self, i: int) -> bool:
        """interval 1 day, interval t.x day and interval (x) day: both words."""
        if self.texts[i] == "interval":
            end = i + 1
            while self._type(end + 1) == TokenType.DOT:
                end += 2
            return self._is_value(end) and self._is_unit(end + 1)
        if not self._is_unit(i):
            return False
        if self.bare_units:
            # There interval is reserved, and takes any value: interval -x.n + 1 day.
            while i > 0:
                i -= 1
                if i in self.began:
                    i = self.began[i]
                elif self._word(i) == "interval":
                    return True
                elif self._type(i) in (TokenType.COMMA, TokenType.L_PAREN):
                    return False
            return False
        start = self.began.get(i - 1, i - 1)
        if start < i - 1 and self._word(start - 1) not in ("", "interval"):
            start -= 1  # A call's own name.
        while self._type(start - 1) == TokenType.DOT:
            start -= 2
        return self._word(start - 1) == "interval"

    def _is_unit(self, i: int) -> bool:
        return bool(_UNIT.fullmatch(self._word(i))) and not self._in_tree(i)

    def _is_date_part(self, i: int, within: str) -> bool:
        """extract(year from x), and with bare units date_trunc(x, month) and
        week(monday), where DuckDB would read a column."""
        if self._type(i - 1) == TokenType.L_PAREN:
            if within == "extract":
                return self._word(i + 1) == "from"
            return (
                self.bare_units and within == "week" and self.texts[i].endswith("day")
            )
        return (
            self.bare_units
            and bool(_UNIT.fullmatch(self.texts[i]))
            and within.startswith(("date", "time", "last_day"))
            and self._type(i - 1) == TokenType.COMMA
            and (
                self._type(i + 1) == TokenType.R_PAREN
                or (self._type(i + 1) == TokenType.COMMA and within.endswith("trunc"))
            )
        )

    def _in_frame(self, i: int, within: str) -> bool:
        """rows between unbounded preceding and current row."""
        if within not in ("over", "as"):
            return False
        text, before, after = self.texts[i], self._word(i - 1), self._word(i + 1)
        if text in _FRAMES:
            return after in ("between", "unbounded", "current") or (
                self._type(i + 1) == TokenType.NUMBER
            )
        return (
            (text == "between" and before in _FRAMES)
            or (
                (
                    (text == "unbounded" and after in ("preceding", "following"))
                    or (text == "current" and after == "row")
                )
                and not self._in_tree(i + 1)
            )
            or (text in ("preceding", "following") and before == "unbounded")
            or (text in ("preceding", "following") and self._is_value(i - 1))
            or (text in ("preceding", "following") and self._in_interval(i - 1))
            or (text == "row" and before == "current")
        )

    def _after_value(self, i: int) -> bool:
        """The words that go on after a value: x between, sum(x) over w."""
        text, before, after = self.texts[i], self._word(i - 1), self._word(i + 1)
        if text in ("first", "last"):
            return before == "nulls"
        if text == "nulls":
            return before in ("ignore", "respect") or (
                after in ("first", "last") and not self._in_tree(i + 1)
            )
        if text == "between" and before == "not":
            return self._is_value(i - 2)
        if self.free_joins and text in ("join", "outer") and before in _JOINS:
            return True
        if (
            self.free_joins
            and text in ("limit", "offset")
            and before in ("asc", "desc")
        ):
            return True
        if not self._is_value(i - 1):
            return False
        return (
            text in ("between", "over", "escape")
            or (text in ("ignore", "respect") and after == "nulls")
            or (text == "within" and after == "group")
            or (text == "offset" and self.bare_units)
            or (text in _GO_ON and self.free_joins)
        )
