import ast
import re
from pathlib import Path

from metrics_book.output.codes import SYNC_DELIVERY_REFUSALS


def test_sync_worker_and_delivery_codes_are_registered(repo_root: Path) -> None:
    runner = repo_root / "stack/runner/src/metrics_book_runner"
    sources = sorted(runner.rglob("*.py"))
    assert {runner / "sync_worker.py", runner / "jobs/sync.py"} <= set(sources)
    emitted = {
        node.value
        for path in sources
        for node in ast.walk(ast.parse(path.read_text()))
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and re.fullmatch(r"sync\.[a-z_]+", node.value)
    }
    assert emitted
    assert not (missing := emitted - SYNC_DELIVERY_REFUSALS.keys()), sorted(missing)
    for code in emitted:
        field, rule, suggestion = SYNC_DELIVERY_REFUSALS[code]
        assert field and rule and suggestion, code
