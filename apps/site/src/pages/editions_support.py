"""The built site on two days, for the tests: the day it was built for, in dist/,
and the last day on which a page goes live (scripts/editions.mjs).

Every page scheduled for later stands in the last day's site, so a test that
reads it checks a page before its day comes. The days are the build's own and
never the clock's, so no test turns red because a day has passed.
"""

import json
import re
from pathlib import Path

SITE = Path(__file__).parents[2]
DIST = SITE / "dist"
EDITIONS = SITE / "editions"
BUILT = json.loads((EDITIONS / "editions.json").read_text())
DAY: str = BUILT["day"]
LAST = EDITIONS / BUILT["editions"][-1] if BUILT["editions"] else DIST


def is_live(page: Path) -> bool:
    """Whether a file of src/content is live on the build's day. A comparison
    names no day and always is."""
    head = page.read_text().split("---\n", 2)[1]
    published = re.search(r"^published: ([\d-]+)$", head, re.M)
    return published is None or published[1] <= DAY


def on_last_day(file: Path) -> Path:
    """The file served on the last day for this one of dist/: the edition's own,
    or else today's."""
    later = LAST / file.relative_to(DIST)
    return later if later.exists() else file


def last_pages() -> dict[Path, Path]:
    """Every page of the last day's site: where it stands in dist/, or would,
    and the file it is read from."""
    places = {
        DIST / page.relative_to(folder)
        for folder in {DIST, LAST}
        for page in folder.rglob("*.html")
    }
    return {place: on_last_day(place) for place in sorted(places)}
