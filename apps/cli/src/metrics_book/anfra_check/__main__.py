"""python -m metrics_book.anfra_check PATH...

Prints one line for each failure, `file:line: what to fix`, and exits 1 if there
is any. Each PATH is a changed file; the check runs on the semantic root it is
in (metrics_book.semantic_roots) and ignores a path in none. A root is checked
once, however many of its files changed. It needs Docker and the anfra image
pulled, and says so when it does not have them.
"""

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict
from pathlib import Path

from metrics_book.anfra_check.check import check_root, config_findings
from metrics_book.anfra_check.container import AnfraCheckError, stop_on_sigterm
from metrics_book.semantic_roots import semantic_root_of


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.anfra_check", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    parser.add_argument(
        "--dialect", help="compile golden queries offline in this SQL dialect"
    )
    parser.add_argument(
        "--config-only",
        action="store_true",
        help="Check core-owned repo settings without starting anfra",
    )
    arguments = parser.parse_args(argv)
    stop_on_sigterm()
    paths: list[Path] = arguments.paths

    roots = dict.fromkeys(root for path in paths if (root := semantic_root_of(path)))
    try:
        findings = [
            finding
            for root in roots
            for finding in (
                config_findings(root)
                if arguments.config_only
                else check_root(root, arguments.dialect)
            )
        ]
    except AnfraCheckError as error:
        print(error)
        return 1
    for finding in findings:
        if finding.refusal is None:
            print(finding)
        else:
            print(
                json.dumps(
                    {
                        "file": str(finding.file),
                        "line": finding.line,
                        "what": finding.message,
                        **asdict(finding.refusal),
                    }
                )
            )
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
