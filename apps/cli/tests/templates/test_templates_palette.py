import json
from pathlib import Path

import pytest
import testkit
from templates_support import install, run_templates, small_library

from metrics_book.palettes.__main__ import main

REPORT = "semantic/apps/fixtures/ecommerce/executive/flash.html"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, repo_root: Path) -> Path:
    # Report templates remain supported, using the retained test fixture.
    made = testkit.project(tmp_path / "acme")
    source = repo_root / "stack/testkit/fixtures/reports/ecommerce/executive/flash.html"
    small_library(
        tmp_path,
        monkeypatch,
        {"flash.html": source.read_text()},
        destination="semantic/apps/fixtures/ecommerce/executive",
    )
    assert install(made).exit_code == 0
    return made


def switch_to_fjord(project: Path) -> None:
    stack = project / "stack.yml"
    stack.write_text(stack.read_text() + "palette: fjord\n")
    # Colours outside the block are the report's to fix, so the exit code is not asked.
    main(["--write", str(stack)])


def check(project: Path) -> list[str]:
    result = install(project, "--check", "--json")
    problems: list[str] = json.loads(result.stdout)["problems"]
    return problems


def test_the_lock_passes_after_the_project_changes_its_palette(project: Path) -> None:
    before = (project / REPORT).read_text()

    switch_to_fjord(project)

    assert "/* palette fjord:" in (project / REPORT).read_text()
    assert (project / REPORT).read_text() != before
    assert check(project) == []


def test_installing_again_and_removing_work_after_a_palette_change(
    project: Path,
) -> None:
    switch_to_fjord(project)

    assert install(project).exit_code == 0
    assert run_templates("remove", project).exit_code == 0
    assert not (project / REPORT).exists()


def test_the_lock_still_sees_an_edit_outside_the_block(project: Path) -> None:
    switch_to_fjord(project)
    report = project / REPORT
    report.write_text(report.read_text().replace("<title>", "<title>Acme ", 1))

    assert check(project) == [
        f"{REPORT}: differs from the template and differs from the lock"
    ]
