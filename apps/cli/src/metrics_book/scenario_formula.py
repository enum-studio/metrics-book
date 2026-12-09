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
# The formula steps a block may take without `max_steps`, and the most it may
# set (D8): SCENARIO_STEPS in scenario.ts, and the page schema's bounds.
SCENARIO_STEPS_DEFAULT = 5_000_000
SCENARIO_STEPS_MAX = 20_000_000
# The steps all of a page's scenario blocks may take together, set by
# `max_scenario_steps` in the page file (D8): SCENARIO_PAGE_STEPS in scenario.ts.
SCENARIO_PAGE_STEPS_DEFAULT = 15_000_000
SCENARIO_PAGE_STEPS_MAX = 20_000_000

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


def formula_nodes(node: Node) -> int:
    """A formula's nodes: the steps a row formula takes on each series row."""
    if "neg" in node:
        return 1 + formula_nodes(node["neg"])
    if "op" in node:
        return 1 + formula_nodes(node["left"]) + formula_nodes(node["right"])
    if "call" in node:
        return 1 + sum(formula_nodes(each) for each in node["arguments"])
    return 1


def column_reads(node: Node) -> int:
    """The aggregates of an output that read every row; `count()` reads none."""
    if "neg" in node:
        return column_reads(node["neg"])
    if "op" in node:
        return column_reads(node["left"]) + column_reads(node["right"])
    if "call" in node:
        own = 1 if is_aggregate(node) and node["call"] != "count" else 0
        return own + sum(column_reads(each) for each in node["arguments"])
    return 0


def steps_per_row(rows: Iterable[Node], outputs: Iterable[Node]) -> int:
    """The steps one scenario takes on one series row (D8): every row
    formula's nodes, and one for each aggregate an output works over the rows."""
    return sum(map(formula_nodes, rows)) + sum(map(column_reads, outputs))


def _repaired(formula: str, at: int, valid: Callable[[str], bool]) -> str | None:
    """The formula without the token a syntax error points at, or without its
    last token when the error is at the end, when that formula works."""
    try:
        tokens = [t for t in _tokens(formula) if t.kind != "end"]
    except FormulaError:
        tokens = []
    bad = next((t for t in tokens if t.at == at), tokens[-1] if tokens else None)
    if bad is None:
        candidate = formula[:at] + formula[at + 1 :]
    else:
        candidate = formula[: bad.at] + formula[bad.at + len(bad.text) :]
    candidate = " ".join(candidate.split())
    return candidate if candidate and valid(candidate) else None


def _simplest(place: Place, scope: Scope) -> str:
    """A minimal formula that works in this place, from the declared names."""
    if place == "row":
        names = sorted(scope.series) + sorted(scope.inputs) + sorted(scope.rows)
        return " * ".join(names[:2]) if names else "1"
    # The last row declared, else the first series metric.
    columns = sorted(scope.rows)[-1:] or sorted(scope.series)[:1]
    if columns:
        return f"sum({columns[0]})"
    names = sorted(scope.inputs) + sorted(scope.outputs)
    return names[0] if names else "count()"


def declared_steps(inputs: Mapping[str, Any]) -> int | None:
    """The most steps one scenario block can take (D8), or None when a formula
    does not parse, which `pages.scenario_formula` refuses on its own."""
    try:
        rows = [parse(formula) for formula in inputs.get("rows", {}).values()]
        outputs = [parse(entry["formula"]) for entry in inputs.get("outputs", [])]
    except FormulaError:
        return None
    max_rows = int(inputs["series"].get("max_rows", SCENARIO_ROWS_DEFAULT))
    scenarios = max(1, len(inputs.get("scenarios", [])))
    return max_rows * scenarios * steps_per_row(rows, outputs)


def page_steps_problem(total: int, ceiling: int) -> tuple[str, str] | None:
    """The rule and a fix for a page whose scenario blocks may take `total`
    steps together, more than `ceiling`; None when they fit (D8)."""
    if total <= ceiling:
        return None
    rule = (
        "A page's scenario blocks take at most max_scenario_steps formula "
        f"steps together (default {SCENARIO_PAGE_STEPS_DEFAULT:,}, at most "
        f"{SCENARIO_PAGE_STEPS_MAX:,}): the sum of every block's "
        "series.max_rows x scenarios x steps a row"
    )
    if total <= SCENARIO_PAGE_STEPS_MAX:
        return rule, f"Set max_scenario_steps to {total:,} on the page."
    return (
        rule,
        "Lower series.max_rows or max_steps on the page's scenario blocks so "
        f"they total at most {SCENARIO_PAGE_STEPS_MAX:,}.",
    )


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

    def works(formula: str, place: Place, now: Scope) -> bool:
        try:
            return formula_problem(parse(formula), place, now) is None
        except FormulaError:
            return False

    whole = True

    def check(
        where: Sequence[str | int], formula: str, place: Place, now: Scope
    ) -> Node | None:
        nonlocal whole
        node: Node | None = None
        try:
            node = parse(formula)
            problem = formula_problem(node, place, now)
        except FormulaError as error:
            problem = error
        if problem is None:
            return node
        whole = False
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
            # A syntax error, an unknown function or a wrong argument count:
            # the formula without the bad token when that works, else the
            # simplest formula the declared names allow.
            suggestion = _repaired(
                formula, problem.at, lambda text: works(text, place, now)
            ) or _simplest(place, now)
        refuse(
            where,
            codes.PAGES_SCENARIO_FORMULA,
            formula,
            f"{problem.message} {rule}",
            suggestion,
        )
        return None

    rows: list[str] = []
    row_nodes: list[Node] = []
    for name, formula in inputs.get("rows", {}).items():
        declare(("rows", name), name)
        node = check(
            ("rows", name),
            formula,
            "row",
            Scope(series_names, scope.inputs, frozenset(rows), frozenset()),
        )
        if node is not None:
            row_nodes.append(node)
        rows.append(name)
    outputs: list[str] = []
    output_nodes: list[Node] = []
    for index, entry in enumerate(inputs.get("outputs", [])):
        declare(("outputs", index, "name"), entry["name"])
        node = check(
            ("outputs", index, "formula"),
            entry["formula"],
            "output",
            Scope(series_names, scope.inputs, frozenset(rows), frozenset(outputs)),
        )
        if node is not None:
            output_nodes.append(node)
        outputs.append(entry["name"])

    # D8: the most formula steps the block can take stays within max_steps.
    # Counted only when every formula parses, so a broken one is refused once.
    if whole:
        per_row = steps_per_row(row_nodes, output_nodes)
        max_rows = int(series.get("max_rows", SCENARIO_ROWS_DEFAULT))
        scenario_count = max(1, len(inputs.get("scenarios", [])))
        max_steps = int(inputs.get("max_steps", SCENARIO_STEPS_DEFAULT))
        steps = max_rows * scenario_count * per_row
        if steps > max_steps:
            fits = max_steps // max(1, scenario_count * per_row)
            refuse(
                ("max_steps",),
                codes.PAGES_SCENARIO_STEPS,
                steps,
                f"A scenario block takes at most max_steps formula steps "
                f"(default {SCENARIO_STEPS_DEFAULT:,}, at most "
                f"{SCENARIO_STEPS_MAX:,}): series.max_rows {max_rows:,} x "
                f"{scenario_count} scenarios x {per_row} steps a row, the nodes "
                "of every row formula and each aggregate of an output",
                f"Set series.max_rows to {fits}"
                if fits >= 1
                else "Take fewer scenarios or shorter row formulas",
            )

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
