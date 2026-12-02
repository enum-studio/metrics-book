"""The nearest colour that passes a rule, found by stepping OKLCH from the colour that
fails it, so the hue stays and an agent can offer the change to a person."""

from collections.abc import Callable, Iterator

from metrics_book.palettes.colour import contrast, oklch, to_hex

LIGHTNESS_STEP = 0.005
CHROMA_STEP = 0.005
STEPS = 200


def nearest(colour: str, axis: str, passes: Callable[[str], bool]) -> str | None:
    """The first colour that passes on the way out from colour along axis, which is
    "lightness" (either way, nearer first) or "chroma" (more only), or None."""
    lightness, chroma, hue = oklch(colour)
    for step in range(1, STEPS + 1):
        for candidate in _around(axis, lightness, chroma, hue, step):
            if passes(candidate):
                return candidate
    return None


def _around(
    axis: str, lightness: float, chroma: float, hue: float, step: int
) -> Iterator[str]:
    if axis == "chroma":
        yield to_hex(lightness, chroma + step * CHROMA_STEP, hue)
        return
    for sign in (1, -1):
        shifted = lightness + sign * step * LIGHTNESS_STEP
        if 0 <= shifted <= 1:
            yield to_hex(shifted, chroma, hue)


def nearest_passing(colour: str, minimum: float, against: str) -> str | None:
    """The nearest colour to colour at its hue and chroma whose contrast on against
    is at least minimum."""
    return nearest(colour, "lightness", lambda c: contrast(c, against) >= minimum)
