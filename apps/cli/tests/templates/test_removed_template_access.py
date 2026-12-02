import subprocess
from collections.abc import Callable
from pathlib import Path

import testkit
from templates_support import install, run_templates


def test_removed_template_clone_passes_cerbos_compile(
    tmp_path: Path, cerbos_compile: Callable[[Path], str | None]
) -> None:
    project = testkit.project(tmp_path / "project")
    subprocess.run(["git", "init", "--quiet", str(project)], check=True)
    added = install(project)
    assert added.exit_code == 0, added.output
    removed = run_templates("remove", project, "--json")
    assert removed.exit_code == 0, removed.output
    subprocess.run(["git", "add", "."], cwd=project, check=True)
    subprocess.run(["git", "commit", "-m", "Remove template"], cwd=project, check=True)
    clone = tmp_path / "clone"
    subprocess.run(["git", "clone", "--quiet", str(project), str(clone)], check=True)
    assert cerbos_compile(clone) is None
