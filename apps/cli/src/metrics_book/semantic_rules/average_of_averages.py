"""Refuses an average or a sum of values that are quotients, averages or medians.

The average of several rates gives a small group the same weight as a large one,
and their sum is no rate at all. The right number divides the total of the top by
the total of the bottom, at the level it is read.

Each AQL definition of a metric, measure or dimension is read into a tree, and a
name in it is followed to what it names: another field, or the alias of a
`select`. Of a dimension in SQL one form is read: a division of two columns.
What cannot be read says nothing, so a rate that a model or any other SQL has
worked out goes unseen.
"""

import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField
from metrics_book.semantic_rules.rules import Problem

RULE_ID = "semantic.average_of_averages"
RULE = (
    "An average, a median or a ratio is never averaged or summed again: a small "
    "group would weigh as much as a large one"
)
FIX = (
    "Divide the total of the top by the total of the bottom, "
    "safe_divide(sum(<top>), sum(<bottom>)), at the level the number is read"
)
SUMS = {"sum", "window_sum"}
# Over the rows of a window the value comes first, and the rest says which rows.
WINDOWS = {"window_avg", "window_sum"}
AVERAGES = {"avg", "average", "window_avg"}
DIVISIONS = {"div", "safe_divide"}
NOT_ADDITIVE = {"ratio", "average", "median"}
# Each gives its first argument back, over other rows or in another rounding.
SAME_VALUE = {
    "abs",
    "cast",
    "ceil",
    "dimensionalize",
    "exact_grains",
    "exact_period",
    "floor",
    "keep_grains",
    "nullif",
    "of_all",
    "period_to_date",
    "relative_period",
    "round",
    "trailing_period",
    "trunc",
    "where",
    "with_relationships",
}
# What may stand around one row's number without making it another number.
WRAPPERS = {"cast", "coalesce", "nullif", "round", "trunc"}
COMPARISONS = ("=", "<", ">", "!", "is", "in", "not", "like", "ilike")
# The units `interval(-1 year)` writes after its number.
DATE_PARTS = {"day", "week", "month", "quarter", "year", "hour", "minute", "second"}
# A piece of a date literal such as @2026-09-01 10:00.
DATE_TOKEN = re.compile(r"[\w.]+|[-:]")
# A rate one row is valued at, by its column or model: what converts money from one
# currency to another, and a VAT or tax rate. A bare conversion rate is the share
# of visitors who buy.
EXCHANGE_RATE = re.compile(
    r"(exchange|fx|currency)_rates?(?![a-z])|\bfx\b|currenc.*conversion_rate"
)
TAX_RATE = re.compile(r"(?<![a-z])(vat|tax)_(rate|percent|pct)")


@dataclass(frozen=True)
class Node:
    kind: str  # number, text, name, call, list or an operator
    value: str = ""
    # Each argument with the name it is given, "" for one by position.
    args: tuple[tuple[str, "Node"], ...] = ()


class _UnreadError(Exception):
    """AQL in a form this reader does not know."""


class _Reader:
    def __init__(self, definition: str) -> None:
        self.tokens = [
            match for match in TOKEN.finditer(definition) if match.lastgroup != "skip"
        ]
        self.position = 0

    def peek(self, ahead: int = 0) -> str:
        index = self.position + ahead
        return self.tokens[index][0] if index < len(self.tokens) else ""

    def take(self, expected: str = "") -> str:
        word = self.peek()
        if not word or (expected and word != expected):
            raise _UnreadError(word)
        self.position += 1
        return word

    def skip(self, *words: str) -> str:
        """The next word, taken, if it is one of these; else ""."""
        return self.take() if self.peek() in words else ""

    def read(self) -> Node:
        node = self.expression()
        if self.peek():
            raise _UnreadError(self.peek())
        return node

    def expression(self) -> Node:
        node = self.comparison()
        while word := self.skip("and", "or"):
            node = Node(word, args=(("", node), ("", self.comparison())))
        return node

    def comparison(self) -> Node:
        if self.skip("not"):
            return Node("not", args=(("", self.comparison()),))
        node = self.piped()
        words = ""
        while self.peek() in (*COMPARISONS, "match", "matches"):
            words += self.take()
        if words:
            node = Node("compare", words, (("", node), ("", self.piped())))
        return node

    def piped(self) -> Node:
        """A pipe gives the sum before it to the function after it. Arithmetic after
        that function is read as `(a | f(x)) - b`."""
        node = self.sum(self.product(self.primary()))
        while self.skip("|"):
            call = self.primary()
            if call.kind != "call":
                raise _UnreadError(call.value)
            call = Node("call", call.value, (("", node), *call.args))
            node = self.sum(self.product(call))
        return node

    def sum(self, node: Node) -> Node:
        while word := self.skip("+", "-"):
            right = self.product(self.primary())
            node = Node(word, args=(("", node), ("", right)))
        return node

    def product(self, node: Node) -> Node:
        while word := self.skip("*", "/", "%"):
            node = Node(word, args=(("", node), ("", self.primary())))
        return node

    def primary(self) -> Node:
        word = self.take()
        if word == "-":
            return Node("negate", args=(("", self.primary()),))
        if word == "(":
            node = self.expression()
            self.take(")")
            return node
        if word == "[":
            return Node("list", args=self.arguments("]"))
        if word == "@":
            # A date literal: words in brackets, or the numbers and their marks
            # written against the @, with a time after them.
            if self.skip("("):
                while self.take() != ")":
                    pass
                return Node("text")
            end = self.tokens[self.position - 1].end()
            while DATE_TOKEN.fullmatch(self.peek()) and (
                self.tokens[self.position].start() == end
            ):
                end = self.tokens[self.position].end()
                self.position += 1
            if self.peek(1) == ":" and self.peek()[:1].isdigit():
                self.take()
                while self.skip(":"):
                    self.take()
            return Node("text")
        if word[:1] in "'\"":
            return Node("text", word)
        # A window's rows, such as ..0, start with a dot.
        if word[:1].isdigit() or word[:2] == "..":
            self.skip(*DATE_PARTS, *(f"{part}s" for part in DATE_PARTS))
            return Node("number", word)
        if not (word[:1].isalpha() or word[:1] == "_"):
            raise _UnreadError(word)
        if self.skip("("):
            return Node("call", word.lower(), self.arguments(")"))
        return Node("name", word)

    def arguments(self, closer: str) -> tuple[tuple[str, Node], ...]:
        found: list[tuple[str, Node]] = []
        while not self.skip(closer):
            name = ""
            if self.peek(1) == ":":
                name = self.take()
                self.take()
            found.append((name, self.expression()))
            self.skip("asc", "desc")
            if not self.skip(","):
                self.take(closer)
                break
        return tuple(found)


class _SqlReader(_Reader):
    """The little SQL a division of two columns is written in."""

    def expression(self) -> Node:
        node = super().expression()
        if self.skip("as", "AS"):
            self.type_name()
        return node

    def primary(self) -> Node:
        if self.skip("{"):
            for mark in ("{", "#"):
                self.take(mark)
            node = Node("name", self.take())
            for mark in ("}", "}"):
                self.take(mark)
        else:
            node = super().primary()
        while self.peek() == ":":
            self.take()
            self.take(":")
            self.type_name()
        return node

    def type_name(self) -> None:
        self.take()
        if self.skip("("):
            self.arguments(")")


def parse(definition: str) -> Node | None:
    """The tree of an AQL definition, or None for one this reader cannot read."""
    try:
        return _Reader(definition).read()
    except (_UnreadError, RecursionError):
        return None


def parse_sql(definition: str) -> Node | None:
    """The tree of a definition in SQL that is one division of two columns."""
    try:
        node = _bare(_SqlReader(definition).read())
    except (_UnreadError, RecursionError):
        return None
    columns = node.kind == "/" and all(
        _bare(arg).kind == "name" for _, arg in node.args
    )
    return node if columns else None


# What a `select` before this point named, each with what was named before it.
Aliases = Mapping[str, tuple[Node, "Aliases"]]


def _aliases(node: Node, outer: Aliases) -> Aliases:
    """The names the selects of a table give, over the names already given."""
    if node.kind != "call" or not node.args:
        return outer
    before = _aliases(node.args[0][1], outer)
    if node.value != "select":
        return before
    return {**before, **{name: (arg, before) for name, arg in node.args if name}}


def _value(node: Node, aliases: Aliases) -> tuple[Node, Aliases] | None:
    """What an aggregate is taken over, with the names it may use."""
    values = [arg for name, arg in node.args if not name]
    if not values:
        return None
    if node.value in WINDOWS:
        return values[0], aliases
    if len(values) > 1:
        return values[-1], _aliases(values[0], aliases)
    # Of a table alone it takes the last column of its select.
    table = values[0]
    while table.kind == "call" and table.value in ("filter", "where") and table.args:
        table = table.args[0][1]
    if table.kind == "call" and table.value == "select" and len(table.args) > 1:
        return table.args[-1][1], _aliases(table.args[0][1], aliases)
    return values[0], aliases


def _bare(node: Node) -> Node:
    while node.kind == "call" and node.value in WRAPPERS and node.args:
        node = node.args[0][1]
    return node


def _constant(node: Node) -> bool:
    node = _bare(node)
    if node.kind == "number":
        return True
    if node.kind in ("+", "-", "*", "/", "negate"):
        return all(_constant(arg) for _, arg in node.args)
    return False


class _Fields:
    def __init__(self, blocks: Sequence[AmlBlock]) -> None:
        self.named: dict[str, list[AmlField]] = {}
        self.metrics: dict[str, AmlField] = {}
        for block in blocks:
            for field in block.fields:
                key = f"{field.model or block.name}.{field.name}"
                self.named.setdefault(key, []).append(field)
                if field.kind == "metric":
                    self.metrics.setdefault(field.name, field)
        self.trees: dict[AmlField, Node | None] = {}
        # What makes a field a quotient, under a sum and under an average.
        self.verdicts: dict[tuple[AmlField, bool], str | None] = {}
        # The fields being followed now: one that reads itself says nothing.
        self.reading: set[AmlField] = set()

    def tree(self, field: AmlField) -> Node | None:
        if field not in self.trees:
            read = parse if field.aql else parse_sql
            known = field.definition and (field.aql or field.kind == "dimension")
            self.trees[field] = read(field.definition or "") if known else None
        return self.trees[field]

    def find(self, name: str, reader: AmlField) -> AmlField | None:
        key = name if "." in name else f"{reader.model or reader.owner}.{name}"
        hits = self.named.get(key, [])
        # Two datasets may each declare a dimension of one name: take our own.
        own = [field for field in hits if field.owner == reader.owner]
        if found := own or hits:
            return found[0]
        return self.metrics.get(name)

    def field_quotient(self, field: AmlField, summed: bool) -> str | None:
        """`quotient` of a field, worked out once."""
        for tag in field.tags:
            key, _, value = tag.partition(":")
            if key == "rollup" and value in NOT_ADDITIVE:
                return f"{field.kind} {field.name}, which is tagged {tag}"
        if field in self.reading:
            return None
        if (field, summed) not in self.verdicts:
            self.reading.add(field)
            try:
                tree = self.tree(field)
                why = self.quotient(tree, {}, field, summed) if tree else None
            finally:
                self.reading.discard(field)
            self.verdicts[field, summed] = (
                f"{field.kind} {field.name}, which is {why}" if why else None
            )
        return self.verdicts[field, summed]

    def quotient(
        self, node: Node, aliases: Aliases, reader: AmlField, summed: bool
    ) -> str | None:
        """What makes a value a ratio, an average or a median; None for any other.

        Under a sum, money shared out per row is no ratio: a product of two values
        over a third, such as an order's discount times a line's part of it. Under an
        average the order of writing decides: `a * b / c` may be a ratio of each row,
        so it is one, and `a / c * b` is an amount."""

        def of(child: Node) -> str | None:
            return self.quotient(child, aliases, reader, summed)

        values = [arg for _, arg in node.args]
        if node.kind == "name":
            if node.value in aliases:
                named, before = aliases[node.value]
                return self.quotient(named, before, reader, summed)
            field = self.find(node.value, reader)
            return self.field_quotient(field, summed) if field else None
        if node.kind == "/" or (node.value in DIVISIONS and len(values) > 1):
            top, bottom = values[:2]
            if self._one_row_rate(bottom, reader):
                return of(top)
            if summed and self._factors(top, reader) > 1:
                return None
            return "a division" if node.kind == "/" else f"a {node.value}"
        if node.kind == "*":
            left, right = values
            if _constant(left):
                return of(right)
            return of(left) if _constant(right) else None
        if node.kind in ("+", "-"):
            left, right = values
            if _constant(left):
                return of(right)
            if _constant(right):
                return of(left)
            first = of(left)
            return first if first and of(right) else None
        if node.kind == "negate":
            return of(values[0])
        if node.kind != "call" or not values:
            return None
        if node.value in AVERAGES:
            return "an average"
        if node.value == "median":
            return "a median"
        if node.value == "percent_of_total":
            return "a share of a total"
        if node.value == "case":
            given = [arg for name, arg in node.args if name in ("then", "else")]
        elif node.value == "coalesce":
            given = values
        elif node.value in SAME_VALUE:
            given = values[:1]
        else:
            return None
        return next((why for arg in given if (why := of(arg))), None)

    def _factors(self, node: Node, reader: AmlField) -> int:
        """How many values a product multiplies, a constant or a rate not counted."""
        node = _bare(node)
        if self._one_row_rate(node, reader):
            return 0
        if node.kind == "*":
            return sum(self._factors(arg, reader) for _, arg in node.args)
        if node.kind in ("/", "negate"):
            return self._factors(node.args[0][1], reader)
        return 1

    def _one_row_rate(self, node: Node, reader: AmlField) -> bool:
        """Whether a divisor only values one row: a constant, a currency's exchange
        rate, one plus or minus a VAT or tax rate, or a product of these."""
        node = _bare(node)
        if _constant(node):
            return True
        values = [arg for _, arg in node.args]
        if node.kind in ("*", "/"):
            return all(self._one_row_rate(value, reader) for value in values)
        if node.kind in ("+", "-"):
            left, right = values
            rate = right if _constant(left) else left
            other = left if rate is right else right
            return _constant(other) and self._rate(rate, TAX_RATE, reader)
        return self._rate(node, EXCHANGE_RATE, reader)

    def _rate(self, node: Node, named: re.Pattern[str], reader: AmlField) -> bool:
        node = _bare(node)
        # A rate kept as a percentage, 25 for 25%, is divided by 100 first.
        if node.kind in ("*", "/") and _constant(node.args[1][1]):
            node = _bare(node.args[0][1])
        elif node.kind == "*" and _constant(node.args[0][1]):
            node = _bare(node.args[1][1])
        if node.kind != "name" or not named.search(node.value.lower()):
            return False
        field = self.find(node.value, reader)
        return field is None or field.kind == "dimension"

    def again(
        self, node: Node, aliases: Aliases, reader: AmlField
    ) -> Iterator[tuple[str, str]]:
        """Each average or sum in a tree whose value is a quotient, with why."""
        inner = aliases
        for index, (_, arg) in enumerate(node.args):
            yield from self.again(arg, inner, reader)
            if node.kind == "call" and index == 0:
                inner = _aliases(arg, aliases)
        if node.kind != "call" or node.value not in AVERAGES | SUMS:
            return
        if (over := _value(node, aliases)) and (
            why := self.quotient(*over, reader, node.value in SUMS)
        ):
            yield node.value, why

    def found(self, field: AmlField) -> tuple[str, str] | None:
        """The first average or sum of a quotient in a field's own definition."""
        tree = self.tree(field)
        if tree is None:
            return None
        self.reading.add(field)
        try:
            return next(self.again(tree, {}, field), None)
        except RecursionError:
            return None
        finally:
            self.reading.discard(field)


def check_average_of_averages(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """One finding for each definition that averages or sums a quotient."""
    fields = _Fields(blocks)
    project = root.parent.absolute()
    default_paths = {project / path for path in default_style}
    for block in blocks:
        for field in block.fields:
            if not (field.aql and field.definition):
                continue
            found = fields.found(field)
            if found is None:
                continue
            name = f"{field.owner}.{field.name}"
            if (
                exceptions is not None
                and field.path.absolute() not in default_paths
                and exceptions.waives(RULE_ID, name)
            ):
                continue
            function, why = found
            yield Problem(
                field.path,
                field.start_line,
                f"{field.kind} {field.name}: {function}() over {why}",
                codes.SEMANTIC_AVERAGE_OF_AVERAGES,
                "definition",
                field.definition,
                RULE,
                f"{FIX}. The total of <bottom> is what gives each group its weight",
                rule_id=RULE_ID,
                name=name,
            )
