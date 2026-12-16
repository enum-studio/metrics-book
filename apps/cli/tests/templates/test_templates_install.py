import hashlib
import json
import shutil
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import (
    UTILS,
    UTILS_EDIT,
    install,
    lock_edits,
    lock_files,
    review_codegen,
    run_templates,
    sha256,
    small_library,
    snapshot,
)

from metrics_book.templates import TemplateError
from metrics_book.templates.evaluator_exceptions import source_rows
from metrics_book.templates.library import find_template
from metrics_book.templates.lock import LOCK_FILE, read_lock
from metrics_book.templates.policy_tags import tag_block

SAMPLE = "pipelines/sample_ecommerce"
PACKAGES = "transform/packages.yml"
ACCOUNTS = "access/service_accounts.yml"
TAGS = "access/policy_tags.yml"


def preview_account_edit() -> str:
    template = find_template("ecommerce")
    return "service_accounts:ecommerce:" + sha256(template.root / ACCOUNTS)


def policy_tags_edit() -> str:
    template = find_template("ecommerce")
    block = tag_block((template.root / TAGS).read_bytes(), template)
    assert block is not None
    return "policy_tags:ecommerce:" + hashlib.sha256(block).hexdigest()


def labels_edit() -> str:
    template = find_template("ecommerce")
    return "labels:ecommerce:" + sha256(template.root / "labels.yml")


def domains_edit() -> str:
    template = find_template("ecommerce")
    return "domains:ecommerce:" + sha256(template.root / "access/domains.yml")


def exceptions_edit() -> str:
    template = find_template("ecommerce")
    rows = source_rows(template, "transform/evaluator_exceptions.csv")
    return "evaluator_exceptions:ecommerce:" + hashlib.sha256(rows).hexdigest()


def shell_edits() -> list[str]:
    document = yaml.safe_load(
        (find_template("ecommerce").root / "shell.yml").read_text()
    )
    digest = hashlib.sha256(json.dumps(document, sort_keys=True).encode()).hexdigest()
    return [
        f"shell:ecommerce:{digest}",
        "shell_groups:ecommerce:Finance",
        "shell_groups:ecommerce:Marketing",
        "shell_groups:ecommerce:Metrics Book",
        "shell_groups:ecommerce:Operational",
        "shell_groups:ecommerce:Overview",
        "shell_filters:ecommerce:channel",
        "shell_filters:ecommerce:delivery",
        *(f"shell_guides:ecommerce:{page}" for page in document["guides"]["pages"]),
        *(f"shell_home:ecommerce:{name}" for name in document["home"]["metrics"]),
    ]


def sample_edits() -> list[str]:
    template = find_template("ecommerce")
    return sorted(
        f"fill:{contract}={filler}"
        for contract, filler in [
            *template.fills.items(),
            *template.sample_fills.items(),
        ]
    )


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "acme")


@pytest.mark.parametrize("unlocked_sibling", [False, True])
def test_install_locks_every_copied_file_with_its_hash(
    project: Path, unlocked_sibling: bool
) -> None:
    project_owned = set(project.rglob(".gitkeep"))
    stray = "semantic/unlocked.yml"
    if unlocked_sibling:
        (project / stray).write_text("# Not installed by the template\n")
    result = install(project)

    assert result.exit_code == 0, result.output
    files = lock_files(project)
    assert files[f"{SAMPLE}/__init__.py"] == sha256(project / SAMPLE / "__init__.py")
    template = find_template("ecommerce")
    copied: set[str] = set()
    for part in template.parts:
        if part.source is None or part.destination is None or part.kind == "shell":
            continue
        source = template.root / part.source
        destination = project / part.destination
        paths = (
            [destination / source.name] if source.is_file() else destination.rglob("*")
        )
        copied.update(
            path.relative_to(project).as_posix()
            for path in paths
            if path.is_file() and path not in project_owned
        )
    if unlocked_sibling:
        assert stray not in files
    assert set(files) == copied
    assert any(path.startswith("pages/") for path in files)
    assert not any(path.startswith("semantic/apps/") for path in files)
    for path, digest in files.items():
        assert hashlib.sha256((project / path).read_bytes()).hexdigest() == digest


def test_install_copies_the_dbt_files_into_the_projects_own_dbt_project(
    project: Path,
) -> None:
    install(project)

    files = lock_files(project)
    models = "transform/models/templates/ecommerce"
    orders = f"{models}/base_packages/orders_base/marts"
    assert f"{orders}/fct_orders_base__orders.sql" in files
    assert f"{orders}/marts.yml" in files
    assert f"{models}/sources/sample_ecommerce/sources.yml" in files
    assert any(
        path.startswith("transform/tests/templates/ecommerce/") for path in files
    )
    assert any(
        path.startswith("transform/macros/templates/ecommerce/") for path in files
    )
    assert not (project / "transform/packages").exists()
    dbt_files = {path for path in files if path.startswith("transform/")}
    assert {Path(path).name for path in dbt_files}.isdisjoint(
        {"dbt_project.yml", "packages.yml", "package-lock.yml"}
    )


def test_install_leaves_the_projects_dbt_project_as_mb_init_wrote_it(
    project: Path,
) -> None:
    before = (project / "transform/dbt_project.yml").read_bytes()

    install(project)

    assert (project / "transform/dbt_project.yml").read_bytes() == before
    assert "ecommerce" not in before.decode()


def test_install_changes_only_locked_files_and_recorded_packages_and_fills(
    project: Path,
) -> None:
    before = snapshot(project)

    install(project)

    after = snapshot(project)
    changed = {
        path
        for path in before.keys() | after.keys()
        if before.get(path) != after.get(path)
    }
    assert changed == {
        *lock_files(project),
        LOCK_FILE,
        PACKAGES,
        PACKAGES_LOCK,
        "transform/macros/staging_adapters.sql",
        ACCOUNTS,
        TAGS,
        "labels.yml",
        "access/domains.yml",
        "transform/models/_groups.yml",
        "shell.yml",
        "transform/seeds/dbt_project_evaluator_exceptions.csv",
    }
    assert lock_edits(project) == sorted(
        [
            UTILS_EDIT,
            preview_account_edit(),
            policy_tags_edit(),
            labels_edit(),
            domains_edit(),
            exceptions_edit(),
            *shell_edits(),
            *sample_edits(),
        ]
    )


def test_a_second_install_changes_nothing(project: Path) -> None:
    install(project)
    before = snapshot(project)

    again = install(project, "--json")

    assert json.loads(again.stdout)["changed"] == []
    assert snapshot(project) == before


def test_install_adds_the_hub_packages_the_template_calls_to_packages_yml(
    project: Path,
) -> None:
    before = yaml.safe_load((project / PACKAGES).read_text())

    install(project)

    packages = yaml.safe_load((project / PACKAGES).read_text())
    assert packages["packages"][1:] == before["packages"]
    assert packages["packages"][0] == {"package": UTILS[0], "version": UTILS[1]}


def test_install_adds_one_entry_to_the_packages_the_organisation_wrote(
    project: Path,
) -> None:
    (project / PACKAGES).write_text(
        "# Acme's\npackages:\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"
    )

    review_codegen(project)
    install(project)

    assert (project / PACKAGES).read_text() == (
        "# Acme's\npackages:\n  - package: dbt-labs/dbt_utils\n    version: 1.4.1\n"
        "  - package: dbt-labs/codegen\n    version: 0.14.0\n"
    )


def test_install_writes_packages_yml_when_the_project_has_none(project: Path) -> None:
    (project / PACKAGES).unlink()

    install(project)

    assert yaml.safe_load((project / PACKAGES).read_text()) == {
        "packages": [{"package": UTILS[0], "version": UTILS[1]}]
    }


def test_install_refuses_an_anchored_package_sequence_without_writes(
    project: Path,
) -> None:
    packages = project / PACKAGES
    before = b"packages: &org\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"
    packages.write_bytes(before)

    review_codegen(project)
    unchanged = snapshot(project)
    added = install(project, "--json")

    assert added.exit_code == 1, added.output
    assert json.loads(added.stdout)["refusals"][0]["code"] == (
        "sync.package_contents_unpinned"
    )
    assert snapshot(project) == unchanged


def test_install_refuses_a_project_that_keeps_the_packages_exceptions_seed(
    project: Path,
) -> None:
    dbt_project = project / "transform/dbt_project.yml"
    document = yaml.safe_load(dbt_project.read_text())
    del document["seeds"]["dbt_project_evaluator"]
    dbt_project.write_text(yaml.safe_dump(document))
    unchanged = snapshot(project)

    refused = install(project, "--json")

    assert refused.exit_code == 1, refused.output
    (refusal,) = json.loads(refused.stdout)["refusals"]
    assert refusal["code"] == "template.package_seed_enabled"
    assert refusal["field"] == "transform/dbt_project.yml"
    assert refusal["value"] == "unset"
    assert "+enabled: false" in refusal["suggestion"]
    assert snapshot(project) == unchanged


@pytest.mark.parametrize(
    "text",
    [
        "shared: &org\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"
        "packages: *org\n",
        "packages: &org\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"
        "shared: *org\n",
        "packages:",
    ],
    ids=["alias", "referenced_anchor", "unterminated_heading"],
)
def test_install_refuses_an_edit_that_would_change_an_alias_target(
    project: Path, text: str
) -> None:
    (project / PACKAGES).write_text(text)
    before = snapshot(project)

    result = install(project, "--json")

    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert refusal["field"] == PACKAGES
    assert refusal["suggestion"] == "List the package by hand and run again."
    assert snapshot(project) == before


@pytest.mark.parametrize("newline", ["\n", "\r\n"], ids=["lf", "crlf"])
@pytest.mark.parametrize(
    "comment", ["", " # Organisation packages", "\n  # Organisation packages\n"]
)
def test_install_and_remove_restore_an_empty_flow_list(
    project: Path, newline: str, comment: str
) -> None:
    packages = project / PACKAGES
    before = f"packages: []{comment}\n".replace("\n", newline).encode()
    packages.write_bytes(before)
    added = install(project)
    assert added.exit_code == 0, added.output
    assert yaml.safe_load(packages.read_bytes())["packages"] == [
        {"package": UTILS[0], "version": UTILS[1]}
    ]
    assert b"[]" not in packages.read_bytes()
    heading = packages.read_bytes().splitlines()[0]
    assert heading == heading.rstrip(b" \t")
    current = snapshot(project)
    reinstalled = install(project)
    assert reinstalled.exit_code == 0, reinstalled.output
    assert snapshot(project) == current

    removed = run_templates("remove", project)

    assert removed.exit_code == 0, removed.output
    assert packages.read_bytes() == before


def test_install_and_remove_preserve_crlf_on_every_line(project: Path) -> None:
    packages = project / PACKAGES
    before = packages.read_bytes().replace(b"\n", b"\r\n")
    packages.write_bytes(before)
    added = install(project)
    assert added.exit_code == 0, added.output
    content = packages.read_bytes()
    assert content.count(b"\n") == content.count(b"\r\n")

    removed = run_templates("remove", project)

    assert removed.exit_code == 0, removed.output
    assert packages.read_bytes() == before


@pytest.mark.parametrize("version", ["1.4.1", "1.3.0"], ids=["same", "another"])
def test_install_leaves_a_hub_package_the_project_already_lists(
    project: Path, version: str
) -> None:
    (project / PACKAGES).write_text(
        f"packages:\n  - package: {UTILS[0]}\n    version: {version}\n"
    )
    before = (project / PACKAGES).read_bytes()

    install(project)

    assert (project / PACKAGES).read_bytes() == before
    assert lock_edits(project) == sorted(
        [
            preview_account_edit(),
            policy_tags_edit(),
            labels_edit(),
            domains_edit(),
            exceptions_edit(),
            *shell_edits(),
            *sample_edits(),
        ]
    )


def test_a_second_install_keeps_the_recorded_edit(project: Path) -> None:
    install(project)
    locked = (project / LOCK_FILE).read_bytes()

    install(project)

    assert lock_edits(project) == sorted(
        [
            UTILS_EDIT,
            preview_account_edit(),
            policy_tags_edit(),
            labels_edit(),
            domains_edit(),
            exceptions_edit(),
            *shell_edits(),
            *sample_edits(),
        ]
    )
    assert (project / LOCK_FILE).read_bytes() == locked


@pytest.mark.parametrize("change", ["version", "no_longer_needed"])
@pytest.mark.parametrize("empty", [False, True])
def test_reinstall_reconciles_owned_package_entries_through_remove(
    project: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    change: str,
    empty: bool,
) -> None:
    small_library(tmp_path, monkeypatch, {"__init__.py": "v1\n"}, hub_packages=(UTILS,))
    packages = project / PACKAGES
    if empty:
        packages.write_bytes(b"packages: [] # Organisation packages\r\n")
    before = packages.read_bytes()
    assert install(project).exit_code == 0

    updated_packages = () if change == "no_longer_needed" else ((UTILS[0], "1.5.0"),)
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "v2\n"},
        version=2,
        hub_packages=updated_packages,
    )
    result = install(project)
    assert result.exit_code == 0, result.output

    if change == "version":
        assert yaml.safe_load(packages.read_text())["packages"][0] == {
            "package": UTILS[0],
            "version": "1.5.0",
        }
        assert lock_edits(project) == [f"hub_package:{UTILS[0]}@1.5.0"]
    else:
        assert packages.read_bytes() == before
        assert lock_edits(project) is None

    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert packages.read_bytes() == before


@pytest.mark.parametrize("first_removed", ["ecommerce", "other"])
@pytest.mark.parametrize("empty", [False, True])
def test_reinstall_transfers_a_dropped_package_to_another_template_that_needs_it(
    project: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    first_removed: str,
    empty: bool,
) -> None:
    template = small_library(
        tmp_path, monkeypatch, {"__init__.py": "v1\n"}, hub_packages=(UTILS,)
    )
    other = template.parent / "other"
    shutil.copytree(template, other)
    manifest = other / "template.yml"
    manifest.write_text(
        manifest.read_text()
        .replace("ecommerce", "other")
        .replace("destination: pipelines/pkg", "destination: pipelines/other")
    )
    packages = project / PACKAGES
    if empty:
        packages.write_bytes(b"packages: [] # Organisation packages\r\n")
    before = packages.read_bytes()
    for name in ("ecommerce", "other"):
        added = install(project, template=name)
        assert added.exit_code == 0, added.output
    shared = packages.read_bytes()
    assert lock_edits(project, "other") is None

    small_library(tmp_path, monkeypatch, {"__init__.py": "v2\n"}, version=2)
    upgraded = install(project)

    assert upgraded.exit_code == 0, upgraded.output
    assert packages.read_bytes() == shared
    assert lock_edits(project) is None
    assert lock_edits(project, "other") == [UTILS_EDIT]
    checked = install(project, "--check", template="other")
    assert checked.exit_code == 0, checked.output
    last_removed = "other" if first_removed == "ecommerce" else "ecommerce"
    for name in (first_removed, last_removed):
        removed = run_templates("remove", project, template=name)
        assert removed.exit_code == 0, removed.output
    assert packages.read_bytes() == before


def test_reinstall_keeps_ownership_of_a_commented_package_it_still_needs(
    project: Path,
) -> None:
    added = install(project)
    assert added.exit_code == 0, added.output
    packages = project / PACKAGES
    text = packages.read_text().replace(
        f"    version: {UTILS[1]}\n", f"    version: {UTILS[1]} # Keep\n", 1
    )
    packages.write_text(text)
    locked = (project / LOCK_FILE).read_bytes()

    reinstalled = install(project, "--json")

    assert reinstalled.exit_code == 0, reinstalled.output
    assert packages.read_text() == text
    assert (project / LOCK_FILE).read_bytes() == locked
    assert json.loads(reinstalled.stdout)["kept_packages"] == [UTILS[0]]
    removed = run_templates("remove", project, "--json")
    assert removed.exit_code == 0, removed.output
    assert packages.read_text() == text
    assert json.loads(removed.stdout)["kept_packages"] == [UTILS[0]]


def test_install_refuses_a_project_without_a_dbt_project(project: Path) -> None:
    (project / "transform/dbt_project.yml").unlink()
    before = snapshot(project)

    result = install(project)

    assert result.exit_code == 1
    assert "transform/dbt_project.yml" in result.stderr
    assert "mb init" in result.stderr
    assert snapshot(project) == before


def test_install_refuses_to_overwrite_a_file_the_organisation_wrote(
    project: Path,
) -> None:
    (project / SAMPLE).mkdir(parents=True)
    (project / SAMPLE / "__init__.py").write_text("# Acme's own source\n")
    before = snapshot(project)

    result = install(project)

    assert result.exit_code == 1
    assert f"{SAMPLE}/__init__.py: not from mb" in result.stderr
    assert snapshot(project) == before


def test_install_leaves_a_file_changed_since_it_was_installed(
    project: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {"__init__.py": "v1\n"})
    install(project)
    (project / "pipelines/pkg/__init__.py").write_text("Acme's edit\n")
    small_library(tmp_path, monkeypatch, {"__init__.py": "v2\n"}, version=2)

    result = install(project)

    assert result.exit_code == 1
    assert "pipelines/pkg/__init__.py: changed since installed" in result.stderr
    assert (project / "pipelines/pkg/__init__.py").read_text() == "Acme's edit\n"


def test_a_newer_template_updates_its_files_and_removes_the_ones_it_dropped(
    project: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "v1\n", "kept.py": "same\n", "old/dropped.py": "gone\n"},
    )
    install(project)
    small_library(
        tmp_path, monkeypatch, {"__init__.py": "v2\n", "kept.py": "same\n"}, version=2
    )

    result = install(project, "--json")

    assert json.loads(result.stdout)["removed"] == ["pipelines/pkg/old/dropped.py"]
    assert (project / "pipelines/pkg/__init__.py").read_text() == "v2\n"
    assert not (project / "pipelines/pkg/old").exists()
    assert set(lock_files(project)) == {
        "pipelines/pkg/__init__.py",
        "pipelines/pkg/kept.py",
    }


def test_what_a_build_leaves_in_the_template_is_not_installed(
    project: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    left = {
        f"{name}{rest}": "x\n"
        for name, rest in [
            ("__pycache__", "/a.pyc"),
            (".metrics_book", "/state/s.db"),
            (".venv", "/bin/python"),
            ("node_modules", "/m.js"),
            (".DS_Store", ""),
            (".claude", "/skills/aml/SKILL.md"),
            (".agents", "/skills/aml/SKILL.md"),
        ]
    }
    # dbt writes its output only beside dbt_project.yml, at transform/ of the
    # template. A folder deeper with one of those names is the author's own.
    authored = {
        "target/a.py": "a\n",
        "logs/b.py": "b\n",
        "dbt_packages/c.py": "c\n",
        "events/logs/d.py": "d\n",
    }
    small_library(tmp_path, monkeypatch, {"a.py": "a\n", **left, **authored})

    install(project)

    assert set(lock_files(project)) == {
        "pipelines/pkg/a.py",
        *(f"pipelines/pkg/{name}" for name in authored),
    }
    assert (project / "pipelines/pkg/events/logs/d.py").read_text() == "d\n"
    assert (project / LOCK_FILE).is_file()


def test_a_folder_where_a_file_goes_is_in_the_way_not_absent(project: Path) -> None:
    install(project)
    path = project / SAMPLE / "__init__.py"
    path.unlink()
    path.mkdir()

    checked = install(project, "--check")
    installed = install(project)

    assert checked.exit_code == 1
    assert f"{SAMPLE}/__init__.py: not a file" in checked.stderr
    assert installed.exit_code == 1
    assert f"{SAMPLE}/__init__.py: not a file" in installed.stderr
    assert list(path.iterdir()) == []


PACKAGES_LOCK = "transform/package-lock.yml"


def stale_lock(project: Path, packages: str | None) -> None:
    """A lock dbt deps wrote, beside the project's own packages.yml if it has one."""
    (project / "transform").mkdir(exist_ok=True)
    if packages is not None:
        (project / "transform/packages.yml").write_text(packages)
    (project / PACKAGES_LOCK).write_text("packages: []\n")


@pytest.mark.parametrize(
    "packages",
    [None, "packages:\n  - package: dbt-labs/codegen\n    version: 0.14.0\n"],
    ids=["packages.yml from mb init", "other packages"],
)
def test_install_rewrites_the_packages_lock_it_makes_stale_and_reports_it(
    project: Path, packages: str | None
) -> None:
    stale_lock(project, packages)
    before = snapshot(project)

    result = install(project, "--json")
    if packages is not None:
        assert result.exit_code == 1
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "sync.package_contents_unpinned"
        assert refusal["value"] == "invalid"
        assert "codegen" not in result.output
        assert snapshot(project) == before
        return

    assert json.loads(result.stdout)["project_files"] == [
        PACKAGES,
        PACKAGES_LOCK,
        "transform/macros/staging_adapters.sql",
        ACCOUNTS,
        TAGS,
        "shell.yml",
        "labels.yml",
        "access/domains.yml",
        "transform/models/_groups.yml",
        "transform/seeds/dbt_project_evaluator_exceptions.csv",
    ]
    assert (project / PACKAGES_LOCK).is_file()
    lock = yaml.safe_load((project / PACKAGES_LOCK).read_text())
    assert lock["packages"][0]["revision"] == "49b932cb1f6fd0f7dfbf9048512db6415f570b20"
    assert PACKAGES_LOCK not in lock_files(project)
    # The lock dbt deps writes next matches packages.yml, so a repeat keeps it.
    (project / PACKAGES_LOCK).write_text("packages: []\n")
    install(project)
    assert (project / PACKAGES_LOCK).is_file()


def test_install_reports_the_rewritten_lock(project: Path) -> None:
    stale_lock(project, None)

    result = install(project)

    assert f"Rewrote {PACKAGES_LOCK}" in result.stdout
    assert "Review packages outside the core pin table" in result.stdout


def test_a_lock_with_a_key_twice_is_refused_naming_the_file(project: Path) -> None:
    install(project)
    text = (project / LOCK_FILE).read_text()
    (project / LOCK_FILE).write_text(text + "templates: {} # ghp_parser_canary\n")

    with pytest.raises(
        TemplateError, match=r"^templates\.lock\.yml: line \d+: .*written"
    ) as caught:
        read_lock(project)
    assert "ghp_parser_canary" not in str(caught.value)


def test_a_part_may_name_one_file_which_lands_in_its_destination_by_name(
    project: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    template = small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "v1\n"},
        template_files={"semantic/tree.yml": "roots: [a]\n", "semantic/b.yml": "x\n"},
    )
    with (template / "template.yml").open("a") as manifest:
        manifest.write(
            "  - name: tree\n    source: semantic/tree.yml\n"
            "    destination: semantic/tree/templates/ecommerce\n"
        )

    result = install(project)

    assert result.exit_code == 0, result.output
    tree = project / "semantic/tree/templates/ecommerce"
    assert [path.name for path in tree.rglob("*")] == ["tree.yml"]
    assert (tree / "tree.yml").read_text() == "roots: [a]\n"
    assert "semantic/tree/templates/ecommerce/tree.yml" in lock_files(project)


def test_install_keeps_record_types_owned_by_the_project(project: Path) -> None:
    path = project / "records/customer_note.yml"
    path.parent.mkdir(exist_ok=True)
    content = (
        "entity: customers.customer_id\nkey: customers.customer_id\n"
        "fields: []\nedit: own\npublish: false\n"
    )
    path.write_text(content)
    result = install(project)
    assert result.exit_code == 0, result.output
    assert path.read_text() == content
    assert {name for name in lock_files(project) if name.startswith("records/")} == {
        "records/annotation.yml",
        "records/budget.yml",
        "records/order_follow_up.yml",
        "records/order_note.yml",
        "records/product_note.yml",
        "records/reorder_decision.yml",
        "records/metric_follow_up.yml",
    }
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert path.read_text() == content
