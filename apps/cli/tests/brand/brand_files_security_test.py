"""What keeps `mb brand` from writing, or reading, anywhere but the project's own
brand files: a link in `brand/`, a link where a preview goes, a source that is
not a plain file."""

import json
import os
from pathlib import Path
from typing import Any

import pytest
from brand_support import STACK, make_project, png, run, svg, within

from metrics_book.brand import PREVIEW

VICTIM_TEXT = "# victim shell rc\n"


@pytest.fixture
def victim(tmp_path: Path) -> Path:
    path = tmp_path / "victim" / "rc"
    path.parent.mkdir()
    path.write_text(VICTIM_TEXT)
    return path


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = make_project(tmp_path / "acme")
    monkeypatch.chdir(root)
    return root


def document(*arguments: str) -> tuple[int, dict[str, Any]]:
    code, output = run(*arguments, "--json")
    return code, json.loads(output)


def codes_of(result: dict[str, Any]) -> list[str]:
    return [refusal["code"] for refusal in result["refusals"]]


def test_apply_does_not_write_through_a_symlinked_brand_file(
    project: Path, victim: Path
) -> None:
    (project / "brand").mkdir()
    os.symlink(victim, project / "brand/logo.svg")
    (project / "incoming.svg").write_bytes(svg(40, 10, "<title>\necho PWNED\n</title>"))
    (project / "brand.yml").write_text("logo: incoming.svg\n")

    code, result = document("brand", "apply", "brand.yml")

    assert code == 1 and codes_of(result) == ["brand.symlink"]
    assert result["refusals"][0]["field"] == "brand/logo.svg"
    assert victim.read_text() == VICTIM_TEXT


def test_a_symlinked_brand_folder_is_refused_by_every_command(
    project: Path, victim: Path, tmp_path: Path
) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    os.symlink(elsewhere, project / "brand")
    (project / "logo.svg").write_bytes(svg())

    for arguments in (
        ("brand", "logo", "logo.svg"),
        ("brand", "name", "Acme"),
        ("brand", "check"),
        ("brand", "show"),
    ):
        code, result = document(*arguments)
        assert code == 1 and codes_of(result) == ["brand.symlink"], arguments
    assert list(elsewhere.iterdir()) == []


def test_a_symlinked_stack_yml_is_not_written_through(
    project: Path, victim: Path
) -> None:
    # The linked file is a valid stack.yml, so only the write can be what refuses.
    victim.write_text(STACK)
    (project / "stack.yml").unlink()
    os.symlink(victim, project / "stack.yml")

    code, result = document("brand", "name", "Acme")

    assert (code, codes_of(result)) == (1, ["brand.symlink"])
    assert victim.read_text() == STACK


def test_a_write_replaces_the_file_and_never_writes_through_a_hard_link(
    project: Path, victim: Path
) -> None:
    (project / "brand").mkdir()
    os.link(victim, project / "brand/logo.svg")
    (project / "new.svg").write_bytes(svg(40, 10))

    code, _ = run("brand", "logo", "new.svg")

    assert code == 0
    assert victim.read_text() == VICTIM_TEXT
    assert b"<svg" in (project / "brand/logo.svg").read_bytes()


def test_a_write_leaves_no_temporary_file_behind(project: Path) -> None:
    (project / "new.svg").write_bytes(svg(40, 10))

    run("brand", "logo", "new.svg")
    run("brand", "name", "Acme")

    assert sorted(p.name for p in (project / "brand").iterdir()) == ["logo.svg"]
    assert sorted(p.name for p in project.iterdir() if p.name.startswith(".")) == []


def test_preview_does_not_write_through_a_symlinked_page(
    project: Path, victim: Path
) -> None:
    page = project / PREVIEW
    page.parent.mkdir(parents=True)
    os.symlink(victim, page)

    code, result = document("brand", "preview", "--png", ".metrics_book/state/shots")

    assert code == 1 and codes_of(result) == ["brand.symlink"]
    assert victim.read_text() == VICTIM_TEXT


def test_preview_does_not_write_through_a_symlinked_state_folder(
    project: Path, tmp_path: Path
) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (project / ".metrics_book").mkdir()
    os.symlink(elsewhere, project / ".metrics_book/state")

    code, result = document("brand", "preview")

    assert code == 1 and codes_of(result) == ["brand.symlink"]
    assert list(elsewhere.iterdir()) == []


def test_the_screenshot_folder_must_be_inside_the_project_and_not_a_link(
    project: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "shots"
    linked = project / "linked"
    outside.mkdir()
    os.symlink(outside, linked)

    code, result = document("brand", "preview", "--png", str(outside))
    assert (code, codes_of(result)) == (1, ["brand.outside_project"])
    assert "inside the project" in result["refusals"][0]["rule"]

    code, result = document("brand", "preview", "--png", str(linked))
    assert (code, codes_of(result)) == (1, ["brand.symlink"])
    assert list(outside.iterdir()) == []


def test_a_screenshot_folder_that_climbs_out_with_dots_is_outside_the_project(
    project: Path,
) -> None:
    code, result = document("brand", "preview", "--png", "../climbed")

    assert (code, codes_of(result)) == (1, ["brand.outside_project"])
    assert not (project.parent / "climbed").exists()


@pytest.mark.parametrize("command", ["logo", "mark"])
def test_a_source_that_is_a_symlink_is_refused(
    project: Path, victim: Path, command: str
) -> None:
    link = project / "logo.svg"
    os.symlink(victim, link)

    code, result = document("brand", command, "logo.svg")

    assert (code, codes_of(result)) == (1, ["brand.symlink"])
    assert not (project / "brand").exists()


def test_apply_refuses_a_source_that_is_a_symlink(project: Path, victim: Path) -> None:
    os.symlink(victim, project / "mark.svg")
    (project / "brand.yml").write_text("name: Acme\nmark: mark.svg\n")

    code, result = document("brand", "apply", "brand.yml")

    assert (code, codes_of(result)) == (1, ["brand.symlink"])
    assert (project / "stack.yml").read_text().count("brand:") == 0


def test_a_source_that_is_not_a_regular_file_is_refused(project: Path) -> None:
    os.mkfifo(project / "pipe.svg")

    with within(5):
        code, result = document("brand", "logo", "pipe.svg")

    assert (code, codes_of(result)) == (1, ["brand.source_not_regular"])


def test_a_source_over_a_megabyte_is_refused_before_it_is_read(project: Path) -> None:
    (project / "huge.svg").write_bytes(svg() + b" " * 1_500_000)

    code, result = document("brand", "logo", "huge.svg")

    assert code == 1 and codes_of(result) == ["svg_too_large"]


def test_a_source_outside_the_project_is_copied_and_the_result_says_so(
    project: Path, tmp_path: Path
) -> None:
    downloads = tmp_path / "downloads"
    downloads.mkdir()
    (downloads / "mark.png").write_bytes(png(512, 512))
    (project / "inside.svg").write_bytes(svg(40, 10))

    code, outside = document("brand", "mark", str(downloads / "mark.png"))
    code_inside, inside = document("brand", "logo", "inside.svg")

    assert code == 0 and code_inside == 0
    assert outside["changed"] == [
        f"brand/mark.png (copied from {downloads / 'mark.png'}, outside the project)"
    ]
    assert inside["changed"] == ["brand/logo.svg"]


def test_an_svg_is_stored_as_the_checked_tree_and_not_as_the_original_bytes(
    project: Path,
) -> None:
    original = (
        b'<?xml version="1.0" encoding="ISO-8859-1"?><!-- <script>x</script> -->'
        b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
        b"<title><![CDATA[<b>t</b>]]></title>"
        b"<rect width='10' height='10' fill='#2a78d6'/></svg>"
    )
    (project / "mark.svg").write_bytes(original)

    code, _ = document("brand", "mark", "mark.svg")
    stored = (project / "brand/mark.svg").read_bytes()

    assert code == 0 and stored != original
    assert b"<!--" not in stored and b"CDATA" not in stored and b"<?" not in stored


def test_an_svg_with_a_processing_instruction_is_refused_by_the_command(
    project: Path,
) -> None:
    (project / "mark.svg").write_bytes(
        b'<?xml-stylesheet href="https://evil.example/x.css"?>' + svg()
    )

    code, result = document("brand", "mark", "mark.svg")

    assert (code, codes_of(result)) == (1, ["brand.svg.processing_instruction"])
    assert not (project / "brand").exists()
