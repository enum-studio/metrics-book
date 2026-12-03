"""Writes the favicon.ico and apple-touch-icon.png that metricsbook.io and the
docs serve beside their favicon.svg, from packages/tokens/tile.svg, through the
same drawing `mb build` uses for a project's icons (brand.icons.tile_files).

A browser that takes no SVG favicon asks for the ICO, and iOS for the touch
icon, so both sites show the same filled tile on every tab. With --check it
changes nothing, lists what differs, and exits 1 if anything does.

    uv run python apps/cli/scripts/site_icons.py [--check]
"""

import argparse
import sys
from pathlib import Path

from metrics_book.brand.icons import tile_files

ROOT = Path(__file__).resolve().parents[3]
TILE = ROOT / "packages/tokens/tile.svg"
FOLDERS = (ROOT / "apps/site/public", ROOT / "apps/docs/public")


def wanted() -> dict[Path, bytes]:
    """Every file this script writes, by path, with what it holds."""
    files = tile_files(TILE.read_bytes())
    return {folder / name: data for folder in FOLDERS for name, data in files.items()}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--check", action="store_true", help="change nothing")
    check = parser.parse_args().check
    files = wanted()
    stale = [
        p for p, data in files.items() if not p.is_file() or p.read_bytes() != data
    ]
    for path in stale:
        print(path.relative_to(ROOT))
        if not check:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(files[path])
    return 1 if check and stale else 0


if __name__ == "__main__":
    sys.exit(main())
