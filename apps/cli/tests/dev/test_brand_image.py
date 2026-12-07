import json
import re
from collections.abc import Callable, Mapping
from pathlib import Path

import pytest
import yaml
from dev_support import FakeExecutor, set_brand

from metrics_book.brand import BrandError
from metrics_book.brand.svg import clean_svg
from metrics_book.dev.brand_image import STAGE, stage_brand
from metrics_book.dev.images import build_images
from metrics_book.dev.workspace import locate
from metrics_book.output import codes
from metrics_book.palettes import ROLES
from metrics_book.palettes.render import stylesheet
from metrics_book.palettes.resolve import (
    CORE,
    PaletteError,
    resolve,
    resolve_project,
)

MARK = clean_svg(
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
    b'<rect width="10" height="10" fill="#2a78d6"/></svg>'
)
SERVED = {
    "brand.json",
    "palette.css",
    "look.css",
    "favicon.svg",
    "favicon.ico",
    "apple-touch-icon.png",
    "icon-192.png",
    "icon-512.png",
    "icon-maskable-512.png",
    "social.png",
    "logo.svg",
    "logo-dark.svg",
    "mark.svg",
    "mark-dark.svg",
}


def names(folder: Path) -> set[str]:
    return {file.name for file in folder.iterdir()}


def test_a_project_with_no_brand_is_baked_as_the_core_ships_it(acme: Path) -> None:
    folder = stage_brand(acme)

    assert folder == acme / STAGE
    assert names(folder) == SERVED
    document = json.loads((folder / "brand.json").read_text())
    assert document["name"] == "Metrics Book"
    assert document["paths"]["mark"] == "/brand/mark.svg"
    assert (folder / "palette.css").read_text() == stylesheet(resolve_project(acme)[1])


def test_brand_json_holds_the_settings_and_a_path_for_each_file(acme: Path) -> None:
    set_brand(
        acme,
        name="Acme Metrics",
        locale="da-DK",
        currency="DKK",
        sign_in_line="'Sign in with your Acme account.'",
        support="data-help@acme.example",
    )
    (acme / "brand").mkdir()
    (acme / "brand/mark.svg").write_bytes(MARK)

    folder = stage_brand(acme)

    document = json.loads((folder / "brand.json").read_text())
    assert {
        key: value
        for key, value in document.items()
        if key
        not in (
            "modes",
            "default_mode",
            "density",
            "material",
            "components",
            "font_files",
            "kit",
        )
    } | {"paths": None} == {
        "name": "Acme Metrics",
        "font": "inter",
        "locale": "da-DK",
        "currency": "DKK",
        "week_starts": "monday",
        "sign_in_line": "Sign in with your Acme account.",
        "support": "mailto:data-help@acme.example",
        "paths": None,
    }
    # Unset, the app draws solid, as it did before the look had a material.
    assert document["material"] == "solid"
    # The project gave a light mark only, so there is no dark one to name.
    assert "mark_dark" not in document["paths"]
    assert (folder / "mark.svg").read_bytes() == MARK
    for path in document["paths"].values():
        assert (folder / path.removeprefix("/brand/")).is_file()


def test_a_second_build_leaves_nothing_of_the_first(acme: Path) -> None:
    stage_brand(acme)
    (acme / STAGE / "evil.html").write_text("<script>1</script>")

    assert names(stage_brand(acme)) == SERVED


@pytest.mark.parametrize(
    ("prepare", "expected"),
    [
        (
            lambda project: set_brand(project, currency="DKR", name="x" * 41),
            {codes.CURRENCY_UNKNOWN, codes.NAME_LENGTH},
        ),
        (
            lambda project: (
                (project / "brand").mkdir(),
                (project / "brand/mark.svg").write_bytes(MARK + b" " * 2**20),
            ),
            {codes.SVG_TOO_LARGE},
        ),
        (
            lambda project: (
                (project / "brand").mkdir(),
                (project / "brand/logo.png").write_bytes(b"not a png"),
            ),
            {codes.PNG_INVALID},
        ),
    ],
    ids=["settings", "oversized file", "wrong type"],
)
def test_a_bad_brand_stops_the_build_before_any_image(
    acme: Path,
    executor: FakeExecutor,
    prepare: Callable[[Path], object],
    expected: set[str],
) -> None:
    prepare(acme)

    with pytest.raises(BrandError) as refused:
        build_images(locate(acme), executor)

    assert {refusal.code for refusal in refused.value.refusals} >= expected
    assert executor.runs() == []


def test_only_the_api_image_gets_the_baked_brand(
    acme: Path, executor: FakeExecutor
) -> None:
    build_images(locate(acme), executor)

    contexts = [
        [a for a in call.argv if a.startswith("brand=")] for call in executor.runs()
    ]
    # The jobs image builds first; the api image bakes its model_domains.json.
    assert contexts == [[], [f"brand={acme.resolve() / STAGE}"], [], []]


def test_the_api_dockerfile_copies_the_brand_from_the_named_context(
    repo_root: Path,
) -> None:
    text = (repo_root / "stack/project/api.Dockerfile").read_text()

    assert re.search(
        r"^COPY --from=brand --chmod=u=rwX,go=rX / /project/brand/$", text, re.M
    )


# A palette whose dark roles differ from Harbor's, so the test sees which are served.
OWN_DARK = 'extends: harbor\ndark:\n  accent: "#3fb68b"\n'
DARK_LOGO = clean_svg(
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 10">'
    b'<rect width="40" height="10" fill="#1a1d21"/></svg>'
)


def rule(selector: str, colours: Mapping[str, str], indent: str = "") -> list[str]:
    """One rule as palette.css writes it, made here, not by the renderer."""
    lines = [f"{indent}  --mb-{role}: {colours[role]};" for role in ROLES]
    return [f"{indent}{selector} {{", *lines, f"{indent}}}"]


def with_look(project: Path, palette: str, modes: str, rail: str) -> None:
    (project / "palettes").mkdir(exist_ok=True)
    (project / "palettes/acme.yml").write_text(palette)
    with (project / "stack.yml").open("a") as stack:
        stack.write("palette: acme\n")
    set_brand(project, modes=modes, components=f"{{rail: {{style: {rail}}}}}")


def test_a_dark_rail_under_light_only_keeps_the_dark_roles_under_dark(
    acme: Path,
) -> None:
    with_look(acme, OWN_DARK, "[light]", "dark")
    palette = resolve("acme", acme)

    folder = stage_brand(acme)

    # The app stays light: :root is light, nothing follows the system into dark, and
    # the rail's .dark holds the palette's own dark roles.
    expected = rule(":root", palette["light"]) + rule(".dark", palette["dark"])
    assert (folder / "palette.css").read_text() == "\n".join(expected) + "\n"
    assert palette["dark"]["accent"] == "#3fb68b"
    document = json.loads((folder / "brand.json").read_text())
    assert document["modes"] == ["light"]
    assert document["default_mode"] == "light"


@pytest.mark.parametrize(
    ("modes", "rail"),
    [("[light]", "light"), ("[light, dark]", "light"), ("[light, dark]", "dark")],
)
def test_palette_css_is_unchanged_without_a_dark_rail_under_light_only(
    acme: Path, modes: str, rail: str
) -> None:
    with_look(acme, OWN_DARK, modes, rail)
    palette = resolve("acme", acme)
    both = rule(":root", palette["light"]) + rule(".dark", palette["dark"])
    system = rule(":root:not([data-theme])", palette["dark"], "  ")
    expected = {
        "[light]": rule(":root", palette["light"]),
        "[light, dark]": [
            *both,
            "@media (prefers-color-scheme: dark) {",
            *system,
            "}",
        ],
    }[modes]

    folder = stage_brand(acme)

    assert (folder / "palette.css").read_text() == "\n".join(expected) + "\n"


def test_a_dark_rail_under_light_only_needs_the_palettes_dark_roles(
    acme: Path,
) -> None:
    harbor = yaml.safe_load((CORE / "harbor.yml").read_text())
    light_only = yaml.safe_dump({"light": harbor["light"]})
    with_look(acme, light_only, "[light]", "light")
    stage_brand(acme)
    (acme / "stack.yml").write_text(
        (acme / "stack.yml").read_text().replace("style: light", "style: dark")
    )

    with pytest.raises(PaletteError) as refused:
        stage_brand(acme)

    assert refused.value.refusal.code == codes.PALETTE_ROLE_MISSING
    assert refused.value.refusal.field.startswith("dark.")


@pytest.mark.parametrize("rail", ["light", "dark"])
def test_a_dark_rail_under_light_only_is_held_to_the_dark_rules(
    acme: Path, rail: str
) -> None:
    with_look(acme, 'extends: harbor\ndark:\n  ink-muted: "#3a3f46"\n', "[light]", rail)
    (acme / "brand").mkdir()
    # Drawn for the light surface, and copied as the dark one: unreadable on dark.
    (acme / "brand/logo.svg").write_bytes(DARK_LOGO)
    (acme / "brand/logo-dark.svg").write_bytes(DARK_LOGO)

    if rail == "light":
        stage_brand(acme)
        return
    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    fields = {refusal.field for refusal in refused.value.refusals}
    assert "dark.ink-muted" in fields
    assert "brand/logo-dark.svg (dark)" in fields
