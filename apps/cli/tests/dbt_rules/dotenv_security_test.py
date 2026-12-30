"""dbt loads no `.env` file in a check: such a file would hand it variables the
check left out on purpose, and the image that serves the project never has them."""

import json
import os
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book import model_domains_catalog
from metrics_book.dbt_profile import NO_DOTENV
from metrics_book.dbt_rules import dialect
from metrics_book.dbt_rules.harness import Harness, dev_harness

NAME = "MB_PROBE_FROM_DOTENV"
# dbt loads the file when it is imported, and again at each command.
PROBE = f"""
import json, os
from dbt.cli.main import dbtRunner
imported = os.environ.get({NAME!r})
dbtRunner().invoke(["--version"])
print(json.dumps([imported, os.environ.get({NAME!r})]))
"""


@pytest.mark.parametrize("folder", [".", ".."])
def test_a_check_gives_dbt_nothing_from_a_dotenv_file(
    tmp_path: Path, folder: str
) -> None:
    project = write_project(tmp_path / "project", {})
    (project / folder / ".env").write_text(f"{NAME}=invented\n")

    with dev_harness(project) as harness:
        kept_out = harness.run([sys.executable, "-c", PROBE], what="the probe")
        # Without the setting the same start does load it, so the probe can tell.
        loose = {key: harness.env[key] for key in harness.env if key not in NO_DOTENV}
        let_in = replace(harness, env=loose).run(
            [sys.executable, "-c", PROBE], what="the probe"
        )

    assert json.loads(kept_out.stdout.splitlines()[-1]) == [None, None]
    assert json.loads(let_in.stdout.splitlines()[-1]) == ["invented", "invented"]
    assert NAME not in os.environ


# As `mb check` does: it reads the project's package lock with dbt's own code in this
# process, then starts dbt with an environment made from this process's.
CHECK = f"""
import json, os, sys
from pathlib import Path
from metrics_book.dbt_packages import validate_lock
from metrics_book.dbt_rules.harness import dev_harness
validate_lock(Path.cwd())
own = os.environ.get({NAME!r})
with dev_harness(Path("transform")) as harness:
    child = harness.run([sys.executable, "-c", {PROBE!r}], what="the probe")
print(json.dumps([own, *json.loads(child.stdout.splitlines()[-1])]))
print(os.environ.get("PYTHON_DOTENV_DISABLED"))
"""


def test_a_project_folder_s_dotenv_file_reaches_neither_mb_nor_its_dbt(
    tmp_path: Path,
) -> None:
    root = tmp_path / "project"
    write_project(root / "transform", {})
    (root / "stack.yml").write_text("name: shop\n")
    (root / ".env").write_text(f"{NAME}=invented\n")
    environment = {key: os.environ[key] for key in os.environ if key not in NO_DOTENV}

    def last_lines(script: str, count: int) -> list[str]:
        done = subprocess.run(
            [sys.executable, "-c", script],
            cwd=root,
            env=environment,
            text=True,
            capture_output=True,
            timeout=120,
            check=False,
        )
        assert done.returncode == 0, done.stderr
        return done.stdout.splitlines()[-count:]

    seen, setting = last_lines(CHECK, 2)
    assert json.loads(seen) == [None, None, None]
    # Only the import runs under it, so nothing else in this process changes.
    assert setting == "None"
    # A plain import of the same dbt module loads the file, so the test can tell.
    plain = f"import os, dbt.task.deps; print(os.environ.get({NAME!r}))"
    assert last_lines(plain, 1) == ["invented"]


def test_the_image_s_compile_step_starts_dbt_with_the_setting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_project(tmp_path / "transform", {})
    given: list[Harness] = []

    def compile_project(harness: Harness) -> dict[str, object]:
        given.append(harness)
        return {}

    monkeypatch.setattr(dialect, "compile_project", compile_project)
    model_domains_catalog.compiled_manifest(tmp_path, "duckdb")

    [harness] = given
    assert NO_DOTENV.items() <= harness.env.items()
