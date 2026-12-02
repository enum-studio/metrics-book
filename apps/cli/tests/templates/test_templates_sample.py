import json
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from templates_support import (
    install,
    lock_edits,
    small_library,
    snapshot,
    with_sample,
)
from typer.testing import Result

from metrics_book.templates import TemplateError
from metrics_book.templates.library import load_template
from metrics_book.templates.lock import (
    LOCK_FILE,
    Installed,
    lock_text,
    read_lock,
    write_lock,
)

FILLS = "transform/macros/staging_adapters.sql"
CONTRACT = "stg_orders_base__orders"
FILLER = "stg_orders_base__sample_ecommerce_orders"
EDIT = f"fill:{CONTRACT}={FILLER}"


@pytest.fixture
def sample(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    library = small_library(tmp_path, monkeypatch, {"a.py": "a\n"})
    with_sample(library)
    return testkit.project(tmp_path / "project"), library


def test_install_writes_fills_and_owned_edit(sample: tuple[Path, Path]) -> None:
    project, _ = sample
    result = install(project, "--json")
    assert result.exit_code == 0, result.output
    assert FILLER in (project / FILLS).read_text()
    assert lock_edits(project) == [EDIT]
    assert FILLS in json.loads(result.stdout)["project_files"]
    before = snapshot(project)
    assert install(project, "--json").exit_code == 0
    assert snapshot(project) == before
    assert json.loads(install(project, "--json").stdout)["changed"] == []


def test_parts_and_overlap(sample: tuple[Path, Path]) -> None:
    _, library = sample
    template = load_template(library)
    core, samples = template.files(sample=False), template.sample_files()
    assert "pipelines/pkg/a.py" in samples
    assert any(FILLER in path for path in samples)
    assert any(CONTRACT + ".sql" in path for path in core)
    assert core.keys().isdisjoint(samples)
    assert template.files() == core | samples
    duplicate = replace(template.parts[0], name="core_copy", sample=False)
    with pytest.raises(TemplateError, match=r"sample_data.*core_copy"):
        replace(template, parts=(*template.parts, duplicate)).files(sample=False)


@pytest.mark.parametrize("removed", [False, True])
def test_lock_round_trip(tmp_path: Path, removed: bool) -> None:
    text = lock_text({"ecommerce": Installed(1, {}, sample_removed=removed)})
    assert ("sample_removed" in text) == removed
    (tmp_path / LOCK_FILE).write_text(text)
    assert lock_text(read_lock(tmp_path)) == text


@pytest.mark.parametrize("identical", [False, True])
def test_persons_line_survives_without_ownership(
    sample: tuple[Path, Path], identical: bool
) -> None:
    from metrics_book.templates.fills import read_fills, render_fills

    project, _ = sample
    own = {CONTRACT: [FILLER if identical else "stg_orders_base__own_orders"]}
    path = project / FILLS
    path.write_text(render_fills(own))
    assert install(project).exit_code == 0
    assert set(read_fills(path.read_text())[CONTRACT]) == set(own[CONTRACT] + [FILLER])
    assert (EDIT in (lock_edits(project) or [])) != identical
    text = "{# Own comment #}\n" + path.read_text()
    path.write_text(text)
    assert install(project).exit_code == 0
    assert path.read_text() == text


@pytest.mark.parametrize(
    "text",
    [
        "not a fills dictionary",
        "{% set fills = dynamic %}",
        "{% set fills = {'orders': 'model'} %}",
    ],
)
def test_unreadable_is_atomic(sample: tuple[Path, Path], text: str) -> None:
    project, _ = sample
    (project / FILLS).write_text(text)
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "template.fills_unreadable"
    assert refusal["field"] == FILLS
    assert refusal["rule"] and "set fills" in refusal["suggestion"]
    assert snapshot(project) == before


def test_removed_sample_stays_out(sample: tuple[Path, Path]) -> None:
    project, library = sample
    write_lock(project, {"ecommerce": Installed(1, {}, sample_removed=True)})
    result = install(project)
    assert result.exit_code == 0, result.output
    assert all(
        not (project / path).exists() for path in load_template(library).sample_files()
    )
    assert FILLER not in (project / FILLS).read_text()
    assert install(project, "--check").exit_code == 0
    assert read_lock(project)["ecommerce"].sample_removed


def test_older_lock_moves_forward(sample: tuple[Path, Path]) -> None:
    project, _ = sample
    assert install(project).exit_code == 0
    locked = read_lock(project)["ecommerce"]
    write_lock(project, {"ecommerce": replace(locked, edits=())})
    (project / FILLS).unlink()
    result = install(project, "--json")
    assert json.loads(result.stdout)["written"] == []
    assert lock_edits(project) == [EDIT]


def test_dry_run_and_no_fills(sample: tuple[Path, Path]) -> None:
    project, library = sample
    before = snapshot(project)
    result = install(project, "--dry-run", "--json")
    assert result.exit_code == 0, result.output
    assert FILLS in json.loads(result.stdout)["diff"]
    assert snapshot(project) == before
    manifest = library / "template.yml"
    manifest.write_text(manifest.read_text().split("sample_fills:")[0])
    assert install(project).exit_code == 0
    assert not (project / FILLS).exists()


def test_fills_operations_and_format() -> None:
    from sqlfmt.api import format_string
    from sqlfmt.mode import Mode

    from metrics_book.templates.fills import (
        add_fills,
        drop_fills,
        read_fills,
        render_fills,
    )

    fills = {"z": ["b", "a"], "a": ["c"]}
    text = render_fills(fills)
    assert format_string(text, Mode()) == text
    assert read_fills(text) == {"a": ["c"], "z": ["a", "b"]}
    sample_text = render_fills({CONTRACT: [FILLER]})
    assert format_string(sample_text, Mode()) == sample_text
    long_text = render_fills({CONTRACT: [FILLER, "stg_orders_base__own_orders"]})
    assert format_string(long_text, Mode()) == long_text
    assert drop_fills(add_fills({}, fills), fills) == {}
    assert "{}" in render_fills({})


def test_empty_fills_are_sqlfmt_stable() -> None:
    from sqlfmt.api import format_string
    from sqlfmt.mode import Mode

    from metrics_book.templates.fills import render_fills

    text = render_fills({})
    assert format_string(text, Mode(line_length=88)) == text


def test_install_preserves_text_outside_fills_literal(
    sample: tuple[Path, Path],
) -> None:
    from metrics_book.templates.fills import read_fills

    project, _ = sample
    prefix = (
        "{# Keep this explanation. #}\n{% macro staging_adapters() %}\n{% set fills = "
    )
    suffix = (
        " %}\n{{ return(fills) }}\n{% endmacro %}\n"
        "{% macro own_macro() %}select 1{% endmacro %}\n"
    )
    path = project / FILLS
    path.write_text(prefix + '{"own_contract": ["own_filler"]}' + suffix)
    result = install(project)
    assert result.exit_code == 0, result.output
    assert "{# Keep this explanation. #}" in path.read_text()
    assert "{%macroown_macro()%}select1{%endmacro%}" in "".join(
        path.read_text().split()
    )
    assert read_fills(path.read_text()) == {
        "own_contract": ["own_filler"],
        CONTRACT: [FILLER],
    }


def test_unsorted_fills_do_not_rewrite_the_file(sample: tuple[Path, Path]) -> None:
    project, _ = sample
    assert install(project).exit_code == 0
    path = project / FILLS
    text = path.read_text().replace(
        f'"{CONTRACT}":', '"own_contract": ["z", "a"],\n        ' + f'"{CONTRACT}":'
    )
    path.write_text(text)
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["changed"] == []
    assert snapshot(project) == before


def test_unhashable_fills_refuse_as_json(sample: tuple[Path, Path]) -> None:
    project, _ = sample
    (project / FILLS).write_text("{% set fills = {[]: 1} %}")
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "template.fills_unreadable"
    assert snapshot(project) == before


@pytest.mark.parametrize(
    ("literal", "found"),
    [("{} ~ {}", "SyntaxError"), ("[]", "list"), ('{"orders": "model"}', "str")],
)
def test_fills_refusal_measures_the_failure(
    sample: tuple[Path, Path], literal: str, found: str
) -> None:
    project, _ = sample
    (project / FILLS).write_text(
        "{% macro staging_adapters() %}{% set fills = " + literal + " %}{% endmacro %}"
    )
    result = install(project, "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "template.fills_unreadable"
    assert refusal["field"] == FILLS
    assert found in refusal["value"]
    assert found in refusal["rule"]
    assert "set fills" in refusal["suggestion"]


def test_fills_parent_file_refuses_before_writing(sample: tuple[Path, Path]) -> None:
    import shutil

    project, _ = sample
    macros = project / "transform/macros"
    shutil.rmtree(macros)
    macros.write_text("A file blocks the macros folder.\n")
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 1
    assert snapshot(project) == before
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == FILLS
    assert "not a directory" in refusal["rule"]


def test_upgrade_removes_fills_no_longer_declared(sample: tuple[Path, Path]) -> None:
    import yaml

    from metrics_book.templates.fills import read_fills

    project, library = sample
    assert install(project).exit_code == 0
    manifest = library / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document.pop("sample_fills")
    document["version"] = 2
    manifest.write_text(yaml.safe_dump(document))
    result = install(project)
    assert result.exit_code == 0, result.output
    assert read_fills((project / FILLS).read_text()) == {}
    assert EDIT not in (lock_edits(project) or [])


@pytest.mark.parametrize(
    "edit", ["fill:broken", "fill:=model", "fill:contract=", "fill:a=b=c"]
)
def test_malformed_fill_edits_are_refused(edit: str) -> None:
    from metrics_book.output.refusal import RefusalError
    from metrics_book.templates.lock import fills_of

    with pytest.raises(RefusalError, match=r"templates\.lock\.yml") as error:
        fills_of([edit])
    (refusal,) = error.value.refusals
    assert refusal.field == LOCK_FILE
    assert refusal.value == edit
    assert refusal.suggestion


@pytest.mark.parametrize(
    "before,after", [(False, False), (True, True), (True, False), (False, True)]
)
@pytest.mark.parametrize("personal_text", [False, True])
def test_all_fills_transitions_pass_sqlfmt_check(
    tmp_path: Path, before: bool, after: bool, personal_text: bool
) -> None:
    import subprocess

    from metrics_book.checks.tools import SQLFMT, words
    from metrics_book.templates.fills import read_fills, render_fills, replace_fills

    original = {CONTRACT: [FILLER]} if before else {}
    desired = {CONTRACT: [FILLER]} if after else {}
    text = render_fills(original)
    comment = "{# Keep my explanation. #}\n"
    macro = "{% macro own_macro() %} select 1 {% endmacro %}\n"
    if personal_text:
        text = comment + text + macro
    result = replace_fills(text, desired)
    path = tmp_path / "staging_adapters.sql"
    path.write_text(result)
    checked = subprocess.run(
        [*words(SQLFMT), "--check", str(path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert checked.returncode == 0, checked.stdout + checked.stderr
    assert read_fills(result) == desired
    if personal_text:
        assert comment in result
        assert macro.strip() in result


@pytest.mark.parametrize("losing", [False, True])
def test_install_fills_transitions_pass_project_fmt(
    sample: tuple[Path, Path],
    losing: bool,
    mb_with_containers: Callable[..., Result],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess

    import yaml

    from metrics_book.templates.fills import render_fills

    project, library = sample
    if losing:
        assert install(project).exit_code == 0
        manifest = library / "template.yml"
        document = yaml.safe_load(manifest.read_text())
        document.pop("sample_fills")
        manifest.write_text(yaml.safe_dump(document))
    else:
        (project / FILLS).write_text(render_fills({}))
    result = install(project)
    assert result.exit_code == 0, result.output
    subprocess.run(["git", "init", "--quiet", str(project)], check=True)
    monkeypatch.chdir(project)
    checked = mb_with_containers("fmt", "--check")
    assert checked.exit_code == 0, checked.output
    assert "sqlfmt" in checked.stdout


def test_unformattable_fills_file_refuses_before_install(
    sample: tuple[Path, Path],
) -> None:
    from metrics_book.templates.fills import render_fills

    project, _ = sample
    (project / FILLS).write_text(render_fills({}) + "select )\n")
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 1
    assert snapshot(project) == before
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "template.fills_unreadable"
    assert "sqlfmt" in refusal["rule"]


def test_older_lock_adopts_existing_fills(sample: tuple[Path, Path]) -> None:
    project, _ = sample
    assert install(project).exit_code == 0
    locked = read_lock(project)["ecommerce"]
    write_lock(project, {"ecommerce": replace(locked, edits=())})
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 0, result.output
    assert lock_edits(project) == [EDIT]
    assert snapshot(project) | {LOCK_FILE: before[LOCK_FILE]} == before
