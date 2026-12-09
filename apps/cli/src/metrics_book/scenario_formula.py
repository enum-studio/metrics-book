"""A scenario block's formulas and names, as `mb check` refuses them.

The twin of `packages/charts/src/scenario.ts`, which parses and works the
formulas out in the browser and the api (docs/specs/2026-12-09-scenario-block.md,
D2 and D7). This side only parses and checks names; it never evaluates.
`packages/charts/src/scenario-cases.json` holds the cases both parsers agree on.
"""

import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from difflib import get_close_matches
from typing import Any, Literal

from metrics_book.output import codes

MAX_FORMULA_LENGTH = 500
MAX_FORMULA_DEPTH = 32
SCENARIO_ROWS_DEFAULT = 5_000

# Each function with the fewest and most arguments it takes.
FUNCTIONS: dict[str, tuple[int, float]] = {
    "min": (1, float("inf")),
    "max": (1, float("inf")),
    "abs": (1, 1),
    "round": (2, 2),
    "if": (3, 3),
    "sum": (1, 1),
    "avg": (1, 1),
    "count": (0, 0),
}
COMPARISONS = ("<", "<=", ">", ">=", "==", "!=")
OPERATORS = ("<=", ">=", "==", "!=", "<", ">", "+", "-", "*", "/")
NUMBER = re.compile(r"[0-9]+(?:\.[0-9]+)?")
NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
SPACE = re.compile(r"[ \t\r\n]+")

Node = dict[str, Any]
Place = Literal["row", "output"]


class FormulaError(Exception):
    """Why a formula cannot work: a stable kind, the message and where."""

    def __init__(
        self, kind: str, message: str, at: int, subject: str | None = None
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.at = at
        self.subject = subject


@dataclass(frozen=True)
class _Token:
    kind: str
    text: str
    at: int


def _tokens(text: str) -> list[_Token]:
    found: list[_Token] = []
    at = 0
    while at < len(text):
        if space := SPACE.match(text, at):
            at = space.end()
            continue
        token: _Token | None = None
        if number := NUMBER.match(text, at):
            token = _Token("number", number.group(), at)
        elif name := NAME.match(text, at):
            token = _Token("name", name.group(), at)
        elif op := next((o for o in OPERATORS if text.startswith(o, at)), None):
            token = _Token("op", op, at)
        elif text[at] in "(),":
            token = _Token(text[at], text[at], at)
        if token is None:
            raise FormulaError(
                "syntax",
                f"Unexpected character {_quote(text[at])} at position {at + 1}.",
                at,
            )
        found.append(token)
        at += len(token.text)
    found.append(_Token("end", "", at))
    return found


def _quote(text: str) -> str:
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"') + '"'


def is_aggregate(node: Node) -> bool:
    """`sum`, `avg` and `count`, and `min` or `max` with one argument."""
    call = node.get("call")
    return call in ("sum", "avg", "count") or (
        call in ("min", "max") and len(node["arguments"]) == 1
    )


def parse(text: str) -> Node:
    """A formula's tree, as the TypeScript parser builds it, or a FormulaError."""
    if len(text) > MAX_FORMULA_LENGTH:
        raise FormulaError(
            "too_long",
            f"A formula is at most {MAX_FORMULA_LENGTH} characters; "
            f"this one has {len(text)}.",
            MAX_FORMULA_LENGTH,
        )
    tokens = _tokens(text)
    index = 0

    def peek() -> _Token:
        return tokens[index]

    def advance() -> _Token:
        nonlocal index
        token = tokens[index]
        index += 1
        return token

    def unexpected(token: _Token, wanted: str) -> FormulaError:
        found = "the end" if token.kind == "end" else _quote(token.text)
        return FormulaError(
            "syntax",
            f"Expected {wanted} at position {token.at + 1}, found {found}.",
            token.at,
        )

    def deeper(depth: int, at: int) -> int:
        if depth > MAX_FORMULA_DEPTH:
            raise FormulaError(
                "too_deep",
                f"A formula nests at most {MAX_FORMULA_DEPTH} levels of "
                "parentheses, calls and minus signs.",
                at,
            )
        return depth

    def comparison(depth: int) -> Node:
        left = additive(depth)
        token = peek()
        if token.kind != "op" or token.text not in COMPARISONS:
            return left
        advance()
        right = additive(depth)
        after = peek()
        if after.kind == "op" and after.text in COMPARISONS:
            raise FormulaError(
                "syntax",
                f"Comparisons do not chain, at position {after.at + 1}: "
                "compare two values, or combine with if().",
                after.at,
            )
        return {"op": token.text, "left": left, "right": right}

    def additive(depth: int) -> Node:
        left = term(depth)
        while peek().kind == "op" and peek().text in ("+", "-"):
            op = advance().text
            left = {"op": op, "left": left, "right": term(depth)}
        return left

    def term(depth: int) -> Node:
        left = unary(depth)
        while peek().kind == "op" and peek().text in ("*", "/"):
            op = advance().text
            left = {"op": op, "left": left, "right": unary(depth)}
        return left

    def unary(depth: int) -> Node:
        token = peek()
        if token.kind == "op" and token.text == "-":
            advance()
            return {"neg": unary(deeper(depth + 1, token.at))}
        return primary(depth)

    def primary(depth: int) -> Node:
        token = advance()
        if token.kind == "number":
            return {"number": float(token.text)}
        if token.kind == "(":
            inner = comparison(deeper(depth + 1, token.at))
            close = advance()
            if close.kind != ")":
                raise unexpected(close, '")"')
            return inner
        if token.kind != "name":
            raise unexpected(token, "a number, name or (")
        if peek().kind != "(":
            return {"name": token.text}
        advance()
        arity = FUNCTIONS.get(token.text)
        if arity is None:
            raise FormulaError(
                "unknown_function",
                f"{token.text}() is not a formula function; use one of "
                + ", ".join(FUNCTIONS)
                + ".",
                token.at,
                token.text,
            )
        inside = deeper(depth + 1, token.at)
        passed: list[Node] = []
        if peek().kind != ")":
            while True:
                passed.append(comparison(inside))
                separator = advance()
                if separator.kind == ")":
                    break
                if separator.kind != ",":
                    raise unexpected(separator, '"," or ")"')
        else:
            advance()
        least, most = arity
        if not least <= len(passed) <= most:
            count = str(least) if least == most else f"{least} or more"
            plural = "" if most == 1 else "s"
            raise FormulaError(
                "arity",
                f"{token.text}() takes {count} argument{plural}; "
                f"this call has {len(passed)}.",
                token.at,
                token.text,
            )
        return {"call": token.text, "arguments": passed}

    tree = comparison(0)
    end = peek()
    if end.kind != "end":
        raise unexpected(end, "an operator or the end")
    return tree


@dataclass(frozen=True)
class Scope:
    """The names a formula may read, as the block declares them above it."""

    series: frozenset[str]
    inputs: frozenset[str]
    rows: frozenset[str]
    outputs: frozenset[str]


def formula_problem(node: Node, place: Place, scope: Scope) -> FormulaError | None:
    """The first name problem, left to right, as the TypeScript twin finds it."""

    def declared(name: str) -> bool:
        return any(
            name in names
            for names in (scope.series, scope.inputs, scope.rows, scope.outputs)
        )

    def unknown(name: str) -> FormulaError:
        return FormulaError(
            "unknown_name", f"{name} is not declared above this formula.", 0, name
        )

    def walk(each: Node) -> FormulaError | None:
        if "number" in each:
            return None
        if "neg" in each:
            return walk(each["neg"])
        if "op" in each:
            return walk(each["left"]) or walk(each["right"])
        if "name" in each:
            name = each["name"]
            if place == "row":
                if name in scope.series or name in scope.inputs or name in scope.rows:
                    return None
            else:
                if name in scope.inputs or name in scope.outputs:
                    return None
                if name in scope.series or name in scope.rows:
                    return FormulaError(
                        "row_in_output",
                        f"{name} has one value per row; an output reads it "
                        f"through sum({name}), avg({name}), min({name}) or "
                        f"max({name}).",
                        0,
                        name,
                    )
            return unknown(name)
        if is_aggregate(each):
            call = each["call"]
            if place == "row":
                return FormulaError(
                    "aggregate_in_row",
                    f"{call}() works over every row, so it belongs in an "
                    "output, not a row.",
                    0,
                    call,
                )
            if not each["arguments"]:
                return None
            argument = each["arguments"][0]
            name = argument.get("name")
            if name is not None and (name in scope.series or name in scope.rows):
                return None
            if name is not None and not declared(name):
                return unknown(name)
            return FormulaError(
                "aggregate_argument",
                f"{call}() takes the name of one series metric or row; declare "
                "a row for an expression and aggregate its name.",
                0,
                name if name is not None else call,
            )
        for argument in each["arguments"]:
            if found := walk(argument):
                return found
        return None

    return walk(node)


@dataclass(frozen=True)
class ScenarioProblem:
    """One refusal of a scenario block, `where` relative to the block's inputs."""

    where: tuple[str | int, ...]
    code: str
    value: object
    rule: str
    suggestion: str


@dataclass(frozen=True)
class DatasetParts:
    """What a dataset holds, as a scenario's series needs it."""

    metrics: frozenset[str]
    # The dataset's models and its own name: the owners of its dimensions.
    owners: frozenset[str]


def _nearest(name: str, choices: Iterable[str], fallback: str) -> str:
    found = get_close_matches(name, sorted(set(choices)), n=1, cutoff=0)
    return found[0] if found else fallback


def _metric_name(value: object) -> str | None:
    if isinstance(value, str):
        return value.rsplit(".", 1)[-1]
    return None


def scenario_problems(
    inputs: Mapping[str, Any],
    datasets: Mapping[str, DatasetParts],
    dimension_owners: Callable[[str], set[str]],
) -> list[ScenarioProblem]:
    """D7: every formula parses and reads only names declared above it, the
    names share one namespace that shadows no series metric, and one dataset
    answers the series. Unknown metrics and dimensions are the page check's own
    `pages.unknown_metric` and `pages.unknown_dimension`."""
    found: list[ScenarioProblem] = []

    def refuse(
        where: Sequence[str | int],
        code: str,
        value: object,
        rule: str,
        suggestion: str,
    ) -> None:
        found.append(ScenarioProblem(tuple(where), code, value, rule, suggestion))

    series = inputs.get("series", {})
    metric_names = [
        name for name in map(_metric_name, series.get("metrics", [])) if name
    ]
    series_names = frozenset(metric_names)
    by = series.get("by", "")
    owners = dimension_owners(by)
    answering = sorted(
        name
        for name, parts in datasets.items()
        if series_names <= parts.metrics and owners & parts.owners
    )
    chosen = series.get("dataset")
    if chosen is not None and chosen not in answering:
        refuse(
            ("series", "dataset"),
            codes.PAGES_SCENARIO_DATASET,
            chosen,
            "The series dataset holds every series metric and the by dimension",
            f"Set series.dataset to {answering[0]}"
            if answering
            else "Name series metrics and a by dimension of one dataset",
        )
    elif chosen is None and len(answering) != 1:
        if answering:
            suggestion = "Set series.dataset to one of " + ", ".join(answering)
        else:
            # The dataset that holds the most of the series, as the one to finish.
            ranked = sorted(
                datasets,
                key=lambda name: (
                    -len(series_names & datasets[name].metrics),
                    -len(owners & datasets[name].owners),
                    name,
                ),
            )
            suggestion = (
                f"Take every series metric and {by} from {ranked[0]}"
                if ranked
                else "Declare a dataset with the series metrics and by dimension"
            )
        refuse(
            ("series",),
            codes.PAGES_SCENARIO_DATASET,
            ", ".join([by, *metric_names]),
            "One dataset answers a scenario's series: every metric and its by "
            "dimension",
            suggestion,
        )

    rule_names = (
        "Inputs, rows and outputs share one namespace: a name is declared "
        "once, names no series metric and no formula function"
    )
    taken: set[str] = set()

    def declare(where: Sequence[str | int], name: str) -> None:
        if name in series_names or name in FUNCTIONS or name in taken:
            refuse(
                where,
                codes.PAGES_SCENARIO_FORMULA,
                name,
                rule_names,
                f"Rename it, such as {name}_modelled",
            )
        taken.add(name)

    scope = Scope(series_names, frozenset(), frozenset(), frozenset())
    input_names: list[str] = []
    for index, entry in enumerate(inputs.get("inputs", [])):
        declare(("inputs", index, "name"), entry["name"])
        input_names.append(entry["name"])
    scope = Scope(series_names, frozenset(input_names), frozenset(), frozenset())

    def check(
        where: Sequence[str | int], formula: str, place: Place, now: Scope
    ) -> None:
        try:
            problem = formula_problem(parse(formula), place, now)
        except FormulaError as error:
            problem = error
        if problem is None:
            return
        rule = (
            "A row reads series metrics, inputs and rows above it, and no aggregate"
            if place == "row"
            else "An output reads inputs, outputs above it, and series metrics "
            "or rows through sum, avg, min, max or count()"
        )
        choices = (
            [*now.series, *now.inputs, *now.rows]
            if place == "row"
            else [*now.inputs, *now.outputs]
        )
        if problem.kind == "unknown_name" and problem.subject:
            suggestion = _nearest(
                problem.subject, choices, "Declare the name above this formula"
            )
        elif problem.kind == "row_in_output" and problem.subject:
            suggestion = f"sum({problem.subject})"
        elif problem.kind == "aggregate_in_row":
            suggestion = "Move the aggregate to an output"
        elif problem.kind == "aggregate_argument":
            suggestion = "Declare a row for the expression and aggregate its name"
        else:
            suggestion = "Write numbers, declared names, + - * /, comparisons " + (
                "and " + ", ".join(FUNCTIONS)
            )
        refuse(
            where,
            codes.PAGES_SCENARIO_FORMULA,
            formula,
            f"{problem.message} {rule}",
            suggestion,
        )

    rows: list[str] = []
    for name, formula in inputs.get("rows", {}).items():
        declare(("rows", name), name)
        check(
            ("rows", name),
            formula,
            "row",
            Scope(series_names, scope.inputs, frozenset(rows), frozenset()),
        )
        rows.append(name)
    outputs: list[str] = []
    for index, entry in enumerate(inputs.get("outputs", [])):
        declare(("outputs", index, "name"), entry["name"])
        check(
            ("outputs", index, "formula"),
            entry["formula"],
            "output",
            Scope(series_names, scope.inputs, frozenset(rows), frozenset(outputs)),
        )
        outputs.append(entry["name"])

    scenario_names: set[str] = set()
    for index, entry in enumerate(inputs.get("scenarios", [])):
        if entry["name"] in scenario_names:
            refuse(
                ("scenarios", index, "name"),
                codes.PAGES_SCENARIO_FORMULA,
                entry["name"],
                "Each scenario has its own name",
                f"Rename it, such as {entry['name']}_2",
            )
        scenario_names.add(entry["name"])
        for key in entry.get("inputs", {}):
            if key not in input_names:
                refuse(
                    ("scenarios", index, "inputs", key),
                    codes.PAGES_SCENARIO_FORMULA,
                    key,
                    "A scenario sets only inputs the block declares",
                    _nearest(key, input_names, "Declare the input under inputs"),
                )
    chart = inputs.get("chart")
    if chart is not None:
        for index, line in enumerate(chart.get("lines", [])):
            if line not in series_names:
                refuse(
                    ("chart", "lines", index),
                    codes.PAGES_SCENARIO_FORMULA,
                    line,
                    "A chart line is a series metric",
                    _nearest(line, series_names, "Name a series metric"),
                )
        line = chart["scenario_line"]
        if line not in rows:
            refuse(
                ("chart", "scenario_line"),
                codes.PAGES_SCENARIO_FORMULA,
                line,
                "The scenario line is a row the block declares",
                _nearest(line, rows, "Declare the row under rows"),
            )
    return found
