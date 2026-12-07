"""Kit markers hide nothing: only the core's exact kit block is skipped by the
colour scan and left out of the template lock, so markers wrapped around a
report's own CSS cannot carry a colour or a change past either."""

from test_kit_block import HARBOR, stamped
from test_palette_reports import LOOK

from metrics_book.kit import block as kit
from metrics_book.palettes.render import strip_block
from metrics_book.palettes.reports import problems, stamp


def test_kit_markers_around_other_css_hide_nothing() -> None:
    text = stamped()
    # One declaration changed: no longer the core's kit block, so the report's own.
    altered = text.replace(
        "  background: var(--mb-surface);\n", "  background: #ff0000;\n", 1
    )
    found = problems(altered, "harbor", HARBOR, LOOK, kit=True)
    assert ("palette.report.colour", False) in [
        (f.refusal.code, f.warning) for f in found
    ]
    [warning] = [f for f in found if f.refusal.code.startswith("kit.")]
    assert warning.warning
    assert warning.what.startswith("has kit markers around its own CSS")
    assert "#ff0000" in strip_block(altered)
    # mb fmt leaves the foreign span for the scan and adds the current block.
    again = stamp(altered, "harbor", HARBOR, LOOK, kit=True) or ""
    assert "#ff0000" in again
    assert again.count(kit.block()) == 1


def test_a_kit_marker_with_a_known_body_but_a_forged_note_is_not_a_block() -> None:
    text = stamped()
    forged = text.replace(
        f"/* kit {kit.version()}: written by mb fmt from the core's kit; ",
        "/* kit 9.9.9: </style><script>; ",
        1,
    )
    lines = forged.splitlines()
    [(first, last)] = kit.spans(lines)
    assert not kit.is_kit(lines, first, last)
    assert "</style><script>" in strip_block(forged)
