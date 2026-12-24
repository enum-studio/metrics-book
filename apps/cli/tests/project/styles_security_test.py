"""What mb check and mb build refuse of a project's styles.css, and that the copy
the api serves holds nothing the check did not read
(docs/specs/2026-12-18-page-layouts.md, L3)."""

import json
import re
from pathlib import Path

import pytest
from hostile_styles import HELD_BY_THE_FLOOR, TOGETHER, ends, swept, together

from metrics_book.conventions.model import DEFAULTS
from metrics_book.output.refusal import RefusalError
from metrics_book.palettes.resolve import resolve
from metrics_book.project.styles import (
    FILE,
    MOST_DECLARATIONS,
    MOST_SELECTORS,
    Use,
    allowed,
    built_styles,
    check_styles,
    class_notes,
    class_problems,
    layout_uses,
    page_uses,
    sheet_problems,
    table,
)
from metrics_book.project.styles_css import (
    HELD_COLUMN,
    SEALED_VALUES,
    STANDING,
    STANDING_IN_TABLES,
    Problem,
    read,
    served,
)

PALETTE = resolve("bottle")

GOOD = """\
/* A panel of our own. */
.summary-panel, .aside > .mb-table {
  padding: var(--mb-space-4);
  border: 1px solid var(--mb-border);
  border-radius: var(--mb-radius-card);
  background: var(--mb-sunken);
}
.headline .mb-kpi-value { font-size: var(--mb-type-display); }
.quiet-filters [data-mb-chip] {
  --mb-chip-ink: var(--mb-accent-ink);
  --mb-chip-ground: var(--mb-accent);
  --mb-chip-icon-size: 14px;
}
@media (width < 640px) {
  .summary-panel { padding: var(--mb-space-2); }
}
.summary-panel [data-mb-part="title"]:has(> p):not(:first-child):nth-child(2n + 1) {
  text-align: end;
}
.call .mb-button { color: var(--mb-accent-ink); background: var(--mb-accent); }
"""


def problems(css: str) -> list[Problem]:
    return sheet_problems(read(css), PALETTE)


def only(css: str) -> Problem:
    [found] = problems(css)
    return found


def test_a_file_within_the_rules_passes() -> None:
    assert problems(GOOD) == []


@pytest.mark.parametrize(
    ("declaration", "code"),
    [
        ("display: none", "styles.hides"),
        ("DISPLAY: NONE", "styles.hides"),
        ("display: contents", "styles.hides"),
        ("display: table-column", "styles.hides"),
        ("visibility: hidden", "styles.hides"),
        ("position: sticky", "styles.hides"),
        ("position: absolute", "styles.hides"),
        ("inset-inline-start: 0", "styles.hides"),
        ("z-index: 9", "styles.hides"),
        ("block-size: 0", "styles.hides"),
        ("max-block-size: 1px", "styles.hides"),
        ("overflow: hidden", "styles.hides"),
        ("overflow-x: clip", "styles.hides"),
        ("opacity: 0.5", "styles.hides"),
        ("filter: opacity(0)", "styles.hides"),
        ("backdrop-filter: none", "styles.hides"),
        ("mix-blend-mode: difference", "styles.hides"),
        ("transform: scale(0)", "styles.hides"),
        ("translate: -100vw", "styles.hides"),
        ("clip-path: inset(50%)", "styles.hides"),
        ("mask-image: none", "styles.hides"),
        ('content: "x"', "styles.hides"),
        ("pointer-events: none", "styles.hides"),
        ("animation: x 1s", "styles.hides"),
        ("text-indent: -99px", "styles.hides"),
        ("padding: var(--mb-space-1) !important", "styles.important"),
        ("padding: var(--mb-space-1) ! IMPORTANT", "styles.important"),
        ("padding: var(--mb-space-1) !/**/important", "styles.important"),
        ("padding: calc(1px + 1px)", "styles.math"),
        ("letter-spacing: min(100%, 10px)", "styles.math"),
        ("letter-spacing: MAX(1px, 2px)", "styles.math"),
        ("font-size: clamp(1px, 1vw, 2px)", "styles.math"),
        ("margin: calc(-1 * var(--mb-space-1))", "styles.math"),
        ("background: url(x.png)", "styles.import"),
        ("background-image: URL(x.png)", "styles.import"),
        ("background-image: image-set(x 1x)", "styles.import"),
        ("cursor: url(x), auto", "styles.import"),
        ("all: unset", "styles.property"),
        # A size, and what arranges: the layout says both.
        ("width: 10px", "styles.hides"),
        ("max-width: none", "styles.hides"),
        ("inline-size: 100%", "styles.hides"),
        ("inline-size: 1440px", "styles.hides"),
        ("min-inline-size: 0", "styles.hides"),
        ("box-sizing: content-box", "styles.hides"),
        ("display: flex", "styles.hides"),
        ("display: inline", "styles.hides"),
        ("display: table-cell", "styles.hides"),
        ("order: 1", "styles.hides"),
        ("justify-content: flex-end", "styles.hides"),
        ("align-self: safe center", "styles.hides"),
        ("place-items: center end", "styles.hides"),
        ("vertical-align: top", "styles.hides"),
        ("table-layout: fixed", "styles.hides"),
        ("border-collapse: collapse", "styles.hides"),
        ("border-spacing: 0", "styles.hides"),
        ("caption-side: bottom", "styles.hides"),
        # Auto makes a statement as narrow as its border.
        ("margin: auto", "styles.value"),
        ("margin: 0 auto", "styles.value"),
        ("margin-inline-start: auto", "styles.value"),
        ("border-image: none", "styles.property"),
        ("-webkit-text-fill-color: transparent", "styles.property"),
        ("direction: rtl", "styles.property"),
        ("--mb-ink: var(--mb-surface)", "styles.property"),
        ("--own: none", "styles.property"),
        ("padding: var(--own)", "styles.value"),
        ("padding: var(--mb-space-4, 9999px)", "styles.value"),
        ("padding: var(--mb-space-99)", "styles.value"),
        ("padding: var(--mb-font-text)", "kit.literal.space"),
        ("margin: -1px", "styles.value"),
        ("outline-width: 900px", "styles.value"),
        ("outline-offset: 900px", "styles.value"),
        ("outline: none", "styles.value"),
        ("text-decoration: line-through", "styles.value"),
        ("text-decoration-thickness: 90px", "styles.value"),
        ("line-height: 0", "styles.value"),
        ("letter-spacing: -1em", "styles.value"),
        ("max-inline-size: 0", "styles.hides"),
        ("max-inline-size: 1%", "styles.hides"),
        ("min-inline-size: 9999px", "styles.hides"),
        ("border-width: 900px", "styles.value"),
        ("order: 999", "styles.hides"),
        ("grid-column: 900", "styles.hides"),
        # Two boxes in one place.
        ("grid-column: 1 / -1", "styles.hides"),
        ("grid-column: 2", "styles.hides"),
        ("grid-column: span 2 / 3", "styles.hides"),
        ("grid-column-start: 1", "styles.hides"),
        ("grid-column-end: -1", "styles.hides"),
        ("grid-column: span 13", "styles.hides"),
        ("grid-row: 1", "styles.hides"),
        ("grid-row: span 2", "styles.hides"),
        ("grid-row-start: 1", "styles.hides"),
        ("grid-row-end: 1", "styles.hides"),
        ("grid-area: 1 / 1", "styles.hides"),
        ("grid-template-areas: none", "styles.hides"),
        ("grid: none", "styles.hides"),
        # A box less high than its words, which the next one paints over.
        ("min-block-size: 0", "styles.hides"),
        ("min-height: 0", "styles.hides"),
        ("aspect-ratio: 8 / 1", "styles.hides"),
        ("flex-basis: 64px", "styles.hides"),
        ("flex: 0 0 64px", "styles.hides"),
        ("flex: 0 0 0%", "styles.hides"),
        ("flex: 0", "styles.hides"),
        ("flex-grow: 0", "styles.hides"),
        # What does not fit runs off the start, over what stands before it.
        ("flex-direction: row-reverse", "styles.hides"),
        ("flex-direction: column-reverse", "styles.hides"),
        ("flex-direction: column", "styles.hides"),
        ("flex-wrap: wrap-reverse", "styles.hides"),
        ("flex-flow: row-reverse", "styles.hides"),
        ("flex-flow: row wrap-reverse", "styles.hides"),
        ("grid-template-columns: repeat(900, 640px)", "styles.hides"),
        ("grid-auto-flow: column", "styles.hides"),
        ("transition: all var(--mb-duration-short)", "styles.value"),
        ("color: transparent", "styles.value"),
        ("--mb-chip-icon-size: 2px", "styles.value"),
        ("color: #fff", "palette.report.colour"),
        ("background: rgb(0 0 0)", "palette.report.colour"),
        ("background: color-mix(in srgb, red, blue)", "palette.report.colour"),
        ("font-size: 14px", "kit.literal.size"),
        ("padding: 13px", "kit.literal.space"),
        ("border-radius: 9px", "kit.literal.radius"),
        ("box-shadow: 0 0 0 9999px red", "kit.literal.shadow"),
        ("font-family: Arial", "kit.literal.font"),
        ("font-weight: 900", "kit.literal.weight"),
        ("transition: color 9s", "kit.literal.motion"),
        ("background: var(--mb-ink)", "kit.role.property"),
    ],
)
def test_each_declaration_outside_the_list_is_refused(
    declaration: str, code: str
) -> None:
    found = problems(f"\n.a {{ {declaration}; }}")
    assert found[0].code == code
    assert found[0].line == 2
    assert found[0].value and found[0].rule and found[0].suggestion


@pytest.mark.parametrize(
    ("css", "value"),
    [
        (r".a { d\69splay: none }", r"\69splay"),
        (r".a { padding: 0 !\69mportant }", r"\69mport"),
        (r".a { background: u\72l(x) }", r"\72l(x)"),
        (r"\.a { padding: 0 }", r"\.a { pa"),
        (".a { padding: 0", "{"),
        (".a { padding: 0 } }", "}"),
        (".a { padding: 0 }}} body { x: y }", "}"),
        ("@media print { .a { padding: 0 }", "{"),
        (".a { .b { padding: 0 } }", ".b"),
        (".a { & { padding: 0 } }", "&"),
        (".a { @media print { padding: 0 } }", "@media print"),
        (".a { padding: 0 /* never closed", "/*"),
        (".a { padding: var(--mb-space-1 }", "("),
        (".a { padding: var(--mb-space-1)) }", ")"),
        (".a:not(.b { padding: 0 }", "("),
        ('.a { content: "}" }', '"}" }'),
        ('.a [data-mb-row="x', '"x'),
        (".a { padding }", "padding"),
        (".\u0430 { padding: 0 }", "U+0430"),
        ("\ufeff.a { padding: 0 }", "U+FEFF"),
        (".a { padding: 0\u2028 }", "U+2028"),
        ('.a [data-mb-row="\u0430"] { padding: 0 }', '"\u0430"] { padding: 0 }'),
        ('.a [data-mb-row="\u00e9"] { padding: 0 }', '"\u00e9"] { padding: 0 }'),
        (".a { padding: 0\0 }", "U+0000"),
        ("</style><script>", "</style><script>"),
    ],
)
def test_what_a_browser_could_read_another_way_is_not_read_past(
    css: str, value: str
) -> None:
    found = only(css)
    assert (found.code, found.value.strip()) == ("styles.syntax", value)


@pytest.mark.parametrize(
    ("css", "code"),
    [
        ('@import "x.css";', "styles.import"),
        ("@import url(x.css);", "styles.import"),
        ('@charset "utf-8";', "styles.import"),
        ("@namespace svg;", "styles.import"),
        ("@font-face { font-family: x }", "styles.import"),
        ("@layer base { .a { padding: 0 } }", "styles.import"),
        ("@scope (body) { .a { padding: 0 } }", "styles.import"),
        ("@property --x { inherits: true }", "styles.import"),
        ("@keyframes x { from { color: red } }", "styles.hides"),
        ("@media screen { .a { padding: 0 } }", "styles.media"),
        ("@media (width < 9999px) { .a { padding: 0 } }", "styles.media"),
        ("@media print, screen { .a { padding: 0 } }", "styles.media"),
        ("@media print { @media print { .a { padding: 0 } } }", "styles.media"),
        ("@supports (color: red) { .a { padding: 0 } }", "styles.media"),
        ("@container (width > 1px) { .a { padding: 0 } }", "styles.media"),
    ],
)
def test_no_at_rule_but_the_cores_widths_and_print(css: str, code: str) -> None:
    assert only(css).code == code


@pytest.mark.parametrize(
    "selector",
    [
        "body",
        ":root",
        "*",
        ".mb-kpi",
        ".mb-own",
        "nav .a",
        ":is(.a)",
        ".a, body",
        ".a #main",
        ".a::before",
        ".a:before",
        ".a::part(x)",
        ".a:root",
        ".a:has(body)",
        ".a:is(#x)",
        ".a:not(:is(:has(p)))",
        ".a [href]",
        '.a [href^="https"]',
        '.a [value="1"]',
        ".a [data-mb-sealed]",
        ".a [data-mb-page]",
        ".a [data-mb-part]",
        '.a [data-mb-part="none"]',
        '.a [data-mb-part*="t"]',
        '.a [data-block="nope"]',
        ".a .mb-nope",
        ".a script",
        ".a style",
        ".a > > p",
        ".a >",
        ".a || p",
        ".A",
        ".a:nth-child(2 of p)",
    ],
)
def test_a_selector_starts_with_an_own_class_and_names_public_hooks_alone(
    selector: str,
) -> None:
    found = problems(f"{selector} {{ padding: 0 }}")
    assert {each.code for each in found} == {"styles.selector"}
    assert all(each.suggestion for each in found)


@pytest.mark.parametrize(
    "css",
    [
        # One ink alone, on a ground the core draws.
        ".a { color: var(--mb-accent-ink) }",
        # A box holds the core's own inks, whatever the rule sets with it.
        ".a { background: var(--mb-accent) }",
        ".a { background: var(--mb-accent); color: var(--mb-accent-ink) }",
        ".a > div { background: var(--mb-accent); color: var(--mb-accent-ink) }",
        ".a { background-image: linear-gradient(var(--mb-page), var(--mb-accent)) }",
        # A pair, and one made by two rules of the same element.
        ".a .mb-status { background: var(--mb-accent); color: var(--mb-ink) }",
        ".a p { color: var(--mb-ink); } .a p:hover { background: var(--mb-badge) }",
        # What has a ground of its own takes both or neither.
        ".a .mb-button { color: var(--mb-ink) }",
        ".a button { background: var(--mb-sunken) }",
        # The chips' pair.
        ".a { --mb-chip-ink: var(--mb-ink) }",
        ".a { --mb-chip-ground: var(--mb-sunken) }",
        ".a { --mb-chip-ink: var(--mb-ink); --mb-chip-ground: var(--mb-accent) }",
    ],
)
def test_text_is_measured_on_its_ground(css: str) -> None:
    found = problems(css)
    assert found
    assert {each.code for each in found} == {"styles.contrast"}


# An ink that reads on the accent alone, and a rule that reads as it stands.
_PAIR = "color: var(--mb-accent-ink); background: var(--mb-accent)"


@pytest.mark.parametrize(
    "css",
    [
        # A ground that is there on paper or under the pointer alone.
        ".a p { color: var(--mb-accent-ink) } "
        "@media print { .a p { background: var(--mb-accent) } }",
        ".a p { color: var(--mb-accent-ink) } "
        ".a p:hover { background: var(--mb-accent) }",
        # A ground taken away again: at rest, under the pointer, on a phone.
        ".a p { color: var(--mb-accent-ink); background: transparent }",
        f".a p {{ {_PAIR} }} .a p {{ background: transparent }}",
        f".a p {{ {_PAIR} }} .a p:hover {{ background: transparent }}",
        f".a p {{ {_PAIR} }} .a p:hover {{ background: none }}",
        f".a p {{ {_PAIR} }} "
        "@media (width < 640px) { .a p { background-color: transparent } }",
        # A state or a width that keeps the ink, or the ground, of the other.
        f".a p {{ {_PAIR} }} .a p:hover {{ background: var(--mb-sunken) }}",
        f".a p {{ {_PAIR} }} .a p:hover {{ color: var(--mb-ink) }}",
        f".a p {{ {_PAIR} }} .a p:hover {{ color: inherit }}",
        f"@media (width < 640px) {{ .a p {{ {_PAIR} }} }} "
        ".a p:hover { color: var(--mb-ink) }",
        # What the brackets hold is not what the selector ends on.
        f".a:is(:not(b), :not(a) p) {{ {_PAIR} }}",
        f".a :is(p, div) {{ {_PAIR} }}",
        f".a :where(p) {{ {_PAIR} }}",
        f".a p:has(> b) {{ {_PAIR} }}",
        # A button found by another name.
        ".a :is(.mb-button, p) { color: var(--mb-ink) }",
        ".a * { color: var(--mb-ink) }",
        '.a [aria-pressed="true"] { color: var(--mb-ink) }',
        ".a :first-child { background: var(--mb-sunken) }",
    ],
)
def test_no_state_width_or_bracket_hides_an_ink_from_its_ground(css: str) -> None:
    found = problems(css)
    assert found
    assert {each.code for each in found} == {"styles.contrast"}


@pytest.mark.parametrize(
    "css",
    [
        f".a p {{ {_PAIR} }} .a p:hover {{ color: var(--mb-ink); "
        "background: var(--mb-sunken) }",
        ".a p { color: var(--mb-ink-muted) } .a p:hover { color: var(--mb-ink) }",
        ".a { background: var(--mb-sunken) } .a:hover { background: transparent }",
        '.a [data-mb-part="title"] { color: var(--mb-ink-secondary) }',
        f".a .mb-button {{ {_PAIR} }} .a .mb-button:hover {{ "
        "color: var(--mb-ink); background: var(--mb-sunken) }",
    ],
)
def test_a_state_with_a_pair_of_its_own_passes(css: str) -> None:
    assert problems(css) == []


def test_a_file_that_takes_long_to_measure_is_refused_quickly() -> None:
    nested = "minmax(" * 5_000 + "0" + ", 1fr)" * 5_000
    assert only(f".a {{ grid-template-columns: {nested} }}").code == "styles.hides"
    assert only(f".a {{ background-image: {nested} }}").code == "styles.value"
    many = ", ".join(f".a{i}" for i in range(MOST_SELECTORS + 1))
    assert only(f"{many} {{ padding: 0 }}").code == "styles.too_large"
    long = "color: var(--mb-ink);" * (MOST_DECLARATIONS + 1)
    assert only(f".a {{ {long} }}").code == "styles.too_large"


def test_no_stylesheet_of_several_properties_together_passes() -> None:
    """The sheets the browser test loads unchecked, by name."""
    passed = {
        name
        for name, css in {**TOGETHER, **together()}.items()
        if name in TOGETHER or not name.startswith("a chip with")
        if not [each for each in problems(css) if each.code != "styles.contrast"]
    }
    # The floor alone holds against these: each part of them is allowed.
    assert passed == HELD_BY_THE_FLOOR


def test_what_sizes_or_arranges_names_the_way_that_does_the_job() -> None:
    for declaration, way in {
        "inline-size: 50%": "width: third, half, two_thirds or full",
        "display: grid": "rows and columns",
        "flex: 1": "draw the block yourself with draw: <name>",
        "justify-content: center": "start, middle or end",
        "order: 2": "start, middle and end",
        "vertical-align: top": "draw the table yourself with draw: <name>",
        "margin: auto": "start, middle or end",
    }.items():
        assert way in str(only(f".a {{ {declaration} }}").suggestion)


def test_no_property_that_sizes_or_arranges_is_on_the_list() -> None:
    assert not [
        name
        for name in allowed()
        if re.match(
            r"(?:min-|max-)?(?:inline-size|block-size|width|height)$|display|flex|grid|"
            r"order$|align-|justify-|place-|vertical-|table-|border-(?:collapse|spacing)|"
            r"caption-|box-sizing|column-(?:width|count)|columns",
            name,
        )
    ]


def test_every_property_has_an_extreme_for_the_browser_test() -> None:
    assert all(ends(name, takes) for name, takes in swept().items())
    with pytest.raises(SystemExit):
        ends("new-property", {"form": "new"})


def test_the_filters_bar_takes_no_more_spacing_than_it_has_room_for() -> None:
    css = served(read(".a > b { padding: 0 var(--mb-space-8); gap: 0 }").rules)
    capped = "{ padding: 0 min(var(--mb-space-8), var(--mb-space-4)); gap: 0; }"
    [bar] = [line for line in css.splitlines() if "filters" in line and capped in line]
    assert bar.startswith(".own-a:where(:scope, :scope *) > b:is(")


def test_a_table_takes_no_more_than_its_words_have_room_for() -> None:
    css = served(
        read(
            ".a td { padding: var(--mb-space-8); row-gap: var(--mb-space-8); "
            "font-size: var(--mb-type-display); "
            "border-top-left-radius: var(--mb-radius-circle) }"
        ).rules
    )
    for held in (
        "padding: min(var(--mb-space-8), var(--mb-space-4))",
        "padding: min(var(--mb-space-8), var(--mb-space-1))",
        "row-gap: min(var(--mb-space-8), var(--mb-space-2))",
        "font-size: min(var(--mb-type-display), var(--mb-type-heading))",
        "border-top-left-radius: min(var(--mb-radius-circle), var(--mb-radius-card))",
    ):
        assert held in css
    # Outside every layer, so nothing of the project's undoes it.
    last = css.split("\n}\n}\n")[1]
    assert last.strip() == HELD_COLUMN.format(classes=".own-a")


def test_a_sealed_element_stands_over_its_neighbours() -> None:
    css = served(read(".a { padding: 0 } .b p { gap: 0 }").rules)
    base = css.split("@layer project {")[0]
    assert STANDING.format(classes=".own-a, .own-b") in base
    assert STANDING_IN_TABLES.format(classes=".own-a, .own-b") in base
    # Nothing of the project's on the page, nothing said about it.
    assert "position" not in served([])


def test_contrast_is_measured_in_each_mode_the_project_has() -> None:
    css = ".a { color: var(--mb-better) }"
    assert problems(css) == []
    dark = {**PALETTE["dark"], "better": PALETTE["dark"]["sunken"]}
    [found] = sheet_problems(read(css), {**PALETTE, "dark": dark})
    assert found.code == "styles.contrast"
    assert found.value.endswith("in dark")


def test_the_served_copy_is_written_from_what_was_read() -> None:
    css = served(read(GOOD).rules)
    assert "A panel of our own" not in css
    assert css.count("{") == css.count("}")
    inside = css.split("@scope ([data-mb-page]) to ([data-mb-sealed]) {\n")[1]
    assert css.split("\n")[0] == (
        "@layer theme, base, kit, components, utilities, tokens, project;"
    )
    # Every rule of the project starts with a class of its own under own-.
    for line in inside.split("\n}\n}\n")[0].splitlines():
        rule = re.sub(r"^@media [^{]+ \{ ", "", line)
        assert rule.startswith(".own-")
    # The page is the scope's root and takes a class too.
    assert ".own-aside:where(:scope, :scope *) > .mb-table {" in css


def test_a_sealed_element_takes_nothing_from_a_class_on_its_parent() -> None:
    inherited = {
        name
        for name, takes in allowed().items()
        if takes.get("inherits") and not name.startswith("--")
    }
    # Every property a child takes over has a value of the seal's own.
    assert inherited == set(SEALED_VALUES)
    css = served(read(".a { color: var(--mb-ink); text-align: end }").rules)
    assert (
        ":is(.own-a) [data-mb-sealed] { color: var(--mb-ink); text-align: start; }"
    ) in css
    loud = served(read(".a { background: var(--mb-accent) }").rules)
    assert "[data-mb-sealed] { color: var(--mb-ink); background-color: " in loud
    assert ":is(.own-a) [data-mb-chip] { --chip-clear: var(--mb-surface); }" in loud


def test_the_build_refuses_what_the_check_refuses(tmp_path: Path) -> None:
    assert built_styles(tmp_path, PALETTE) is None
    (tmp_path / FILE).write_text(GOOD)
    assert built_styles(tmp_path, PALETTE) == served(read(GOOD).rules)
    (tmp_path / FILE).write_text(f"{GOOD}.a {{ display: none }}")
    with pytest.raises(RefusalError) as refused:
        built_styles(tmp_path, PALETTE)
    [found] = refused.value.refusals
    assert found.code == "styles.hides"
    assert found.field.startswith(f"{FILE}:{GOOD.count(chr(10)) + 1} ")


def test_the_file_is_a_regular_utf8_file_within_its_size(tmp_path: Path) -> None:
    path = tmp_path / FILE

    def code() -> str:
        [found] = check_styles(tmp_path, PALETTE)[1]
        return found.code

    path.write_bytes(b".a { padding: 0 } /* \xff */")
    assert code() == "styles.file"
    path.write_text("/*" + "x" * DEFAULTS.max_bytes + "*/")
    assert code() == "styles.too_large"
    path.unlink()
    (tmp_path / "other.css").write_text(GOOD)
    path.symlink_to("other.css")
    assert code() == "styles.file"
    path.unlink()
    path.mkdir()
    assert code() == "styles.file"


def test_a_class_is_one_of_the_file_or_a_box_of_the_kit() -> None:
    sheet = read(GOOD)
    page = {
        "class": "summary-panel",
        "sections": [
            {
                "class": ["mb-card", "sumary-panel"],
                "blocks": [{"prose": {"text": "x", "class": "mb-kpi"}}],
            }
        ],
    }
    layout = {
        "top": [{"row": "bar", "class": "mb-bar"}],
        "settings": {"title": {"class": "mb-bar"}},
        "phone": {"body": {"columns": [{"name": "main", "span": 6, "class": "nope"}]}},
    }
    found = class_problems(
        sheet, [*page_uses("pages/a.yml", page), *layout_uses("layouts/a.yml", layout)]
    )
    assert [(each.file, each.value, each.code) for each in found] == [
        ("pages/a.yml", "sumary-panel", "styles.class_unknown"),
        ("pages/a.yml", "mb-kpi", "styles.class_unknown"),
        ("layouts/a.yml", "mb-bar", "styles.class_unknown"),
        ("layouts/a.yml", "nope", "styles.class_unknown"),
    ]
    assert found[0].suggestion == "summary-panel"
    [none] = class_problems(None, [Use("pages/a.yml", ("class",), ("headline",))])
    assert none.suggestion == f"Add a rule .headline {{ ... }} to {FILE}"


def test_the_notes_never_fail_a_check() -> None:
    sheet = read(".a .mb-kpi-value { font-size: var(--mb-type-title) } .b { gap: 0 }")
    notes = class_notes(sheet, [Use("pages/a.yml", ("class",), ("a",))])
    assert [(each.code, each.value) for each in notes] == [
        ("styles.class_unused", ".b"),
        ("styles.overrides_kit", "font-size"),
    ]
    assert {each.severity for each in notes} == {"warning"}


def test_the_list_never_allows_what_it_refuses() -> None:
    listed = table()
    names = {name for each in listed["refused"] for name in each["names"]}
    assert not names & set(allowed())
    for each in listed["refused"]:
        assert each["why"] and each["use"]
        for name, values in each.get("values", {}).items():
            assert not set(values) & set(allowed().get(name, {}).get("words", ()))
    # Nothing that could load, compute or fade is a word of any property.
    assert not re.search(r"url|calc|revert|unset", json.dumps(listed["allowed"]))
