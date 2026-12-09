import json
import shutil
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import (
    DBT_PART,
    MANIFEST,
    UTILS,
    UTILS_EDIT,
    install,
    lock_edits,
    review_codegen,
    run_templates,
    small_library,
    snapshot,
)

from metrics_book.dbt_rules.__main__ import main as check_dbt
from metrics_book.dbt_rules.projects import main as check_layout
from metrics_book.project import load_project
from metrics_book.templates.lock import LOCK_FILE, read_lock

PACKAGES = "transform/packages.yml"
UTILS_ENTRY = f"  - package: {UTILS[0]}\n    version: {UTILS[1]}\n"
CODEGEN_ENTRY = "  - package: dbt-labs/codegen\n    version: 0.14.0\n"
ORGS_PACKAGES = "# Acme's\npackages:\n" + CODEGEN_ENTRY
ORGS_PACKAGES_WITH_UTILS = "# Acme's\npackages:\n" + UTILS_ENTRY + CODEGEN_ENTRY


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "source\n", "deep/load.py": "load\n"},
        template_files={"transform/models/m.sql": "select 1\n"},
        hub_packages=(UTILS,),
    )
    return testkit.project(tmp_path / "acme")


def test_remove_leaves_the_project_as_it_was_before_install(project: Path) -> None:
    before = snapshot(project)
    install(project)

    result = run_templates("remove", project, "--keep-data")

    assert result.exit_code == 0, result.output
    assert snapshot(project) == before
    assert load_project(project).stack.name == "acme"
    # mb init's transform/models/templates/README.md stays; the template's
    # own folder goes, with no empty folder left behind.
    assert not (project / "transform/models/templates/ecommerce").exists()


def test_removed_template_alias_override_passes_project_checks(
    project: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    models = project.parent / "library/ecommerce/transform/models"
    (models / "m.sql").unlink()
    template_model = models / (
        "customers_base/staging/stg_customers_base__sample_ecommerce_customers.sql"
    )
    template_model.parent.mkdir(parents=True)
    template_model.write_text("select 1 as customer_id\n")
    added = install(project)
    assert added.exit_code == 0, added.output
    path = project / "transform/dbt_project.yml"
    configuration = yaml.safe_load(path.read_text())
    configuration["models"]["acme"]["templates"] = {
        "ecommerce": {
            "customers_base": {
                "staging": {
                    "stg_customers_base__sample_ecommerce_customers": {
                        "+alias": "stg_customer_rows"
                    }
                }
            }
        }
    }
    path.write_text(yaml.safe_dump(configuration, sort_keys=False))
    model = project / "transform/models/acme/staging/stg_acme__events.sql"
    model.parent.mkdir(parents=True)
    model.write_text("select 1 as event_id\n")
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert yaml.safe_load(path.read_text()) == configuration
    monkeypatch.chdir(project)
    assert check_layout() == 0, capsys.readouterr().out
    assert check_dbt([str(path)]) == 0, capsys.readouterr().out


@pytest.mark.parametrize(
    "packages",
    [ORGS_PACKAGES, ORGS_PACKAGES_WITH_UTILS],
    ids=["install added the entry", "the project had the entry"],
)
def test_remove_leaves_the_packages_the_organisation_wrote_as_they_were(
    project: Path, packages: str
) -> None:
    (project / PACKAGES).write_text(packages)
    review_codegen(project)
    before = snapshot(project)
    install(project)

    run_templates("remove", project, "--keep-data")

    after = snapshot(project)
    assert after == before


def test_remove_keeps_a_hub_package_the_lock_does_not_say_install_added(
    project: Path,
) -> None:
    install(project)
    lock = project / LOCK_FILE
    lock.write_text(lock.read_text().replace(f"    edits:\n    - {UTILS_EDIT}\n", ""))
    assert lock_edits(project) is None

    result = run_templates("remove", project)

    assert result.exit_code == 0, result.output
    packages = yaml.safe_load((project / PACKAGES).read_text())["packages"]
    assert {"package": UTILS[0], "version": UTILS[1]} in packages


def test_remove_refuses_an_edit_that_would_change_an_alias_target(
    project: Path,
) -> None:
    added = install(project)
    assert added.exit_code == 0, added.output
    (project / PACKAGES).write_text("shared: &org\n" + UTILS_ENTRY + "packages: *org\n")
    before = snapshot(project)

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 1, removed.output
    refusal = json.loads(removed.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert refusal["field"] == PACKAGES
    assert refusal["suggestion"] == "List the package by hand and run again."
    assert snapshot(project) == before


def test_remove_refuses_to_leave_a_null_packages_value(project: Path) -> None:
    added = install(project)
    assert added.exit_code == 0, added.output
    (project / PACKAGES).write_text("packages: # Organisation packages\n" + UTILS_ENTRY)
    before = snapshot(project)

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 1, removed.output
    refusal = json.loads(removed.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert refusal["field"] == PACKAGES
    assert snapshot(project) == before


def test_remove_restores_packages_with_a_standalone_sequence_marker(
    project: Path,
) -> None:
    packages = project / PACKAGES
    packages.write_text(
        "packages:\n  -\n    package: dbt-labs/codegen\n    version: 0.14.0\n"
    )
    review_codegen(project)
    before = packages.read_bytes()
    added = install(project)
    assert added.exit_code == 0, added.output

    removed = run_templates("remove", project)

    assert removed.exit_code == 0, removed.output
    assert packages.read_bytes() == before


@pytest.mark.parametrize(
    "entry",
    [
        UTILS_ENTRY.replace(f"version: {UTILS[1]}", f"version: {UTILS[1]} # Keep"),
        UTILS_ENTRY.replace("    version:", "    # Keep\n    version:"),
        UTILS_ENTRY + "    # Keep\n",
    ],
    ids=["inline", "between_fields", "trailing"],
)
def test_remove_keeps_a_whole_commented_entry_and_reports_it(
    project: Path, entry: str
) -> None:
    added = install(project)
    assert added.exit_code == 0, added.output
    packages = project / PACKAGES
    text = packages.read_text().replace(UTILS_ENTRY, entry)
    packages.write_text(text)

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 0, removed.output
    assert packages.read_text() == text
    assert yaml.safe_load(packages.read_text())["packages"][0] == {
        "package": UTILS[0],
        "version": UTILS[1],
    }
    assert json.loads(removed.stdout)["kept_packages"] == [UTILS[0]]


def test_remove_keeps_an_entry_the_organisation_changed_since_install(
    project: Path,
) -> None:
    install(project)
    text = (project / PACKAGES).read_text().replace(UTILS[1], "1.3.0")
    (project / PACKAGES).write_text(text)

    run_templates("remove", project)

    assert (project / PACKAGES).read_text() == text


@pytest.mark.parametrize(
    "suffix", ["    # Keep", "    "], ids=["comment", "whitespace"]
)
def test_remove_keeps_an_entry_extended_without_a_final_newline(
    project: Path, suffix: str
) -> None:
    packages = project / PACKAGES
    packages.unlink()
    added = install(project)
    assert added.exit_code == 0, added.output
    text = packages.read_text() + suffix
    packages.write_text(text)

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 0, removed.output
    assert packages.read_text() == text
    assert yaml.safe_load(packages.read_text())["packages"] == [
        {"package": UTILS[0], "version": UTILS[1]}
    ]
    assert json.loads(removed.stdout)["kept_packages"] == [UTILS[0]]


def test_remove_keeps_a_whole_extended_entry_and_reports_it(project: Path) -> None:
    install(project)
    text = (
        (project / PACKAGES)
        .read_text()
        .replace(
            f"    version: {UTILS[1]}\n",
            f"    version: {UTILS[1]}\n    install_prerelease: false\n",
        )
    )
    (project / PACKAGES).write_text(text)

    result = run_templates("remove", project, "--json")

    assert result.exit_code == 0, result.output
    assert (project / PACKAGES).read_text() == text
    assert yaml.safe_load(text)["packages"][0] == {
        "package": UTILS[0],
        "version": UTILS[1],
        "install_prerelease": False,
    }
    assert UTILS[0] in json.loads(result.stdout)["kept_packages"]


@pytest.mark.parametrize("first", ["ecommerce", "other"])
def test_remove_leaves_a_hub_package_while_another_template_needs_it(
    project: Path, tmp_path: Path, first: str
) -> None:
    other = tmp_path / "library/other"
    (other / "sample_data/pkg").mkdir(parents=True)
    (other / "transform/models").mkdir(parents=True)
    (other / "sample_data/pkg/a.py").write_text("a\n")
    (other / "transform/models/o.sql").write_text("select 2\n")
    manifest = MANIFEST.format(
        version=1,
        destination="pipelines/other",
        dbt=DBT_PART,
        hub=f"hub_packages:\n  - package: {UTILS[0]}\n    version: {UTILS[1]}\n",
    )
    (other / "template.yml").write_text(manifest.replace("ecommerce", "other"))
    before = snapshot(project)
    install(project)
    install(project, template="other")

    run_templates("remove", project, "--keep-data", template=first)

    assert UTILS[0] in (project / PACKAGES).read_text()
    run_templates(
        "remove",
        project,
        "--keep-data",
        template="ecommerce" if first == "other" else "other",
    )
    assert snapshot(project) == before


def test_remove_lists_every_changed_file_and_deletes_nothing(project: Path) -> None:
    install(project)
    (project / "pipelines/pkg/__init__.py").write_text("Acme's edit\n")
    (project / "pipelines/pkg/deep/load.py").write_text("Acme's other edit\n")
    before = snapshot(project)

    result = run_templates("remove", project)

    assert result.exit_code == 1
    assert "pipelines/pkg/__init__.py" in result.stderr
    assert "pipelines/pkg/deep/load.py" in result.stderr
    assert "--force" in result.stderr
    assert snapshot(project) == before


def test_force_removes_changed_files_too(project: Path) -> None:
    before = snapshot(project)
    install(project)
    (project / "pipelines/pkg/__init__.py").write_text("Acme's edit\n")

    result = run_templates("remove", project, "--force", "--json", "--keep-data")

    assert result.exit_code == 0, result.output
    removed = json.loads(result.stdout)["removed"]
    assert "pipelines/pkg/__init__.py" in removed
    assert snapshot(project) == before


def test_remove_keeps_a_lock_entry_of_another_template(project: Path) -> None:
    install(project)
    lock = project / LOCK_FILE
    lock.write_text(lock.read_text() + "  other:\n    version: 1\n    files: {}\n")

    run_templates("remove", project)

    assert set(read_lock(project)) == {"other"}
    assert "  other:" in lock.read_text()


def test_remove_of_a_template_that_is_not_installed_says_so(project: Path) -> None:
    result = run_templates("remove", project)

    assert result.exit_code == 1
    assert f"ecommerce is not installed: {LOCK_FILE} does not list it" in result.stderr


def test_remove_refuses_a_locked_file_that_is_a_symlink(
    project: Path, tmp_path: Path
) -> None:
    install(project)
    outside = tmp_path / "outside.py"
    outside.write_text("source\n")
    locked = project / "pipelines/pkg/__init__.py"
    locked.unlink()
    locked.symlink_to(outside)
    before = snapshot(project)

    result = run_templates("remove", project)

    assert result.exit_code == 1
    assert "symlink" in result.stderr
    assert locked.is_symlink()
    assert outside.read_text() == "source\n"
    assert snapshot(project) == before


def test_remove_refuses_a_locked_file_below_a_symlinked_folder(
    project: Path, tmp_path: Path
) -> None:
    install(project)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "load.py").write_text("load\n")
    folder = project / "pipelines/pkg/deep"
    shutil.rmtree(folder)
    folder.symlink_to(outside)
    before = snapshot(project)

    result = run_templates("remove", project)

    assert result.exit_code == 1
    assert "symlink" in result.stderr
    assert (outside / "load.py").read_text() == "load\n"
    assert snapshot(project) == before


def test_remove_refuses_a_lock_entry_that_leaves_the_project(
    project: Path, tmp_path: Path
) -> None:
    install(project)
    (tmp_path / "victim.txt").write_text("keep\n")
    lock = project / LOCK_FILE
    entry = f"    files:\n      ../victim.txt: {'0' * 64}\n"
    lock.write_text(lock.read_text().replace("    files:\n", entry))
    before = snapshot(project)

    result = run_templates("remove", project, "--force")

    assert result.exit_code == 1
    assert ".." in result.stderr
    assert (tmp_path / "victim.txt").read_text() == "keep\n"
    assert snapshot(project) == before


def test_remove_refuses_a_folder_where_a_locked_file_should_be(project: Path) -> None:
    install(project)
    (project / "pipelines/pkg/__init__.py").unlink()
    (project / "pipelines/pkg/__init__.py").mkdir()
    before = snapshot(project)

    result = run_templates("remove", project, "--force")

    assert result.exit_code == 1
    assert "pipelines/pkg/__init__.py: not a file" in result.stderr
    assert snapshot(project) == before


PACKAGES_LOCK = "transform/package-lock.yml"


@pytest.mark.parametrize(
    "packages", [None, ORGS_PACKAGES], ids=["mb init packages.yml", "other packages"]
)
def test_remove_rewrites_the_packages_lock_and_reports_it(
    project: Path, packages: str | None
) -> None:
    if packages is not None:
        (project / "transform").mkdir(exist_ok=True)
        (project / PACKAGES).write_text(packages)
        review_codegen(project)
    install(project)
    (project / PACKAGES_LOCK).write_text("packages: []\n")

    before = snapshot(project)
    text = run_templates("remove", project)
    if packages is not None:
        assert text.exit_code == 1
        assert "Unknown packages need reviewed Git lock entries" in text.stderr
        assert "codegen" not in text.output
        assert snapshot(project) == before
        return

    assert (project / PACKAGES_LOCK).is_file()
    assert "packages" in yaml.safe_load((project / PACKAGES_LOCK).read_text())
    assert f"Rewrote {PACKAGES_LOCK}" in text.stdout
    assert "Review packages outside the core pin table" in text.stdout


def test_remove_reports_the_lock_among_the_project_files(project: Path) -> None:
    install(project)
    (project / PACKAGES_LOCK).write_text("packages: []\n")

    result = run_templates("remove", project, "--json")

    assert json.loads(result.stdout)["project_files"][-1] == PACKAGES_LOCK


def test_remove_keeps_a_lock_when_it_leaves_packages_yml_alone(project: Path) -> None:
    install(project)
    (project / PACKAGES).write_text(ORGS_PACKAGES)
    (project / PACKAGES_LOCK).write_text("packages: []\n")

    run_templates("remove", project)

    assert (project / PACKAGES_LOCK).is_file()


SEED = "transform/seeds/dbt_project_evaluator_exceptions.csv"
SHIPPED = "fct_model_fanout,parent,fct_shop__orders,Dimensions read it,ecommerce@1\n"
OWN_ROW = "fct_model_fanout,parent,dim_own__things,The project's reason,\n"


def test_remove_takes_out_the_templates_exception_rows_and_keeps_the_projects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "source\n"},
        exception_rows=SHIPPED,
    )
    root = testkit.project(tmp_path / "acme")
    (root / SEED).write_text((root / SEED).read_text() + OWN_ROW)
    before = snapshot(root)

    added = install(root)
    assert added.exit_code == 0, added.output
    assert (root / SEED).read_text().endswith(OWN_ROW + SHIPPED)

    removed = run_templates("remove", root, "--keep-data")
    assert removed.exit_code == 0, removed.output
    assert (root / SEED).read_bytes() == before[SEED]
    assert snapshot(root) == before
