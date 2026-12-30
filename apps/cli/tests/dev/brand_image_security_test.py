"""What mb build refuses before it bakes a brand into the api image: a support link
that would mislead a reader, a link where a folder belongs, and a stage it cannot
clear. A brand reaches a public path, so these hold under rule 13."""

import hashlib
import json
import re
import subprocess
from pathlib import Path

import pytest
from dev_support import set_brand
from typer.testing import CliRunner

from metrics_book.brand import BrandError
from metrics_book.cli import app
from metrics_book.dev import brand_image
from metrics_book.dev.brand_image import STAGE, stage_brand
from metrics_book.output import codes
from metrics_book.palettes.brand_sidebar import derive, tint
from metrics_book.palettes.render import stylesheet
from metrics_book.palettes.resolve import PaletteError, resolve_project

PLANTED = "body { display: none; }\n"


@pytest.mark.parametrize("mode", ["light", "dark"])
def test_build_refuses_ink_equal_to_page_even_with_palettes_off(
    acme: Path, monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    base, palette = resolve_project(acme)
    ink = palette[mode]["ink"]
    (acme / "palettes").mkdir(exist_ok=True)
    (acme / "palettes/hostile.yml").write_text(
        f'extends: {base}\n{mode}:\n  page: "{ink}"\n'
    )
    stack = acme / "stack.yml"
    stack.write_text(
        stack.read_text().replace("off: []", "off: [palettes]") + "palette: hostile\n"
    )
    subprocess.run(["git", "init", "--quiet"], cwd=acme, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Initialize",
        ],
        cwd=acme,
        check=True,
    )
    monkeypatch.chdir(acme)
    # Validation must finish before Docker needs to be reachable.
    monkeypatch.setenv("DOCKER_HOST", f"unix://{acme}/absent.sock")
    checked = CliRunner().invoke(app, ["brand", "check", "--json"])
    built = CliRunner().invoke(app, ["build", "--json"])
    assert built.exit_code == checked.exit_code == 1
    refusals = json.loads(built.stdout)["refusals"]
    assert refusals == json.loads(checked.stdout)["refusals"]
    assert refusals[0]["code"] == codes.PALETTE_CONTRAST_TEXT
    assert refusals[0]["field"] == f"{mode}.ink"
    assert refusals[0]["value"] == 1
    assert refusals[0]["suggestion"]
    assert not (acme / STAGE).exists()


@pytest.mark.parametrize(
    ("support", "suggestion"),
    [
        ("http://intranet.acme.example/help", "https://intranet.acme.example/help"),
        ("ftp://intranet.acme.example/help", None),
        ("javascript:alert(1)", None),
        # A mail header, and a host the reader does not see.
        ("help@acme.example?bcc=spy%40evil.example", None),
        ("https://metrics.acme.example@evil.example/help", None),
        ("a%0D%0ABcc%3Ax@evil.example", None),
    ],
)
def test_a_support_link_that_would_mislead_is_refused_with_the_field_and_a_fix(
    acme: Path, support: str, suggestion: str | None
) -> None:
    set_brand(acme, support=f"'{support}'")

    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    [refusal] = refused.value.refusals
    assert refusal.code == codes.SUPPORT_INVALID
    assert refusal.field == "brand.support"
    assert refusal.value == support
    assert refusal.suggestion == suggestion
    assert not (acme / STAGE).exists()


def test_a_link_in_the_stage_path_is_refused_and_nothing_is_written_through_it(
    acme: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (outside / "keep.txt").write_text("not the stage's")
    (acme / STAGE).parent.mkdir(parents=True, exist_ok=True)
    (acme / STAGE).symlink_to(outside)

    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    assert refused.value.refusals[0].code == codes.SYMLINK
    assert [file.name for file in outside.iterdir()] == ["keep.txt"]


def test_a_linked_folder_above_the_stage_is_refused_too(
    acme: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    (acme / ".metrics_book").mkdir(exist_ok=True)
    (acme / ".metrics_book/state").symlink_to(outside)

    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    assert refused.value.refusals[0].code == codes.SYMLINK
    assert list(outside.iterdir()) == []


def test_a_linked_brand_folder_is_refused_before_anything_is_staged(
    acme: Path, tmp_path: Path
) -> None:
    (tmp_path / "theirs").mkdir()
    (acme / "brand").symlink_to(tmp_path / "theirs")

    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    assert refused.value.refusals[0].code == codes.SYMLINK
    assert not (acme / STAGE).exists()


def test_the_projects_styles_are_staged_as_the_check_read_them(acme: Path) -> None:
    folder = stage_brand(acme)
    assert not (folder / "project.css").exists()
    assert "styles" not in json.loads((folder / "brand.json").read_text())

    (acme / "styles.css").write_text("/* ours */ .panel { gap: var(--mb-space-2); }\n")
    folder = stage_brand(acme)
    written = (folder / "project.css").read_bytes()
    # Written again inside the core's scope: a page's own part, never a sealed one.
    assert b"@scope ([data-mb-page]) to ([data-mb-sealed]) {\n" in written
    assert (
        b".own-panel:where(:scope, :scope *) { gap: var(--mb-space-2); }\n" in written
    )
    assert b"ours" not in written
    digest = hashlib.sha256(written).hexdigest()
    assert json.loads((folder / "brand.json").read_text())["styles"] == {
        "url": f"/brand/project.css?v={digest[:16]}",
        "digest": digest,
    }

    (acme / "styles.css").write_text(".panel { display: none; }\n")
    with pytest.raises(BrandError) as refused:
        stage_brand(acme)
    assert refused.value.refusals[0].code == codes.STYLES_HIDES


@pytest.mark.parametrize("components", [None, "{rail: {style: light}}"])
def test_a_stylesheet_planted_in_the_brand_folder_is_ignored(
    acme: Path, components: str | None
) -> None:
    (acme / "brand").mkdir(exist_ok=True)
    (acme / "brand/palette.css").write_text(PLANTED)
    (acme / "brand/access.css").write_text(PLANTED)
    (acme / "brand/look.css").write_text("button.primary { opacity: 0; }\n")
    (acme / "brand/project.css").write_text(PLANTED)
    (acme / "brand/app.css").write_text(PLANTED)
    if components:
        set_brand(acme, components=components)

    folder = stage_brand(acme)

    palette = resolve_project(acme)[1]
    # By default the sidebar's colours are the core's own, made from the palette.
    bright = palette["dark"]["accent"]
    derived = {mode: derive(mode, palette[mode]["accent"], bright) for mode in palette}
    expected = (
        stylesheet(palette)
        if components
        else stylesheet(palette, derived=derived, tint=tint(palette["light"]))
    )
    assert (folder / "palette.css").read_text() == expected
    assert not (folder / "access.css").exists()
    assert not (folder / "project.css").exists()
    assert PLANTED not in (folder / "app.css").read_text()
    look = (folder / "look.css").read_text()
    assert "opacity" not in look
    # The sign-in, consent and device pages load it: root tokens and font faces
    # only, so it can change no selector's rule and fetch nothing but brand fonts.
    # Every rule's selector: whatever stands before a brace, wherever on its line.
    assert {found.strip() for found in re.findall(r"([^{};]+)\{", look)} <= {
        ":root",
        "@font-face",
    }
    assert all(
        source.startswith("/brand/fonts/")
        for source in re.findall(r'url\("([^"]*)"\)', look)
    )


@pytest.mark.parametrize(
    "line",
    [
        'ink: "#000000; } body { display: none; } :root { --x: #000000"',
        'ink: "#000000;"',
        'ink: "url(https://evil.example/x.png)"',
        'ink: "var(--mb-page)"',
        'ink: "expression(alert(1))"',
        'ink: "red"',
        'ink: "#000000\\n"',
        '"ink; } body { display: none; } :root { --x": "#000000"',
    ],
)
def test_a_palette_with_anything_but_a_colour_of_a_role_stops_the_build(
    acme: Path, line: str
) -> None:
    (acme / "palettes").mkdir(exist_ok=True)
    (acme / "palettes/hostile.yml").write_text(f"extends: bottle\nlight:\n  {line}\n")
    with (acme / "stack.yml").open("a") as stack:
        stack.write("palette: hostile\n")

    with pytest.raises(PaletteError):
        stage_brand(acme)

    assert not (acme / STAGE).exists()


def test_a_stage_that_cannot_be_cleared_stops_the_build_and_keeps_its_files(
    acme: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stage_brand(acme)
    stale = acme / STAGE / "brand.json"
    stale.write_text("stale")

    def refuse(path: Path) -> None:
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(brand_image.shutil, "rmtree", refuse)

    with pytest.raises(PermissionError):
        stage_brand(acme)

    # Nothing of the new brand was written over the old one.
    assert stale.read_text() == "stale"
