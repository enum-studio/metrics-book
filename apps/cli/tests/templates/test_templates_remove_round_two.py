import json
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from templates_support import run_templates, sample_project, snapshot

from metrics_book.templates.fills import FILLS, read_fills, render_fills
from metrics_book.templates.lock import LOCK_FILE, read_lock, write_lock


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    return sample_project(tmp_path, monkeypatch)


@pytest.mark.parametrize(
    "prefix",
    [
        '{# {% set fills = {"comment": ["keep"]} %} #}\n',
        '{% macro own_macro() %}{% set fills = {"own": ["keep"]} %}'
        "{{ return(fills) }}{% endmacro %}\n",
    ],
)
def test_removal_edits_only_the_real_staging_adapters(
    project: Path, prefix: str
) -> None:
    path = project / FILLS
    path.write_text(prefix + path.read_text())
    removed = run_templates("remove", project, "--sample-only")
    assert removed.exit_code == 0, removed.output
    assert "sample_ecommerce_orders" not in path.read_text()
    assert '"keep"' in path.read_text()
    assert read_fills(path.read_text()) == {}


@pytest.mark.parametrize("duplicate", ["assignment", "macro"])
def test_ambiguous_fills_refuse_with_a_count(project: Path, duplicate: str) -> None:
    path = project / FILLS
    original = path.read_text()
    text = (
        original + render_fills({})
        if duplicate == "macro"
        else original.replace(
            "{{ return(fills) }}", "{% set fills = {} %}\n{{ return(fills) }}"
        )
    )
    path.write_text(text)
    before = snapshot(project)
    result = run_templates("remove", project, "--sample-only", "--json")
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == FILLS
    assert refusal["value"] == 2
    assert "staging_adapters" in refusal["suggestion"]
    assert "set fills" in refusal["suggestion"]
    assert snapshot(project) == before
    path.write_text(original)
    assert run_templates("remove", project, "--sample-only").exit_code == 0


def test_not_installed_has_a_suggestion_that_passes(tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "project")
    result = run_templates("remove", project, "--json")
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == LOCK_FILE
    assert refusal["value"] == "ecommerce"
    assert refusal["suggestion"] == "mb templates install ecommerce"
    assert run_templates("install", project).exit_code == 0
    assert run_templates("remove", project).exit_code == 0


def test_malformed_fill_edit_has_a_measured_refusal(project: Path) -> None:
    entry = read_lock(project)["ecommerce"]
    write_lock(
        project, {"ecommerce": replace(entry, edits=(*entry.edits, "fill:broken"))}
    )
    before = snapshot(project)
    result = run_templates("remove", project, "--sample-only", "--json")
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == LOCK_FILE
    assert refusal["value"] == "fill:broken"
    assert "fill:<contract>=<filler>" in refusal["suggestion"]
    assert snapshot(project) == before
    write_lock(project, {"ecommerce": entry})
    assert run_templates("remove", project, "--sample-only").exit_code == 0


def test_schema_macro_refusal_can_keep_data(project: Path) -> None:
    relative = "transform/macros/generate_schema_name.sql"
    (project / relative).write_text(
        "{% macro generate_schema_name(custom_schema_name, node) %}"
        " changed {% endmacro %}\n"
    )
    result = run_templates("remove", project, "--sample-only", "--json")
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == relative
    assert len(refusal["value"]) == 64
    assert (
        refusal["suggestion"]
        == "mb templates remove ecommerce --sample-only --keep-data"
    )
    assert (
        run_templates("remove", project, "--sample-only", "--keep-data").exit_code == 0
    )


def test_invalid_list_suggestion_names_what_must_be_corrected(project: Path) -> None:
    path = project / "warehouse_drops.yml"
    path.write_text(
        "version: 1\ndrops:\n- id: bad\n  reason: review\n"
        "  schemas: [marts]\n  relations: []\n"
    )
    before = snapshot(project)
    result = run_templates("remove", project, "--sample-only", "--keep-data", "--json")
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert "--keep-data" not in refusal["suggestion"]
    assert "warehouse_drops.yml" in refusal["suggestion"]
    assert "raw_" in refusal["suggestion"]
    assert snapshot(project) == before
    path.write_text("version: 1\ndrops: []\n")
    assert (
        run_templates("remove", project, "--sample-only", "--keep-data").exit_code == 0
    )


def test_text_reports_removing_fills(project: Path) -> None:
    result = run_templates("remove", project, "--sample-only")
    assert result.exit_code == 0, result.output
    assert f"Restored {FILLS}" not in result.output
    assert f"Removed sample fills from {FILLS}" in result.output


def test_read_only_list_reports_the_project_file(project: Path) -> None:
    path = project / "warehouse_drops.yml"
    path.write_text("version: 1\ndrops: []\n")
    path.chmod(0o444)
    result = run_templates("remove", project, "--sample-only", "--json")
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == str(path)
