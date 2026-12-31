"""Colour maths for the palette rules: WCAG contrast, OKLab and OKLCH, and colour-blind
vision by Machado, Oliveira and Fernandes (2009) at severity 1.0.

A port of the dataviz method's reference validator; tests/palettes pins its numbers.
"""

import math

Triple = tuple[float, float, float]

# Machado et al. (2009) at severity 1.0, applied to linear RGB.
MACHADO = {
    "protan": (
        (0.152286, 1.052583, -0.204868),
        (0.114503, 0.786281, 0.099216),
        (-0.003882, -0.048116, 1.051998),
    ),
    "deutan": (
        (0.367322, 0.860646, -0.227968),
        (0.280085, 0.672501, 0.047413),
        (-0.011820, 0.042940, 0.968881),
    ),
}


def _srgb(colour: str) -> Triple:
    return (
        int(colour[1:3], 16) / 255,
        int(colour[3:5], 16) / 255,
        int(colour[5:7], 16) / 255,
    )


def _to_linear(value: float) -> float:
    return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4


def _linear(colour: str) -> Triple:
    r, g, b = _srgb(colour)
    return _to_linear(r), _to_linear(g), _to_linear(b)


def over(colour: str, behind: str) -> str:
    """A #rrggbbaa colour drawn over a solid one, as a browser mixes it (in sRGB).
    A colour with no alpha is returned as it is."""
    if len(colour) != 9:
        return colour
    alpha = int(colour[7:], 16) / 255
    mixed = (
        round(255 * (alpha * top + (1 - alpha) * under))
        for top, under in zip(_srgb(colour), _srgb(behind), strict=True)
    )
    return "#" + "".join(f"{value:02x}" for value in mixed)


def contrast(first: str, second: str) -> float:
    """The WCAG contrast ratio of two solid colours."""
    high, low = sorted((luminance(first), luminance(second)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def _oklab(rgb: Triple) -> Triple:
    r, g, b = rgb
    long = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) ** (1 / 3)
    medium = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) ** (1 / 3)
    short = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) ** (1 / 3)
    return (
        0.2104542553 * long + 0.7936177850 * medium - 0.0040720468 * short,
        1.9779984951 * long - 2.4285922050 * medium + 0.4505937099 * short,
        0.0259040371 * long + 0.7827717662 * medium - 0.8086757660 * short,
    )


def oklch(colour: str) -> Triple:
    """OKLCH lightness, chroma and hue (radians)."""
    lightness, a, b = _oklab(_linear(colour))
    return lightness, math.hypot(a, b), math.atan2(b, a)


def linear_rgb(lightness: float, chroma: float, hue: float) -> Triple:
    """Linear sRGB at an OKLCH point, not clipped: a channel outside 0 to 1 is
    outside the gamut."""
    a, b = chroma * math.cos(hue), chroma * math.sin(hue)
    long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
    medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
    short = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3
    return (
        4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
        -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
        -0.0041960863 * long - 0.7034186147 * medium + 1.7076147010 * short,
    )


def in_gamut(lightness: float, chroma: float, hue: float) -> bool:
    return all(-1e-6 <= v <= 1 + 1e-6 for v in linear_rgb(lightness, chroma, hue))


def fit(lightness: float, chroma: float, hue: float) -> float:
    """The most chroma, up to chroma, at which the point is inside sRGB."""
    if in_gamut(lightness, chroma, hue):
        return chroma
    low, high = 0.0, chroma
    for _ in range(24):
        middle = (low + high) / 2
        inside = in_gamut(lightness, middle, hue)
        low, high = (middle, high) if inside else (low, middle)
    return low


def luminance(colour: str) -> float:
    """WCAG relative luminance of a solid colour."""
    r, g, b = _linear(colour)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def to_hex(lightness: float, chroma: float, hue: float) -> str:
    """The sRGB colour at an OKLCH point, clipped into the gamut."""
    linear = linear_rgb(lightness, chroma, hue)

    def encode(value: float) -> int:
        value = max(0.0, min(1.0, value))
        encoded = (
            12.92 * value if value <= 0.0031308 else 1.055 * value ** (1 / 2.4) - 0.055
        )
        return round(255 * encoded)

    return "#" + "".join(f"{encode(value):02x}" for value in linear)


def tone_of(colour: str) -> float:
    """CIELAB L* of a solid colour: Material's tone."""
    y = luminance(colour)
    return 116 * (y ** (1 / 3) if y > 216 / 24389 else (24389 / 27 * y + 16) / 116) - 16


def at_tone(tone: float, chroma: float, hue: float) -> str:
    """The colour of a tone at a hue, with as much of chroma as sRGB holds there."""
    if tone >= 100:
        return "#ffffff"
    if tone <= 0:
        return "#000000"
    low, high = 0.0, 1.0
    for _ in range(40):
        middle = (low + high) / 2
        found = to_hex(middle, fit(middle, chroma, hue), hue)
        low, high = (middle, high) if tone_of(found) < tone else (low, middle)
    return to_hex(high, fit(high, chroma, hue), hue)


def _seen(colour: str, vision: str | None) -> Triple:
    rgb = _linear(colour)
    if vision is None:
        return rgb
    r, g, b = (
        max(0.0, min(1.0, sum(m * c for m, c in zip(row, rgb, strict=True))))
        for row in MACHADO[vision]
    )
    return r, g, b


def separation(first: str, second: str, vision: str | None = None) -> float:
    """OKLab distance times 100, under protan or deutan vision or, with none, normal."""
    return 100 * math.dist(_oklab(_seen(first, vision)), _oklab(_seen(second, vision)))
