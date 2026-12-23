"""Read an action's handler: its source, what it may use, and what is wrong with it.

Nothing here runs a handler. `mb check`, the page catalog and the sender read one
through these functions.
"""

import ast
import hashlib
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path

from metrics_book.handlers.modules import ALLOWED, importable
from metrics_book.project import ProjectError
from metrics_book.project.syncs import safe_input

FOLDER = "handlers"
TESTS = "tests/actions"
MAX_SOURCE_BYTES = 256 * 1024


@dataclass(frozen=True)
class Handler:
    name: str
    source: str = field(repr=False)

    @property
    def digest(self) -> str:
        return hashlib.sha256(self.source.encode()).hexdigest()


@dataclass(frozen=True)
class HandlerProblem:
    code: str
    line: int
    value: str
    rule: str
    suggestion: str


def handler_path(name: str) -> str:
    return f"{FOLDER}/{name}.py"


def tests_path(action: str) -> str:
    return f"{TESTS}/{action}.yml"


def load_handler(root: Path, name: str) -> Handler:
    path = safe_input(root, handler_path(name), optional=True)
    if not path.is_file():
        raise ProjectError(f"{handler_path(name)} is missing")
    raw = path.read_bytes()
    if len(raw) > MAX_SOURCE_BYTES:
        raise ProjectError(f"{handler_path(name)} is over 256 KiB")
    try:
        return Handler(name, raw.decode())
    except UnicodeDecodeError:
        raise ProjectError(f"{handler_path(name)} is not UTF-8") from None


def _imports(tree: ast.AST) -> Iterator[tuple[int, str]]:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if not importable(alias.name):
                    yield node.lineno, alias.name
        elif isinstance(node, ast.ImportFrom):
            name = "." * node.level + (node.module or "")
            if not importable(name, tuple(alias.name for alias in node.names)):
                yield node.lineno, name


def _takes_two(function: ast.FunctionDef) -> bool:
    given = function.args
    needed = [*given.posonlyargs, *given.args]
    required = len(needed) - len(given.defaults)
    keywords = [value for value in given.kw_defaults if value is None]
    return required <= 2 <= len(needed) and not keywords


def handler_problems(
    handler: Handler, connections: tuple[str, ...], uses: tuple[tuple[str, str], ...]
) -> list[HandlerProblem]:
    """What reading the file can tell. The sender asks `uses` again at each call."""
    try:
        tree = ast.parse(handler.source, handler_path(handler.name))
    except (SyntaxError, ValueError, RecursionError) as error:
        return [
            HandlerProblem(
                "handler_invalid",
                getattr(error, "lineno", None) or 1,
                type(error).__name__,
                "A handler is a Python file that parses",
                f"Correct {handler_path(handler.name)}.",
            )
        ]
    found: list[HandlerProblem] = []
    run = next(
        (
            node
            for node in tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == "run"
        ),
        None,
    )
    if not isinstance(run, ast.FunctionDef) or not _takes_two(run):
        found.append(
            HandlerProblem(
                "handler_invalid",
                run.lineno if run else 1,
                "run" if run else "missing",
                "A handler has one function that is run with the action and call",
                "def run(action, call):",
            )
        )
    for line, name in _imports(tree):
        found.append(
            HandlerProblem(
                "handler_import",
                line,
                name,
                "A handler imports only modules that compute: it has no file, no "
                "network and no process of its own",
                f"Use call(...) to reach a service, or one of {', '.join(ALLOWED)}.",
            )
        )
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "call"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
        ):
            name = node.args[0].value
            connection, dot, operation = name.partition(".")
            if not dot and len(connections) == 1:
                connection, operation = connections[0], name
            if (connection, operation) not in uses:
                listed = ", ".join(".".join(pair) for pair in uses)
                found.append(
                    HandlerProblem(
                        "handler_call_undeclared",
                        node.lineno,
                        name,
                        "A handler calls only operations its action lists under uses, "
                        "as connection.operation",
                        f"Call one of {listed}, or add {name} to uses.",
                    )
                )
    return found
