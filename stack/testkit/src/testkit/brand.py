"""A project's own font file for a test: a real font, so a browser draws it.

The file is the latin regular of IBM Plex Mono at the version the look's
packages pin (packages/tokens/package.json), read from the checkout's
installed packages, so nothing binary is committed and the file is the one
the lockfile names. A monospaced face draws a row of narrow letters far wider
than any sans-serif fallback, so a test can tell from a width which face drew.
"""

from testkit.cache import CHECKOUT

FONT_PACKAGE = CHECKOUT / "packages/tokens/node_modules/@fontsource/ibm-plex-mono"


def font_file() -> bytes:
    """The bytes of a woff2 font, for a project's brand/fonts/ folder."""
    return (FONT_PACKAGE / "files/ibm-plex-mono-latin-400-normal.woff2").read_bytes()
