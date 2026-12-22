from dataclasses import astuple
from pathlib import Path

import pytest
from palette_support import STACK

from metrics_book.palettes import GRADIENT_ROLES, ROLES, TONE_ROLES
from metrics_book.palettes.colour import contrast
from metrics_book.palettes.resolve import PaletteError, resolve, resolve_project
from metrics_book.palettes.status import told_apart, tones
from metrics_book.project import ProjectError, parse_stack


def palette_file(root: Path, name: str, text: str) -> None:
    (root / "palettes").mkdir(exist_ok=True)
    (root / "palettes" / f"{name}.yml").write_text(text)


def test_stack_yml_names_bottle_unless_it_says_otherwise() -> None:
    assert parse_stack(STACK).palette == "bottle"
    assert parse_stack(STACK + "palette: iris\n").palette == "iris"


def test_a_project_without_a_palette_resolves_to_bottle(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").write_text(STACK)

    assert resolve_project(tmp_path) == ("bottle", resolve("bottle"))


def test_stack_yml_refuses_a_palette_name_that_is_a_path() -> None:
    with pytest.raises(ProjectError, match=r"^stack.yml: palette: a palette name is"):
        parse_stack(STACK + 'palette: "../x"\n')


def test_every_role_is_set_in_both_modes_in_lower_case() -> None:
    for name in ("bottle", "harbor", "fjord", "graphite", "iris"):
        for colours in resolve(name).values():
            assert set(colours) == {*ROLES, *GRADIENT_ROLES, *TONE_ROLES}
            assert colours["gradient-start"] == colours["accent"]
            assert all(value == value.lower() for value in colours.values())


def test_fjord_extends_harbor_and_overrides_per_mode(tmp_path: Path) -> None:
    harbor, fjord = resolve("harbor"), resolve("fjord")

    assert fjord["light"]["accent"] == "#007a70"
    assert fjord["dark"]["accent"] == "#14a89c"
    assert fjord["light"]["worse"] == harbor["light"]["worse"]
    assert fjord["light"]["cat-3"] == "#2a78d6"


def test_a_project_palette_overrides_only_what_it_names(tmp_path: Path) -> None:
    palette_file(tmp_path, "acme", 'extends: harbor\nlight:\n  accent: "#0B6E4F"\n')

    acme = resolve("acme", tmp_path)

    assert acme["light"]["accent"] == "#0b6e4f"
    assert acme["dark"]["accent"] == resolve("harbor")["dark"]["accent"]


def test_a_project_palette_is_found_before_the_cores_of_the_same_name(
    tmp_path: Path,
) -> None:
    palette_file(tmp_path, "fjord", 'extends: harbor\nlight:\n  page: "#101010"\n')

    assert resolve("fjord", tmp_path)["light"]["page"] == "#101010"
    assert resolve("fjord")["light"]["page"] == "#f3f5f4"


def test_a_palette_may_extend_another_of_the_project(tmp_path: Path) -> None:
    palette_file(tmp_path, "base", 'extends: fjord\nlight:\n  page: "#101010"\n')
    palette_file(tmp_path, "brand", 'extends: base\ndark:\n  page: "#202020"\n')

    brand = resolve("brand", tmp_path)

    assert (brand["light"]["page"], brand["dark"]["page"]) == ("#101010", "#202020")
    assert brand["light"]["accent"] == "#007a70"


def test_an_unknown_name_is_refused_naming_who_asked(tmp_path: Path) -> None:
    with pytest.raises(ProjectError, match=r"stack.yml: no palette named nope"):
        resolve("nope", tmp_path)
    palette_file(tmp_path, "brand", "extends: nope\n")
    with pytest.raises(
        ProjectError, match=r"palettes/brand.yml: no palette named nope"
    ):
        resolve("brand", tmp_path)


def test_a_cycle_is_refused_naming_the_file_and_the_name(tmp_path: Path) -> None:
    palette_file(tmp_path, "one", "extends: two\n")
    palette_file(tmp_path, "two", "extends: one\n")

    with pytest.raises(
        ProjectError,
        match=r"palettes/two.yml: extends one, which extends back to it "
        r"\(one -> two -> one\)",
    ):
        resolve("one", tmp_path)


def test_a_bad_hex_is_refused_naming_the_file_and_the_role(tmp_path: Path) -> None:
    palette_file(tmp_path, "brand", 'extends: harbor\nlight:\n  accent: "#12345"\n')
    with pytest.raises(ProjectError, match=r"^palettes/brand.yml: light.accent: a"):
        resolve("brand", tmp_path)
    palette_file(tmp_path, "brand", 'extends: harbor\ndark:\n  cat: ["#000000"]\n')
    with pytest.raises(ProjectError, match=r"palettes/brand.yml: dark.cat"):
        resolve("brand", tmp_path)


def test_a_role_that_does_not_exist_is_refused(tmp_path: Path) -> None:
    palette_file(tmp_path, "brand", 'extends: harbor\nlight:\n  sparkle: "#000000"\n')

    with pytest.raises(ProjectError, match=r"palettes/brand.yml: light"):
        resolve("brand", tmp_path)


def test_a_palette_that_extends_nothing_must_set_every_role(tmp_path: Path) -> None:
    palette_file(tmp_path, "brand", 'light:\n  page: "#ffffff"\ndark: {}\n')

    with pytest.raises(ProjectError, match=r"palettes/brand.yml: light has no surface"):
        resolve("brand", tmp_path)


def test_a_refusal_carries_a_code_the_field_and_a_suggestion(tmp_path: Path) -> None:
    with pytest.raises(PaletteError) as unknown:
        resolve("fjrod", tmp_path)
    palette_file(tmp_path, "one", "extends: two\n")
    palette_file(tmp_path, "two", "extends: one\n")
    with pytest.raises(PaletteError) as cycle:
        resolve("one", tmp_path)
    palette_file(tmp_path, "brand", 'extends: harbor\nlight:\n  accent: "#12345"\n')
    with pytest.raises(PaletteError) as bad:
        resolve("brand", tmp_path)
    palette_file(tmp_path, "bare", "light: {}\n")
    with pytest.raises(PaletteError) as missing:
        resolve("bare", tmp_path)

    assert astuple(unknown.value.refusal)[:2] == ("palette.unknown", "palette")
    assert unknown.value.refusal.suggestion == "fjord"
    assert cycle.value.refusal.code == "palette.cycle"
    assert cycle.value.file == "palettes/two.yml"
    assert (bad.value.refusal.code, bad.value.refusal.field) == (
        "palette.invalid",
        "light.accent",
    )
    assert bad.value.refusal.value == "#12345"
    assert missing.value.refusal.field == "light.page"
    assert missing.value.refusal.suggestion == "extends: bottle"


@pytest.mark.parametrize("name", ["bottle", "harbor", "fjord", "graphite", "iris"])
def test_a_palette_s_tones_are_told_apart_and_seen_on_a_card(name: str) -> None:
    for mode, colours in resolve(name).items():
        drawn = tuple(colours[role] for role in TONE_ROLES)

        # Every pair, in full, protan and deutan sight.
        assert told_apart(drawn), (mode, drawn)
        assert min(contrast(each, colours["surface"]) for each in drawn) >= 3, mode


def test_tones_keep_a_brand_s_hues_only_while_they_are_told_apart() -> None:
    # Red and green of the brand's own, a little off the core's.
    own = tones("light", better="#2f6b45", worse="#b13d18")
    core = tones("light", better="#327c47", worse="#a14e46")
    assert own["tone-bad"] != core["tone-bad"]

    # A brand whose good and bad are one hue would draw them alike.
    assert not told_apart(("#a14e46", "#a0504a"))
    assert told_apart(tuple(tones("light", better="#a14e46", worse="#a14e46").values()))
