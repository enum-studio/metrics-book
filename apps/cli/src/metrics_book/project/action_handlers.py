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


def _values(node: ast.expr) -> Iterator[object]:
    """Each value written out in the file that this can be."""
    if isinstance(node, ast.Constant):
        yield node.value
    elif isinstance(node, ast.IfExp):
        yield from _values(node.body)
        yield from _values(node.orelse)


def _step_names(tree: ast.AST, actions: set[str]) -> Iterator[tuple[int, str]]:
    """The names given to `action.step`, where they are written out."""
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "step"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id in actions
        ):
            named = [each.value for each in node.keywords if each.arg == "name"]
            for argument in [*node.args[:1], *named]:
                for value in _values(argument):
                    yield node.lineno, str(value)


def _waits(tree: ast.AST, actions: set[str]) -> Iterator[tuple[int, list[object]]]:
    """Each `action.again`, with the seconds it waits where they are written out."""
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "again"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id in actions
        ):
            after = [each.value for each in node.keywords if each.arg == "after"]
            yield node.lineno, [value for each in after for value in _values(each)]


def _reads_state(tree: ast.AST, actions: set[str]) -> bool:
    return any(
        isinstance(node, ast.Attribute)
        and node.attr == "state"
        and isinstance(node.value, ast.Name)
        and node.value.id in actions
        for node in ast.walk(tree)
    )


def _resumes(
    tree: ast.AST, actions: set[str], reads_only: bool
) -> Iterator[tuple[int, str, str, str]]:
    """Each `action.fail` that lets the person continue where that cannot work: its
    line, what is wrong, the rule and the fix."""
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "fail"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id in actions
        ):
            continue
        given = {each.arg: each.value for each in node.keywords}
        # `**more` may hold either, and is held when the handler runs.
        if None in given:
            continue
        resumes = "resume" in given and set(_values(given["resume"])) != {False}
        state = given.get("state")
        if not resumes:
            if state is not None:
                yield (
                    node.lineno,
                    "state",
                    "action.fail keeps state only for a person who may continue",
                    "Add resume=True, or leave state out.",
                )
        elif reads_only:
            yield (
                node.lineno,
                "resume",
                "An action with does: read leaves nothing half done to continue",
                "Leave out resume and state: the person asks again.",
            )
        elif state is None or (isinstance(state, ast.Dict) and not state.keys):
            yield (
                node.lineno,
                "missing" if state is None else "{}",
                "action.fail(..., resume=True) keeps what this run did, or the run "
                "that goes on would start over",
                'state={"product": made.json["id"]}, with what the next run needs.',
            )
        elif not _reads_state(tree, actions):
            yield (
                node.lineno,
                "resume",
                "A handler that lets the person continue reads action.state, or the "
                "run that goes on would do everything again",
                "Begin run with: if not action.state: and do there what is done once.",
            )


def handler_problems(
    handler: Handler,
    connections: tuple[str, ...],
    uses: tuple[tuple[str, str], ...],
    steps: tuple[str, ...] = (),
    # The shortest and the longest wait the action's file allows; None for no wait.
    pauses: tuple[int, int] | None = None,
    # The action has `does: read`.
    reads_only: bool = False,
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
    # `action`, and what this file's run calls it.
    actions = {"action"}
    if isinstance(run, ast.FunctionDef):
        actions |= {each.arg for each in [*run.args.posonlyargs, *run.args.args][:1]}
    for line, name in _step_names(tree, actions):
        if name not in steps:
            found.append(
                HandlerProblem(
                    "handler_step_undeclared",
                    line,
                    name,
                    "A handler names only steps its action lists under steps, in the "
                    "same words",
                    (f"Name one of {', '.join(steps)}, or add" if steps else "Add")
                    + f" {name} to steps in the action's file.",
                )
            )
    found += [
        HandlerProblem("handler_resume_invalid", *each)
        for each in _resumes(tree, actions, reads_only)
    ]
    for line, afters in _waits(tree, actions):
        if pauses is None:
            found.append(
                HandlerProblem(
                    "handler_wait_undeclared",
                    line,
                    "action.again",
                    "A handler is run again only where its action's file allows it",
                    "Add waits: {pause_seconds: 10, wakes: 20} to the action's file: "
                    "the shortest wait, and how often at most.",
                )
            )
            continue
        least, total = pauses
        # A wait as long as the whole time is never woken.
        most = total - 1
        found += [
            HandlerProblem(
                "handler_wait_undeclared",
                line,
                str(after),
                f"action.again waits a whole number of seconds from {least} to {most}, "
                "as waits in the action's file says",
                f"after={least}, or change waits.",
            )
            for after in afters
            if type(after) is not int or not least <= after <= most
        ]
    return found
