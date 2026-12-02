import unicodedata
from pathlib import Path

import pytest
import testkit
from templates_support import install

from metrics_book.conventions.groups import default_style_paths
from metrics_book.templates import TemplateError, library
from metrics_book.templates.library import installed_templates
from metrics_book.templates.lock import (
    Installed,
    read_drop_records,
    read_lock,
    write_lock,
)


@pytest.mark.parametrize(
    "case",
    [
        "project_file",
        "in_template",
        "manifest",
        "service_accounts",
        "unknown",
        "near_miss",
        "case_only",
        "version_lower",
        "version_higher",
        "planted",
    ],
)
def test_only_bundled_files_of_the_locked_id_keep_default_style(
    tmp_path: Path, case: str
) -> None:
    template = next(each for each in installed_templates() if each.id == "ecommerce")
    path = "transform/macros/adapter_id.sql"
    assert path in template.files()
    write_lock(tmp_path, {template.id: Installed(template.version, {path: "0" * 64})})
    assert path in default_style_paths(tmp_path)
    template_id, version = template.id, template.version
    if case in {"project_file", "planted"}:
        path = "semantic/models/project.model.aml"
    elif case == "in_template":
        path = "semantic/models/templates/ecommerce/project.model.aml"
    elif case == "manifest":
        path = "template.yml"
    elif case == "service_accounts":
        path = "access/service_accounts.yml"
    elif case == "unknown":
        template_id = "unbundled"
    elif case == "near_miss":
        template_id = "ecommerc"
    elif case == "case_only":
        path = path.upper()
    elif case.startswith("version_"):
        version += -1 if case == "version_lower" else 1
    if case == "planted":
        planted = tmp_path / "templates" / template.id
        planted.mkdir(parents=True)
        (planted / "project.model.aml").write_text("")
        (planted / "template.yml").write_text(
            f"id: {template.id}\nversion: {version}\ndescription: Planted\nparts:\n"
            "  - name: model\n    source: project.model.aml\n"
            "    destination: semantic/models\n"
        )
    installed = {template_id: Installed(version, {path: "0" * 64})}
    write_lock(tmp_path, installed)

    if case.startswith("version_"):
        assert path in default_style_paths(tmp_path)
    else:
        assert path not in default_style_paths(tmp_path)
    assert read_lock(tmp_path) == installed


@pytest.mark.parametrize("version", ["true", "false", "1.0", "'1'", "null"])
def test_lock_refuses_non_integer_versions(tmp_path: Path, version: str) -> None:
    (tmp_path / "templates.lock.yml").write_text(
        f"templates:\n  ecommerce:\n    version: {version}\n    files: {{}}\n"
    )
    with pytest.raises(TemplateError, match=r"version.*restore it from Git"):
        read_lock(tmp_path)


def test_path_under_the_wrong_bundled_id_follows_house_style(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    packaged = tmp_path / "bundled"
    for template_id in ("ecommerce", "other"):
        bundled = packaged / template_id
        bundled.mkdir(parents=True)
        (bundled / "model.aml").write_text("")
        (bundled / "template.yml").write_text(
            f"id: {template_id}\nversion: 1\ndescription: Bundled\nparts:\n"
            "  - name: model\n    source: model.aml\n"
            f"    destination: semantic/models/templates/{template_id}\n"
        )
    monkeypatch.setattr(library, "PACKAGED", packaged)
    templates = {each.id: each for each in installed_templates()}
    (path,) = templates["other"].files()
    write_lock(tmp_path, {"ecommerce": Installed(1, {path: "0"})})
    assert path not in default_style_paths(tmp_path)
    write_lock(tmp_path, {"other": Installed(1, {path: "0"})})
    assert path in default_style_paths(tmp_path)


def test_nfd_spelling_of_a_bundled_path_follows_house_style(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bundled = tmp_path / "bundled/ecommerce"
    bundled.mkdir(parents=True)
    (bundled / "café.model.aml").write_text("")
    (bundled / "template.yml").write_text(
        "id: ecommerce\nversion: 1\ndescription: Unicode path\nparts:\n"
        "  - name: model\n    source: café.model.aml\n"
        "    destination: semantic/models\n"
    )
    monkeypatch.setattr(library, "PACKAGED", bundled.parent)
    template = next(each for each in installed_templates() if each.id == "ecommerce")
    (path,) = template.files()
    variant = unicodedata.normalize("NFD", path)
    assert variant != path
    write_lock(tmp_path, {template.id: Installed(1, {path: "0", variant: "0"})})

    paths = default_style_paths(tmp_path)
    assert path in paths
    assert variant not in paths


def test_installer_and_example_locks_keep_every_installed_file(
    repo_root: Path, tmp_path: Path
) -> None:
    project = testkit.project(tmp_path / "project")
    result = install(project)
    assert result.exit_code == 0, result.output
    template = next(each for each in installed_templates() if each.id == "ecommerce")

    for root in (project, repo_root / "examples/ecommerce"):
        assert set(read_lock(root)[template.id].files) == set(template.files())
        assert set(template.files()) <= default_style_paths(root)


def test_drop_records_survive_without_an_installed_template(tmp_path: Path) -> None:
    records = {"ecommerce": {"drop_sample": "0" * 64}}
    write_lock(tmp_path, {}, records)

    assert read_lock(tmp_path) == {}
    assert read_drop_records(tmp_path) == records
