"""Write the `mb help components` topic from the kit's manifest,
packages/kit/components.yml; with --check change nothing, say what differs and
exit 1 if anything does.

    uv run python apps/cli/scripts/sync_components_topic.py [--check]
"""

import argparse
import sys
from pathlib import Path

from metrics_book import help_topics
from metrics_book.kit.components import topic

DESTINATION = Path(help_topics.__file__).with_name("components.md")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="change nothing")
    check = parser.parse_args().check
    expected = topic()
    current = DESTINATION.read_text() if DESTINATION.is_file() else None
    if current == expected:
        return 0
    if check:
        print(f"{DESTINATION.name} differs from packages/kit/components.yml")
        return 1
    DESTINATION.write_text(expected)
    return 0


if __name__ == "__main__":
    sys.exit(main())
