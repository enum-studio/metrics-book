import json
from pathlib import Path

import pytest
import testkit
from templates_support import install, small_library, snapshot

from metrics_book.templates.lock import LOCK_FILE

SAMPLE = "pipelines/sample_ecommerce"


@pytest.fixture
def project(tmp_path: Path) -> Path:
    made = testkit.project(tmp_path / "acme")
    assert install(made).exit_code == 0
    return made


def problems(project: Path) -> list[str]:
    result = install(project, "--check", "--json")
    document = json.loads(result.stdout)
    assert (result.exit_code == 0) is document["ok"]
    problems: list[str] = document["problems"]
    return problems


def test_check_passes_on_a_fresh_install(project: Path) -> None:
    assert problems(project) == []


def test_check_fails_after_an_installed_file_is_edited_and_changes_nothing(
    project: Path,
) -> None:
    (project / SAMPLE / "orders.py").write_text("# Acme's edit\n")
    before = snapshot(project)

    result = install(project, "--check")

    assert result.exit_code == 1
    assert (
        f"{SAMPLE}/orders.py: differs from the template and differs from the lock"
        in result.stderr
    )
    assert snapshot(project) == before


def test_check_fails_when_the_lock_does_not_say_what_is_there(project: Path) -> None:
    lock = project / LOCK_FILE
    digest = lock.read_text().split(f"{SAMPLE}/orders.py: ")[1][:64]
    lock.write_text(lock.read_text().replace(digest, "0" * 64))

    assert problems(project) == [f"{SAMPLE}/orders.py: differs from the lock"]


def test_check_fails_for_a_file_that_was_removed(project: Path) -> None:
    (project / SAMPLE / "orders.py").unlink()

    assert problems(project) == [f"{SAMPLE}/orders.py: missing"]


def test_check_fails_when_a_hub_package_the_template_calls_is_no_longer_listed(
    project: Path,
) -> None:
    (project / "transform/packages.yml").write_text(
        "packages:\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"
    )

    assert problems(project) == [
        "transform/packages.yml: lacks dbt-labs/dbt_utils, which ecommerce's "
        "dbt models call"
    ]


def test_check_fails_where_the_template_is_not_installed(tmp_path: Path) -> None:
    fresh = testkit.project(tmp_path / "fresh")

    assert problems(fresh) == [
        "ecommerce is not installed: templates.lock.yml does not list it"
    ]


def test_check_fails_for_a_file_the_template_no_longer_has(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fresh = testkit.project(tmp_path / "fresh")
    small_library(tmp_path, monkeypatch, {"a.py": "a\n", "b.py": "b\n"})
    install(fresh)
    small_library(tmp_path, monkeypatch, {"a.py": "a\n"})

    assert problems(fresh) == [
        "pipelines/pkg/b.py: in the lock, but the template no longer has it"
    ]


def test_the_example_project_holds_the_current_template(repo_root: Path) -> None:
    assert problems(repo_root / "examples/ecommerce") == []
