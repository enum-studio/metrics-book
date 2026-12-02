"""The project-owned id helper follows the fills file through removal."""

import json
from pathlib import Path

import pytest
import testkit
from templates_support import install, run_templates, snapshot

from metrics_book.templates.fills import FILLS, read_fills, render_fills
from metrics_book.templates.lock import file_digest, read_lock

ADAPTER_ID = "transform/macros/adapter_id.sql"


@pytest.mark.parametrize("own", [False, True])
def test_install_and_remove_track_the_project_id_helper(
    tmp_path: Path, own: bool
) -> None:
    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    helper = root / ADAPTER_ID
    assert helper.is_file()
    assert read_lock(root)["ecommerce"].files[ADAPTER_ID] == file_digest(
        ADAPTER_ID, helper.read_bytes()
    )
    assert not (root / "transform/macros/templates/ecommerce/adapter_id.sql").exists()
    helper.write_text(helper.read_text() + "{# changed #}\n")
    assert install(root, "--check").exit_code == 1
    helper.write_text(helper.read_text().removesuffix("{# changed #}\n"))
    assert install(root, "--check").exit_code == 0
    if own:
        fills = read_fills((root / FILLS).read_text())
        fills["stg_orders_base__orders"].append("stg_orders_base__own_orders")
        (root / FILLS).write_text(render_fills(fills))
    before = snapshot(root)
    preview = run_templates("remove", root, "--dry-run", "--json")
    assert preview.exit_code == 0, preview.output
    assert snapshot(root) == before
    document = json.loads(preview.stdout)
    assert document["kept_adapter_id_file"] == (ADAPTER_ID if own else None)
    assert (f"--- a/{ADAPTER_ID}\n" in document["diff"]) != own
    result = run_templates("remove", root)
    assert result.exit_code == 0, result.output
    assert helper.exists() == own
    assert ADAPTER_ID in result.stdout


def test_remove_only_the_sample_keeps_the_id_helper(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    before = (root / ADAPTER_ID).read_bytes()
    result = run_templates("remove", root, "--sample-only", "--json")
    assert result.exit_code == 0, result.output
    assert (root / ADAPTER_ID).read_bytes() == before
    assert json.loads(result.stdout)["kept_adapter_id_file"] == ADAPTER_ID


@pytest.mark.parametrize("missing", [False, True])
def test_remove_keeps_only_an_existing_edited_helper(
    tmp_path: Path, missing: bool
) -> None:
    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    fills = read_fills((root / FILLS).read_text())
    fills["stg_orders_base__orders"].append("stg_orders_base__own_orders")
    (root / FILLS).write_text(render_fills(fills))
    helper = root / ADAPTER_ID
    edited = helper.read_text() + "{# Own implementation #}\n"
    helper.write_text(edited)
    if missing:
        helper.unlink()
    result = run_templates("remove", root, "--json")
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["kept_adapter_id_file"] == (
        None if missing else ADAPTER_ID
    )
    if not missing:
        assert helper.read_text() == edited


def test_reinstall_refuses_a_retained_helper_with_a_useful_suggestion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import shutil

    from metrics_book.templates import library

    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    (root / FILLS).write_text((root / FILLS).read_text() + "{# Own text #}\n")
    assert run_templates("remove", root).exit_code == 0
    copied = tmp_path / "library"
    template = library.find_template("ecommerce")
    shutil.copytree(template.root, copied / "ecommerce")
    monkeypatch.setattr(library, "PACKAGED", copied)
    monkeypatch.chdir(tmp_path)
    helper = copied / "ecommerce/transform/project_macros/adapter_id.sql"
    helper.write_text(helper.read_text() + "{# New implementation #}\n")
    before = snapshot(root)
    result = install(root, "--json")
    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["suggestion"]
    assert "mb templates install ecommerce" in refusal["suggestion"]
    assert snapshot(root) == before
    saved = tmp_path / "saved_adapter_id.sql"
    (root / ADAPTER_ID).rename(saved)
    assert install(root).exit_code == 0
    assert saved.read_bytes() == before[ADAPTER_ID]
    assert (root / ADAPTER_ID).read_bytes() == helper.read_bytes()
