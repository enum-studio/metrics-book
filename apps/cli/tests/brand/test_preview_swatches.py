"""The brand preview draws files and numbers: the icons, the logo and the mark,
the social image and a swatch sheet of every role with its measured contrast.
Components are shot by `mb kit preview --specimen` instead (design kit, K7)."""

import xml.etree.ElementTree as ET

from brand_support import HARBOR

from metrics_book.brand.assets import effective
from metrics_book.brand.icons import render_icons
from metrics_book.brand.preview import GROUPS, scene, swatches
from metrics_book.palettes import GRADIENT_ROLES, ROLES, TONE_ROLES
from metrics_book.palettes.colour import contrast, over

SVG = "{http://www.w3.org/2000/svg}"


def drawn(settings: dict[str, object], mode: str = "light") -> str:
    files = effective({}, HARBOR)
    return scene(settings, files, render_icons(files, HARBOR), HARBOR, mode)


def test_every_role_is_drawn_once_in_its_group() -> None:
    grouped = [role for _, roles in GROUPS for role in roles]
    assert sorted(grouped) == sorted({*ROLES, *GRADIENT_ROLES, *TONE_ROLES})
    for mode in HARBOR:
        svg = drawn({}, mode)
        texts = [node.text for node in ET.fromstring(svg).iter(f"{SVG}text")]
        for group, roles in GROUPS:
            assert group in texts, (mode, group)
            for role in roles:
                assert texts.count(role) == 1, (mode, role)
        assert mode.capitalize() in texts


def test_a_ratio_is_shown_only_where_a_rule_holds_it() -> None:
    found = swatches(HARBOR)
    for mode, colours in HARBOR.items():
        shown = {each["role"]: each for each in found if each["mode"] == mode}
        surface = colours["surface"]
        ink = {pair["on"]: pair for pair in shown["ink"]["contrast"]}
        measured = contrast(over(colours["ink"], surface), surface)
        assert ink["surface"]["ratio"] == int(measured * 100) / 100
        assert ink["surface"]["minimum"] == 4.5 and ink["surface"]["passed"]
        # A ground, a line or a soft fill against the page tells nobody anything.
        for role in ("page", "surface", "border", "chart-grid", "accent-soft"):
            assert shown[role]["contrast"] == [], (mode, role)
        # Text is held to 4.5:1 on what it sits on, graphics to 3:1.
        assert [(p["on"], p["minimum"]) for p in shown["accent-ink"]["contrast"]] == [
            ("accent", 4.5)
        ]
        assert [(p["role"], p["on"]) for p in shown["nav-highlight"]["contrast"]] == [
            ("ink", "nav-highlight")
        ]
        # Only the pairs palettes/rules.py holds carry a minimum and a mark: the
        # comparison marks at 3:1 and input on surface as its warning. A
        # category, a sequential step, the accent and input on page are bare
        # ratios, so the sheet never says "fail" for a rule nothing enforces.
        assert [
            (p["on"], p["minimum"], p["passed"]) for p in shown["current"]["contrast"]
        ] == [("surface", 3.0, True)]
        on_surface, on_page = (
            next(p for p in shown["input"]["contrast"] if p["on"] == ground)
            for ground in ("surface", "page")
        )
        assert on_surface["minimum"] == 3.0 and on_surface["warning"] is True
        assert set(on_page) == {"role", "on", "ratio"}
        for role in ("accent", "cat-1", "cat-2", "seq-1", "seq-7"):
            for pair in shown[role]["contrast"]:
                assert set(pair) == {"role", "on", "ratio"}, (mode, role, pair)
        svg = drawn({}, mode)
        texts = [node.text for node in ET.fromstring(svg).iter(f"{SVG}text")]
        assert f"{ink['page']['ratio']:.2f}:1 on page, needs 4.5:1" in texts
        cat = shown["cat-1"]["contrast"][0]
        assert f"{cat['ratio']:.2f}:1 on {cat['on']}" in texts
        ruled = [
            p for each in shown.values() for p in each["contrast"] if "passed" in p
        ]
        missed = [p for p in ruled if not p["passed"]]
        assert texts.count("fail") == sum(not p.get("warning") for p in missed)
        assert texts.count("warn") == sum(bool(p.get("warning")) for p in missed)
        assert texts.count("pass") == len(ruled) - len(missed)


def test_a_missed_warning_rule_is_marked_warn_not_fail() -> None:
    faint = {
        mode: {**colours, "input": colours["surface"]}
        for mode, colours in HARBOR.items()
    }
    found = swatches(faint)
    pair = next(
        p
        for each in found
        if each["mode"] == "light" and each["role"] == "input"
        for p in each["contrast"]
        if p["on"] == "surface"
    )
    assert pair["passed"] is False and pair["warning"] is True
    files = effective({}, faint)
    svg = scene({}, files, render_icons(files, faint), faint, "light")
    texts = [node.text for node in ET.fromstring(svg).iter(f"{SVG}text")]
    assert "warn" in texts and "fail" not in texts


def test_components_have_left_the_brand_preview() -> None:
    svg = drawn({"name": "Acme", "sign_in_line": "Use your Acme login."})
    # The sign-in card and the report header are shot by mb kit preview --specimen.
    assert "Sign in to Acme" not in svg
    assert "Use your Acme login." not in svg
    assert "Net sales" not in svg and "Overview" not in svg


def test_the_preview_labels_are_in_the_projects_text_font() -> None:
    for settings, family in (
        ({"font": "ibm-plex-sans"}, "IBM Plex Sans Variable"),
        (
            {"fonts": {"text": "public-sans", "display": "source-sans-3"}},
            "Public Sans Variable",
        ),
        (
            {
                "fonts": {
                    "text": {"family": "Acme Sans", "files": "brand/fonts/acme-*.ttf"}
                }
            },
            "Acme Sans",
        ),
    ):
        nodes = list(ET.fromstring(drawn(settings)).iter(f"{SVG}text"))
        assert nodes
        assert {node.attrib["font-family"] for node in nodes} == {
            f"'{family}', sans-serif"
        }
