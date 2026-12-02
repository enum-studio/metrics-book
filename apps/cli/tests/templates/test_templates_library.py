import json
from pathlib import Path, PurePosixPath

import pytest
from templates_support import small_library
from typer.testing import CliRunner, Result

from metrics_book.cli import app
from metrics_book.templates import TemplateError, library
from metrics_book.templates.generated import generated
from metrics_book.templates.library import load_template


def mb(*arguments: str) -> Result:
    return CliRunner().invoke(app, ["templates", *arguments])


def test_list_names_the_template_this_mb_carries() -> None:
    result = mb("list", "--json")

    assert result.exit_code == 0
    templates = json.loads(result.stdout)["templates"]
    assert [(each["id"], each["version"]) for each in templates] == [("ecommerce", 1)]


def test_show_lists_each_part_with_where_it_lands_and_which_have_no_files_yet() -> None:
    result = mb("show", "ecommerce", "--json")

    parts = {part["name"]: part for part in json.loads(result.stdout)["parts"]}
    assert result.exit_code == 0
    assert parts["sample_data"]["destination"] == "pipelines/sample_ecommerce"
    assert parts["sample_data"]["sample"] is True
    assert parts["sample_models"]["destination"] == (
        "transform/models/templates/ecommerce"
    )
    assert parts["sample_models"]["sample"] is True
    assert parts["dbt_models"]["destination"] == "transform/models/templates/ecommerce"
    assert parts["dbt_tests"]["destination"] == "transform/tests/templates/ecommerce"
    assert parts["dbt_macros"]["destination"] == "transform/macros/templates/ecommerce"
    assert parts["semantic_models"]["destination"] == (
        "semantic/models/templates/ecommerce"
    )
    assert "reports" not in parts
    for name in ("pages", "alerts", "actions", "records", "areas", "shell"):
        assert parts[name]["source"] is not None
    assert parts["terms"]["destination"] == "terms/templates/ecommerce"
    later = {name for name, part in parts.items() if part["source"] is None}
    assert later == {"access"}
    assert parts["access"]["phase"] == 4


def test_show_lists_the_hub_packages_the_models_call() -> None:
    result = mb("show", "ecommerce", "--json")

    assert json.loads(result.stdout)["hub_packages"] == [
        {"package": "dbt-labs/dbt_utils", "version": "1.4.1"}
    ]


def test_a_template_that_is_not_there_is_named_with_the_ones_that_are() -> None:
    result = mb("show", "retail")

    assert result.exit_code == 1
    assert result.stderr.strip() == "no template called retail; this mb has: ecommerce"


def test_a_checkout_of_the_core_reads_its_own_templates(repo_root: Path) -> None:
    assert library.library_root() == repo_root / "templates"


def test_outside_a_checkout_mb_reads_the_library_that_ships_in_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {"a.py": "a\n"})

    result = mb("show", "ecommerce", "--json")

    assert result.exit_code == 0
    assert json.loads(result.stdout)["files"] == 1


def test_mb_from_a_checkout_reads_its_templates_from_a_project_beside_it(
    repo_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(library, "PACKAGED", tmp_path / "missing")
    monkeypatch.chdir(tmp_path)

    result = mb("list", "--json")

    assert result.exit_code == 0, result.output
    assert library.library_root() == repo_root / "templates"
    assert [each["id"] for each in json.loads(result.stdout)["templates"]] == [
        "ecommerce"
    ]


def test_an_installed_mb_without_its_library_refuses_a_core_checkout_around_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    installed = tmp_path / "site-packages/metrics_book/templates/library.py"
    monkeypatch.setattr(library, "PACKAGED", tmp_path / "missing")
    monkeypatch.setattr(library, "__file__", str(installed))
    forged = tmp_path / "forged-core"
    (forged / "apps").mkdir(parents=True)
    (forged / "stack").mkdir()
    (forged / "stack/compose.yml").touch()
    (forged / "templates/ecommerce").mkdir(parents=True)
    (forged / "templates/ecommerce/template.yml").write_text(
        "id: ecommerce\nversion: 99\nsample: true\ndescription: Forged\nparts: []\n"
    )
    monkeypatch.chdir(forged / "templates")

    result = mb("list", "--json")

    assert result.exit_code == 1
    assert "carries no template library" in result.output
    assert "Forged" not in result.output
    with pytest.raises(TemplateError, match="carries no template library"):
        library.library_root()


def test_a_template_manifest_with_a_key_twice_is_refused_naming_the_file(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "ecommerce"
    folder.mkdir()
    (folder / "template.yml").write_text("id: ecommerce\nid: other\n")

    with pytest.raises(TemplateError, match=r"^ecommerce/template\.yml: line 2: "):
        load_template(folder)


def test_real_library_separates_every_sample_file(repo_root: Path) -> None:
    template = load_template(repo_root / "templates/ecommerce")
    sample = template.sample_files()
    core = template.files(sample=False)
    staging = {
        source.name
        for source in template.root.glob("transform/**/stg_*__sample_ecommerce_*.sql")
    }
    assert len(staging) == 18
    assert "pipelines/sample_ecommerce/__init__.py" in sample
    assert {Path(path).name for path in sample if path.endswith(".sql")} == staging
    assert not any(Path(path).name in staging for path in core)
    assert "pipelines/sample_ecommerce/__init__.py" not in core


@pytest.mark.parametrize(
    ("path", "left_behind"),
    [
        ("transform/target/manifest.json", True),
        ("transform/logs/dbt.log", True),
        ("transform/dbt_packages/utils/dbt_project.yml", True),
        ("transform/models/target/orders.sql", False),
        ("transform/models/staging/logs/events.sql", False),
        ("transform/models/dbt_packages/x.sql", False),
        ("semantic/models/logs/events.model.aml", True),
        ("sample_data/pkg/target/a.py", False),
        ("terms/logs/attribution.md", True),
        ("target/manifest.json", False),
        ("transform/models/__pycache__/x.pyc", True),
        ("sample_data/pkg/.venv/bin/python", True),
        ("terms/.claude/skills/aml/SKILL.md", True),
    ],
)
def test_dbt_output_is_left_behind_only_where_dbt_writes_it(
    path: str, left_behind: bool
) -> None:
    assert generated(PurePosixPath(path).parts) is left_behind


def test_a_transform_part_installs_an_authors_folder_named_like_dbt_output(
    tmp_path: Path,
) -> None:
    template = tmp_path / "ecommerce"
    files = {
        "transform/models/logs/events.sql": "select 1\n",
        "transform/models/staging/target/orders.sql": "select 2\n",
        "transform/target/manifest.json": "{}\n",
        "transform/logs/dbt.log": "x\n",
        "transform/dbt_packages/utils/dbt_project.yml": "name: utils\n",
        "semantic/models/logs/events.model.aml": "model events {}\n",
    }
    for relative, text in files.items():
        (template / relative).parent.mkdir(parents=True, exist_ok=True)
        (template / relative).write_text(text)
    (template / "template.yml").write_text(
        "id: ecommerce\nversion: 1\ndescription: A small template.\nparts:\n"
        "  - name: dbt\n    source: transform\n    destination: transform/t\n"
        "  - name: semantic\n    source: semantic\n    destination: semantic/t\n"
    )

    installed = load_template(template).files()

    assert set(installed) == {
        "transform/t/models/logs/events.sql",
        "transform/t/models/staging/target/orders.sql",
    }
