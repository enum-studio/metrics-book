"""stack/dev/demo_stack.py opens mb init plus the ecommerce template to
anonymous viewers exactly as the anonymous_access check allows, so a template
change that breaks the demo fails here and not on release day."""

import importlib.util
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.access import check_root

SCRIPT = Path(__file__).resolve().parents[4] / "stack/dev/demo_stack.py"


def test_the_demo_project_passes_the_anonymous_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    spec = importlib.util.spec_from_file_location("demo_stack", SCRIPT)
    assert spec is not None and spec.loader is not None
    demo_stack = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(demo_stack)
    project = testkit.project(
        tmp_path / "demo",
        "metrics_book_demo",
        template="ecommerce",
        own_repository=True,
    )
    for name in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{name}_NAME", "Metrics Book demo")
        monkeypatch.setenv(f"GIT_{name}_EMAIL", "demo@example.com")

    demo_stack.prepare(project)

    stack = yaml.safe_load((project / "stack.yml").read_text())
    assert "search" not in stack
    (chain,) = [s for s in stack["schedules"] if s["job"] == "chain"]
    assert chain["cron"] == demo_stack.CHAIN_CRON
    assert (project / ".env.local").read_text() == "ALLOW_ANONYMOUS_ACCESS=1\n"
    assert check_root(project) == []
