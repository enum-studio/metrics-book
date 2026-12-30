"""dbt loads no `.env` file in a check: such a file would hand it variables the
check left out on purpose, and the image that serves the project never has them."""

import json
import os
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_profile import NO_DOTENV
from metrics_book.dbt_rules.harness import dev_harness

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
