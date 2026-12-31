"""dbt's first import in dbt_packages is safe from several threads at once."""

import ast
import inspect
import subprocess
import sys
from types import ModuleType

import pytest

from metrics_book import dbt_packages, image_dbt


@pytest.mark.parametrize("module", [dbt_packages, image_dbt])
def test_every_lazy_dbt_import_goes_through_the_lock(module: ModuleType) -> None:
    """A function that imports dbt calls import_dbt before its first dbt import."""
    tree = ast.parse(inspect.getsource(module))
    unguarded = []
    for function in ast.walk(tree):
        if not isinstance(function, ast.FunctionDef) or function.name == "import_dbt":
            continue
        guarded = False
        for statement in function.body:
            if (
                isinstance(statement, ast.Expr)
                and isinstance(statement.value, ast.Call)
                and getattr(statement.value.func, "id", None) == "import_dbt"
            ):
                guarded = True
            elif isinstance(statement, ast.ImportFrom | ast.Import):
                names = (
                    [statement.module or ""]
                    if isinstance(statement, ast.ImportFrom)
                    else [alias.name for alias in statement.names]
                )
                if any(name.split(".")[0] in {"dbt", "dbt_common"} for name in names):
                    if not guarded:
                        unguarded.append(function.name)
                    break
    assert unguarded == []


def test_threads_importing_dbt_first_at_once_finish() -> None:
    """In a fresh interpreter, sixteen threads import dbt at once without error."""
    script = """
import threading
from metrics_book.dbt_packages import import_dbt

errors = []

def run():
    try:
        import_dbt()
    except BaseException as error:
        errors.append(repr(error))

threads = [threading.Thread(target=run) for _ in range(16)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join(120)
assert not any(thread.is_alive() for thread in threads), "a thread hung"
assert errors == [], errors
"""
    completed = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr[-2000:]


def test_importing_dbt_packages_loads_no_duckdb() -> None:
    """Commands import it while they write files. DuckDB loaded there loses a SIGTERM,
    and the command ends with 0 instead of stopping."""
    script = "import sys, metrics_book.dbt_packages; sys.exit('duckdb' in sys.modules)"
    completed = subprocess.run([sys.executable, "-c", script], check=False)
    assert completed.returncode == 0
