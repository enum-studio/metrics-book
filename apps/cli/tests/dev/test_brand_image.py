import json
import re
from collections.abc import Callable, Mapping
from pathlib import Path

import pytest
import yaml
from dev_support import FakeExecutor, set_brand

from metrics_book.brand import BrandError
from metrics_book.brand.edit import load, rail
from metrics_book.brand.svg import clean_svg
from metrics_book.dev.brand_image import STAGE, stage_brand
from metrics_book.dev.images import build_images
from metrics_book.dev.workspace import locate
from metrics_book.output import codes
from metrics_book.palettes import GRADIENT_ROLES, ROLES, TONE_ROLES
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
    "app.css",
    # The vendored files of the pinned faces the look draws.
    "fonts",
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
    sidebar = rail(load(acme))
    assert sidebar.style == document["components"]["rail"]["style"] == "dark"
    assert (folder / "palette.css").read_text() == stylesheet(
        resolve_project(acme)[1], derived=sidebar.derived, tint=sidebar.tint
    )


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
            "own_logo",
            "statement_footer",
            "own_logo_light",
            "own_logo_dark",
        )
    } | {"paths": None} == {
        "name": "Acme Metrics",
        "font": "inter",
        "locale": "da-DK",
        "currency": "DKK",
        "week_starts": "monday",
        "time_zone": "UTC",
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


def test_brand_json_says_whether_the_logo_is_the_projects_own(acme: Path) -> None:
    document = json.loads((stage_brand(acme) / "brand.json").read_text())
    # The core's logo is named in paths either way: the flag tells them apart.
    assert document["own_logo"] is False
    assert document["own_logo_light"] is False
    assert document["own_logo_dark"] is False
    assert document["paths"]["logo"] == "/brand/logo.svg"

    (acme / "brand").mkdir()
    (acme / "brand/logo.svg").write_bytes(MARK)
    document = json.loads((stage_brand(acme) / "brand.json").read_text())
    assert document["own_logo"] is True
    assert document["own_logo_light"] is True
    assert document["own_logo_dark"] is False

    # The dark logo is the project's own too: the sign-in panel draws it.
    (acme / "brand/logo-dark.svg").write_bytes(MARK)
    document = json.loads((stage_brand(acme) / "brand.json").read_text())
    assert document["own_logo"] is True
    assert document["paths"]["logo_dark"] == "/brand/logo-dark.svg"
    assert document["own_logo_dark"] is True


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
    """One rule as palette.css writes it, made here, not by the renderer: the
    roles, then the gradient's two ends, which the app draws too, and the tones."""
    roles = (*ROLES, *GRADIENT_ROLES, *TONE_ROLES)
    lines = [f"{indent}  --mb-{role}: {colours[role]};" for role in roles]
    return [f"{indent}{selector} {{", *lines, f"{indent}}}"]


def with_look(
    project: Path, palette: str, modes: str, rail: str, sign_in: str = ""
) -> None:
    (project / "palettes").mkdir(exist_ok=True)
    (project / "palettes/acme.yml").write_text(palette)
    with (project / "stack.yml").open("a") as stack:
        stack.write("palette: acme\n")
    panel = f", sign_in: {sign_in}" if sign_in else ""
    set_brand(project, modes=modes, components=f"{{rail: {{style: {rail}}}{panel}}}")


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


# The sign-in page's brand panel is `.dark.night` in both modes (api
# brand/access-css.ts), so under light only it draws the palette's dark roles
# as a dark rail does, whatever the rail's style.
PANEL = "{headline: Numbers you trust.}"


def test_the_sign_in_panel_under_light_only_keeps_the_dark_roles_under_dark(
    acme: Path,
) -> None:
    with_look(acme, OWN_DARK, "[light]", "light", PANEL)
    palette = resolve("acme", acme)

    folder = stage_brand(acme)

    # The gradient's two ends are in .dark too: the panel's glows read them there.
    expected = rule(":root", palette["light"]) + rule(".dark", palette["dark"])
    assert (folder / "palette.css").read_text() == "\n".join(expected) + "\n"
    dark = (folder / "palette.css").read_text().split(".dark {")[1]
    for role in GRADIENT_ROLES:
        assert f"  --mb-{role}: {palette['dark'][role]};\n" in dark
    document = json.loads((folder / "brand.json").read_text())
    assert document["modes"] == ["light"]


def test_a_sign_in_position_alone_draws_no_panel_and_keeps_light_only_light(
    acme: Path,
) -> None:
    with_look(acme, OWN_DARK, "[light]", "light", "{position: top}")
    palette = resolve("acme", acme)

    folder = stage_brand(acme)

    expected = rule(":root", palette["light"])
    assert (folder / "palette.css").read_text() == "\n".join(expected) + "\n"


@pytest.mark.parametrize("sign_in", ["", PANEL])
def test_the_sign_in_panel_under_light_only_is_held_to_the_dark_rules(
    acme: Path, sign_in: str
) -> None:
    with_look(
        acme,
        'extends: harbor\ndark:\n  ink-muted: "#3a3f46"\n',
        "[light]",
        "light",
        sign_in,
    )

    if not sign_in:
        stage_brand(acme)
        return
    with pytest.raises(BrandError) as refused:
        stage_brand(acme)

    assert "dark.ink-muted" in {refusal.field for refusal in refused.value.refusals}
