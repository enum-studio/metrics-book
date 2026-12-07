"""Render the PyPI page from the repository README; --check reports drift.

PyPI shows the wheel's readme with no repository around it, so a relative image
or link breaks there. This copies README.md and points every relative path at
GitHub, pinned to the release tag of the version in apps/cli/pyproject.toml:
images at raw.githubusercontent.com, links and in-page anchors at the README on
github.com. PyPI drops <picture>, so each one becomes its light <img>.
`release.py prepare` runs it after it sets the version.
"""

import argparse
import difflib
import re
import sys
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[3]
SOURCE = REPOSITORY / "README.md"
DESTINATION = REPOSITORY / "apps/cli/PYPI.md"
PYPROJECT = REPOSITORY / "apps/cli/pyproject.toml"
GITHUB = "https://github.com/enum-studio/metrics-book"
RAW = "https://raw.githubusercontent.com/enum-studio/metrics-book"
HEADER = (
    "<!-- Generated from README.md for the PyPI page. Edit README.md, then run:\n"
    "uv run python apps/cli/scripts/sync_pypi_readme.py -->\n\n"
)

PICTURE = re.compile(r"<picture>\s*(?:<source[^>]*>\s*)*(<img[^>]*>)\s*</picture>")
SRC = re.compile(r'(<img[^>]*\bsrc=")([^"]+)(")')
# A Markdown link or image target, not a footnote: ](target) or ](target "title").
LINK = re.compile(r"(\]\()([^)\s]+)((?:\s+\"[^\"]*\")?\))")
ABSOLUTE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|//)", re.IGNORECASE)


def version() -> str:
    match = re.search(r'^version = "([^"]+)"', PYPROJECT.read_text(), re.MULTILINE)
    if not match:
        raise RuntimeError(f"{PYPROJECT}: no version line")
    return match.group(1)


def render(readme: str, release: str) -> str:
    tag = f"v{release}"

    def image(path: str) -> str:
        if ABSOLUTE.match(path):
            return path
        return f"{RAW}/{tag}/{path.removeprefix('./')}"

    def link(path: str) -> str:
        if ABSOLUTE.match(path):
            return path
        if path.startswith("#"):
            return f"{GITHUB}/blob/{tag}/README.md{path}"
        return f"{GITHUB}/blob/{tag}/{path.removeprefix('./')}"

    text = PICTURE.sub(lambda match: match.group(1), readme)
    text = SRC.sub(lambda m: m.group(1) + image(m.group(2)) + m.group(3), text)
    text = LINK.sub(lambda m: m.group(1) + link(m.group(2)) + m.group(3), text)
    return HEADER + text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--check", action="store_true", help="report drift, write nothing"
    )
    arguments = parser.parse_args()
    wanted = render(SOURCE.read_text(), version())
    current = DESTINATION.read_text() if DESTINATION.exists() else ""
    if arguments.check:
        if current == wanted:
            return 0
        sys.stdout.writelines(
            difflib.unified_diff(
                current.splitlines(keepends=True),
                wanted.splitlines(keepends=True),
                str(DESTINATION.relative_to(REPOSITORY)),
                "rendered",
            )
        )
        command = "uv run python apps/cli/scripts/sync_pypi_readme.py"
        print(f"apps/cli/PYPI.md is stale: run {command}", file=sys.stderr)
        return 1
    if current != wanted:
        DESTINATION.write_text(wanted)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
