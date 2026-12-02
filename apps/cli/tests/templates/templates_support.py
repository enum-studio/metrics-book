"""What the tests of mb templates share: a project made by mb init, the installer
run through the command a person runs, and a small template library."""

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner, Result

from metrics_book.cli import app
from metrics_book.templates import library
from metrics_book.templates.lock import LOCK_FILE

MANIFEST = """\
id: ecommerce
version: {version}
description: A small template.
{hub}parts:
  - name: sample_data
    source: sample_data/pkg
    destination: {destination}
{dbt}  - name: semantic
    phase: 3
"""
DBT_PART = """\
  - name: dbt_models
    source: transform/models
    destination: transform/models/templates/ecommerce
"""
EXCEPTIONS_PART = """\
  - name: evaluator_exceptions
    kind: evaluator_exceptions
    source: evaluator_exceptions.csv
    destination: transform/seeds/dbt_project_evaluator_exceptions.csv
"""
UTILS = ("dbt-labs/dbt_utils", "1.4.1")
UTILS_EDIT = "hub_package:dbt-labs/dbt_utils@1.4.1"
CONTRACT = "stg_orders_base__orders"
FILLER = "stg_orders_base__sample_ecommerce_orders"


def _hub_block(hub_packages: tuple[tuple[str, str], ...]) -> str:
    if not hub_packages:
        return ""
    entries = "".join(
        f"  - package: {package}\n    version: {version}\n"
        for package, version in hub_packages
    )
    return f"hub_packages:\n{entries}"


def install(project: Path, *extra: str, template: str = "ecommerce") -> Result:
    return run_templates("install", project, *extra, template=template)


def run_templates(
    command: str, project: Path, *extra: str, template: str = "ecommerce"
) -> Result:
    """`mb templates <command> <template> --project <project> <extra>`."""
    arguments = ["templates", command, template, "--project", str(project)]
    return CliRunner().invoke(app, [*arguments, *extra])


def lock_files(project: Path) -> dict[str, str]:
    """The files the lock lists for the e-commerce template, with their hashes."""
    lock = yaml.safe_load((project / LOCK_FILE).read_text())
    files: dict[str, str] = lock["templates"]["ecommerce"]["files"]
    return files


def lock_edits(project: Path, template: str = "ecommerce") -> list[str] | None:
    """The edits outside its files the lock records for template; None without."""
    lock = yaml.safe_load((project / LOCK_FILE).read_text())
    edits: list[str] | None = lock["templates"][template].get("edits")
    return edits


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def snapshot(root: Path) -> dict[str, bytes]:
    """Every file under root, outside .git, with its content."""
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in sorted(root.rglob("*"))
        if path.is_file() and ".git" not in path.relative_to(root).parts
    }


def small_library(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    files: dict[str, str],
    version: int = 1,
    destination: str = "pipelines/pkg",
    template_files: dict[str, str] | None = None,
    hub_packages: tuple[tuple[str, str], ...] = (),
    exception_rows: str | None = None,
) -> Path:
    """A library of one template with these files in sample_data/pkg, as mb's own.

    template_files are more files of the template by their path in it. With
    hub_packages, the template copies its transform/models into the project's own
    dbt project and lists these (package, version) pairs as the packages it needs.

    The working directory is outside any checkout of the core, so mb reads it
    the way an installed mb reads the library that ships in its wheel.

    With exception_rows (rows labelled ecommerce@<version>), the template also
    ships an evaluator_exceptions part with them under the seed's header.
    """
    packaged = tmp_path / "library"
    template = packaged / "ecommerce"
    if template.exists():
        shutil.rmtree(template)
    (template / "sample_data/pkg").mkdir(parents=True)
    (template / "template.yml").write_text(
        MANIFEST.format(
            version=version,
            destination=destination,
            dbt=(DBT_PART if hub_packages else "")
            + (EXCEPTIONS_PART if exception_rows is not None else ""),
            hub=_hub_block(hub_packages),
        )
    )
    written = {f"sample_data/pkg/{name}": text for name, text in files.items()}
    for relative, text in (written | (template_files or {})).items():
        path = template / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    if exception_rows is not None:
        header = "fct_name,column_name,id_to_exclude,comment,template\n"
        (template / "evaluator_exceptions.csv").write_text(header + exception_rows)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir(exist_ok=True)
    monkeypatch.setattr(library, "PACKAGED", packaged)
    monkeypatch.chdir(elsewhere)
    return template


def review_codegen(root: Path) -> None:
    from metrics_book.dbt_packages import pinned_lock

    declaration = yaml.safe_load((root / "transform/packages.yml").read_text())
    prior = yaml.safe_dump(
        {
            "packages": [
                {
                    "name": "codegen",
                    "git": "https://github.com/dbt-labs/dbt-codegen.git",
                    "revision": "52884e848200e4a1e637b30b011b3ee4bc8f5714",
                }
            ]
        }
    )
    (root / "transform/package-lock.yml").write_text(pinned_lock(declaration, prior))


def with_sample(library: Path) -> None:
    manifest = library / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document["parts"][0]["sample"] = True
    document["parts"] += [
        {
            "name": "sample_models",
            "source": "transform/sample_models",
            "destination": "transform/models/templates/ecommerce",
            "sample": True,
        },
        {
            "name": "core_models",
            "source": "transform/models",
            "destination": "transform/models/templates/ecommerce",
        },
    ]
    contract = "stg_orders_base__orders"
    filler = "stg_orders_base__sample_ecommerce_orders"
    document["sample_fills"] = {contract: filler}
    manifest.write_text(yaml.safe_dump(document, sort_keys=False))
    for folder, name in (("models", contract), ("sample_models", filler)):
        staging = library / f"transform/{folder}/orders_base/staging"
        staging.mkdir(parents=True)
        (staging / f"{name}.sql").write_text("select 1 as order_id\n")
        (staging / f"{name}.yml").write_text(f"version: 2\nmodels:\n  - name: {name}\n")


def sample_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import json

    from metrics_book.templates.drops import checked_objects
    from metrics_book.templates.library import load_template

    library = small_library(
        tmp_path, monkeypatch, {"__init__.py": "", "a.py": "a\n"}, hub_packages=(UTILS,)
    )
    with_sample(library)
    inventory = checked_objects(load_template(library))
    (library / "warehouse_objects.json").write_text(json.dumps(inventory))
    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    return root


def contract_library(library: Path) -> None:
    """The sample's contract and filler, shaped as the real template shapes them."""
    with_sample(library)
    manifest = library / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document["parts"].append(
        {
            "name": "macros",
            "source": "transform/macros",
            "destination": "transform/macros/templates/ecommerce",
        }
    )
    manifest.write_text(yaml.safe_dump(document, sort_keys=False))
    macros = library / "transform/macros"
    macros.mkdir(parents=True)
    shipped = (
        Path(__file__).resolve().parents[4] / "templates/ecommerce/transform/macros"
    )
    shutil.copyfile(shipped / "staging_contract.sql", macros / "staging_contract.sql")
    for folder, name, body, meta in (
        ("models", CONTRACT, "{{ staging_contract() }}\n", {"staging_contract": True}),
        ("sample_models", FILLER, "select cast('ord_1' as varchar) as order_id\n", {}),
    ):
        staging = library / f"transform/{folder}/orders_base/staging"
        (staging / f"{name}.sql").write_text(body)
        model = {
            "name": name,
            "description": "One order.",
            "config": {
                "materialized": "view",
                "contract": {"enforced": True},
                "meta": meta,
                "tags": ["template:ecommerce"],
            },
            "columns": [
                {
                    "name": "order_id",
                    "data_type": "varchar",
                    "description": "The order.",
                }
            ],
        }
        (staging / f"{name}.yml").write_text(
            yaml.safe_dump({"version": 2, "models": [model]}, sort_keys=False)
        )


def project_without_sample(root: Path) -> Path:
    testkit.project(root)
    installed = install(root)
    assert installed.exit_code == 0, installed.output
    removed = run_templates("remove", root, "--sample-only", "--keep-data")
    assert removed.exit_code == 0, removed.output
    return root


def add_awkward_source(root: Path) -> dict[str, list[str]]:
    fixture = Path(__file__).parent / "fixtures/awkward_source"
    shutil.copytree(fixture / "transform", root / "transform", dirs_exist_ok=True)
    fills: dict[str, list[str]] = {}
    for path in fixture.rglob("staging.yml"):
        for model in yaml.safe_load(path.read_text())["models"]:
            package, entity = model["name"].removeprefix("stg_").split("__")
            entity = (
                entity.split("_", 3)[-1]
                if package == "marketing_base"
                else entity.removeprefix("awkward_")
            )
            fills.setdefault(f"stg_{package}__{entity}", []).append(model["name"])
    adapters = root / "transform/macros/staging_adapters.sql"
    adapters.write_text(
        adapters.read_text().replace(
            "{% set fills = {",
            "{% set fills = {\n"
            + "\n".join(
                f'        "{key}": {json.dumps(value)},' for key, value in fills.items()
            ),
        )
    )
    subprocess.run([sys.executable, "-m", "sqlfmt", str(adapters)], check=True)
    return fills
