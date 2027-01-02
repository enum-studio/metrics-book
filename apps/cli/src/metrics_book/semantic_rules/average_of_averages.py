"""Refuses an average or a sum of values that are quotients, averages or medians.

The average of several rates gives a small group the same weight as a large one,
and their sum is no rate at all. The right number divides the total of the top by
the total of the bottom, at the level it is read.

Each AQL definition of a metric, measure or dimension is read into a tree, and a
name in it is followed to what it names: another metric or measure, or the alias
of a `select`. What cannot be read says nothing.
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
AVERAGES = {"avg", "average", "avg_if", "average_if"}
AGGREGATES = AVERAGES | {"sum", "sum_if"}
NOT_ADDITIVE = {"ratio", "average", "median"}
# Each gives its first argument back, over other rows or in another rounding.
SAME_VALUE = {
    "abs",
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
    "where",
    "with_relationships",
}
# The units `interval(-1 year)` writes after its number.
DATE_PARTS = {"day", "week", "month", "quarter", "year", "hour", "minute", "second"}
# A piece of a date literal such as @2026-09-01 10:00.
DATE_TOKEN = re.compile(r"[\w.]+|[-:]")
# A rate that converts money from one currency to another, by its column or model.
EXCHANGE_RATE = re.compile(r"(exchange|fx|currency|conversion)_rates?\b|\bfx\b")
MAX_DEPTH = 20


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
        node = self.either()
        # A pipe gives everything before it to the function after it.
        while self.skip("|"):
            call = self.primary()
            if call.kind != "call":
                raise _UnreadError(call.value)
            node = Node("call", call.value, (("", node), *call.args))
        return node

    def either(self) -> Node:
        node = self.comparison()
        while word := self.skip("and", "or"):
            node = Node(word, args=(("", node), ("", self.comparison())))
        return node

    def comparison(self) -> Node:
        if self.skip("not"):
            return Node("not", args=(("", self.comparison()),))
        node = self.sum()
        words = ""
        while self.peek() in ("=", "<", ">", "!", "is", "in", "not", "like", "ilike"):
            words += self.take()
        if words:
            node = Node("compare", words, (("", node), ("", self.sum())))
        return node

    def sum(self) -> Node:
        node = self.product()
        while word := self.skip("+", "-"):
            node = Node(word, args=(("", node), ("", self.product())))
        return node

    def product(self) -> Node:
        node = self.primary()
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
            # A date literal: the numbers and their marks written against the @.
            end = self.tokens[self.position - 1].end()
            while DATE_TOKEN.fullmatch(self.peek()) and (
                self.tokens[self.position].start() == end
            ):
                end = self.tokens[self.position].end()
                self.position += 1
            return Node("text")
        if word[:1] in "'\"":
            return Node("text", word)
        if word[:1].isdigit():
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


def parse(definition: str) -> Node | None:
    """The tree of an AQL definition, or None for one this reader cannot read."""
    try:
        return _Reader(definition).read()
    except (_UnreadError, RecursionError):
        return None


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


def _constant(node: Node) -> bool:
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

    def find(self, name: str, reader: AmlField) -> AmlField | None:
        key = name if "." in name else f"{reader.model or reader.owner}.{name}"
        hits = self.named.get(key, [])
        # Two datasets may each declare a dimension of one name: take our own.
        own = [field for field in hits if field.owner == reader.owner]
        if found := own or hits:
            return found[0]
        return self.metrics.get(name)

    def quotient(
        self,
        node: Node,
        aliases: Aliases,
        reader: AmlField,
        seen: frozenset[AmlField],
    ) -> str | None:
        """What makes a value a ratio, an average or a median; None for any other."""

        def of(child: Node) -> str | None:
            return self.quotient(child, aliases, reader, seen)

        values = [arg for _, arg in node.args]
        if node.kind == "name":
            if node.value in aliases:
                named, before = aliases[node.value]
                return self.quotient(named, before, reader, seen)
            field = self.find(node.value, reader)
            if field is None or field in seen or len(seen) >= MAX_DEPTH:
                return None
            for tag in field.tags:
                key, _, value = tag.partition(":")
                if key == "rollup" and value in NOT_ADDITIVE:
                    return f"{field.kind} {field.name}, which is tagged {tag}"
            tree = parse(field.definition) if field.aql and field.definition else None
            if tree is None:
                return None
            why = self.quotient(tree, {}, field, seen | {field})
            return f"{field.kind} {field.name}, which is {why}" if why else None
        if node.kind == "/":
            top, bottom = values
            if _constant(bottom) or self._exchange_rate(bottom, reader):
                return of(top)
            return "a division"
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
        if node.value == "safe_divide" and len(values) > 1:
            top, bottom = values[:2]
            if _constant(bottom) or self._exchange_rate(bottom, reader):
                return of(top)
            return "a safe_divide"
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

    def _exchange_rate(self, node: Node, reader: AmlField) -> bool:
        """Whether a divisor is a currency's exchange rate, one row's conversion."""
        if node.kind != "name" or not EXCHANGE_RATE.search(node.value.lower()):
            return False
        field = self.find(node.value, reader)
        return field is None or field.kind == "dimension"

    def again(
        self,
        node: Node,
        aliases: Aliases,
        reader: AmlField,
    ) -> Iterator[tuple[str, str]]:
        """Each average or sum in a tree whose value is a quotient, with why."""
        inner = aliases
        for index, (_, arg) in enumerate(node.args):
            yield from self.again(arg, inner, reader)
            if node.kind == "call" and index == 0:
                inner = _aliases(arg, aliases)
        values = [arg for name, arg in node.args if not name]
        if node.kind == "call" and node.value in AGGREGATES and values:
            table = _aliases(values[0], aliases) if len(values) > 1 else aliases
            if why := self.quotient(values[-1], table, reader, frozenset({reader})):
                yield node.value, why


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
            tree = parse(field.definition)
            if tree is None:
                continue
            found = next(fields.again(tree, {}, field), None)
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
