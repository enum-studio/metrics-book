"""A model folder named like a dbt output reaches the naming rules.

mb check hands the rules the files Git selects, so the rules refuse a model in
transform/models/target/ only if the project .gitignore does not hide it.
"""

from pathlib import Path

import testkit
from dbt_rules_support import write_project

from metrics_book.checks.changes import changed_files
from metrics_book.checks.dbt import is_dbt_input
from metrics_book.dbt_rules.modes import parse_failures

FOLDERS = ("target", "logs", "dbt_packages")


def test_the_naming_rules_refuse_a_model_selected_from_a_dbt_named_folder(
    tmp_path: Path,
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    for folder in FOLDERS:
        relative = Path(f"transform/models/{folder}/BadName_{folder}.sql")
        (root / relative).parent.mkdir(parents=True)
        (root / relative).write_text("select 1 as event_id\n")

    selected = [p for p in changed_files(root) if is_dbt_input(root / p)]
    files = {
        str(p.relative_to("transform")): (root / p).read_text()
        for p in selected
        if p.suffix == ".sql"
    }
    failures = parse_failures(write_project(tmp_path / "selected", files))

    assert {f.subject for f in failures} >= {f"BadName_{folder}" for folder in FOLDERS}
