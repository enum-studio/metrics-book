"""What a task's grader takes from the core is there.

A grader runs in its own container, so a name that was since renamed would show only
there, as a run without a verdict. Two graders grade as they load, so this reads them.
"""

import ast
import importlib
from pathlib import Path

import pytest

GRADERS = sorted(
    (Path(__file__).resolve().parents[4] / "stack/agent_evals/tasks").glob("*/grade.py")
)


def test_there_are_graders() -> None:
    assert GRADERS


@pytest.mark.parametrize("grader", [pytest.param(p, id=p.parent.name) for p in GRADERS])
def test_grader_takes_names_the_core_has(grader: Path) -> None:
    missing = [
        f"{node.module}.{taken.name}"
        for node in ast.walk(ast.parse(grader.read_text()))
        if isinstance(node, ast.ImportFrom)
        and (node.module or "").startswith("metrics_book")
        for taken in node.names
        if not hasattr(importlib.import_module(node.module or ""), taken.name)
    ]
    assert missing == []
