"""Which colours the app's sidebar is drawn in (components.rail.style): light and dark
are the palette's own modes, and brand, the default, is a deep sidebar in the brand's
colour. What is asked for resolves here to the light or dark the app knows, and to the
colours palette.css holds for it (docs/design/palettes.md)."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace

from metrics_book.brand import Settings
from metrics_book.brand.check import on_grounds
from metrics_book.brand.look import modes_of, with_defaults
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import Palette, on_dark, rules, sidebar
from metrics_book.palettes.brand_sidebar import derive, tint
from metrics_book.palettes.resolve import PaletteError

BRAND = "brand"
FIELD = "brand.components.rail.style"
LIGHT = "`components: { rail: { style: light } }`"


@dataclass(frozen=True)
class Rail:
    """What the project asks for, and what it gets."""

    asked: str
    # Whether the project sets the style itself.
    own: bool
    # light or dark, as brand.json holds it.
    style: str
    # Every mode palette.css holds.
    colours: Palette
    # The sidebar's roles by mode, where they are made from the brand.
    derived: Palette = field(default_factory=dict)
    # Light mode's ground under the sheet.
    tint: str | None = None
    # Why the sidebar cannot take the brand's colour.
    problem: Refusal | None = None

    def refusals(self) -> list[Refusal]:
        """The problem, where the project asks for the brand's colour itself."""
        return [self.problem] if self.problem and self.own else []

    def warnings(self) -> list[Refusal]:
        """The problem, where the brand's colour is only the default: the sidebar is
        then light, as before there was one."""
        if not self.problem or self.own:
            return []
        rule = f"{self.problem.rule}; until then the sidebar is drawn light"
        return [replace(self.problem, rule=rule)]


def resolve_rail(
    settings: Settings,
    files: Mapping[str, bytes],
    drawn: Palette,
    whole: Callable[[], Palette] | None,
) -> Rail:
    """The sidebar of these brand settings. drawn holds the modes the checks measure
    (look.drawn_modes); whole resolves both modes, for a dark sidebar under light only,
    or is None where the palette is not yet a file and cannot be read."""
    components = settings.get("components")
    given = components.get("rail") if isinstance(components, dict) else None
    own = isinstance(given, dict) and given.get("style") is not None
    asked = str(with_defaults(settings)["components"]["rail"]["style"])
    if asked != BRAND:
        return Rail(asked, own, asked, drawn)
    light = Rail(asked, own, "light", drawn)
    offered = modes_of(settings)
    named = sidebar(drawn[offered[0]])
    if named and not on_dark(named):
        return light
    if "dark" not in drawn and whole is not None:
        # What the sidebar does not name, such as a chart colour, is dark mode's there.
        try:
            drawn = whole()
        except PaletteError as error:
            return replace(light, problem=_no_dark(error.refusal))
        if found := rules.check({"dark": drawn["dark"]}):
            return replace(light, problem=_no_dark(found[0].refusal))
    derived = (
        {}
        if named
        else {mode: derive(mode, colours["accent"]) for mode, colours in drawn.items()}
    )
    grounds = [
        ground
        for mode in offered
        for ground in (
            [derived[mode]["surface"], derived[mode]["sidebar-glow"]]
            if derived
            else [sidebar(drawn[mode])["surface"]]
        )
    ]
    if problem := on_grounds(files, grounds):
        return replace(light, problem=problem)
    beside = tint(drawn["light"]) if "light" in offered else None
    return Rail(asked, own, "dark", drawn, derived, beside)


def _no_dark(cause: Refusal) -> Refusal:
    """The dark role a dark sidebar misses, as a problem of the sidebar."""
    return Refusal(
        codes.BRAND_RAIL_PALETTE,
        FIELD,
        f"{cause.field}: {cause.value}",
        f"dark roles that pass the palette rules ({cause.rule})",
        f"add a `dark:` section or `extends` to the palette, or set {LIGHT}",
    )
