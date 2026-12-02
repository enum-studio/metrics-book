import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.conventions.check import check
from metrics_book.conventions.load import load_conventions
from metrics_book.output.refusal import RefusalError


def main() -> int:
    parser = argparse.ArgumentParser(description="Check generated conventions.")
    parser.add_argument("paths", nargs="*", type=Path, default=[Path.cwd()])
    roots = dict.fromkeys(
        root
        for path in parser.parse_args().paths
        if (root := project_root(path.absolute())) is not None
    )
    failed = False
    for root in roots:
        try:
            check(root)
            loaded = load_conventions(root)
        except RefusalError as error:
            failed = True
            for refusal in error.refusals:
                file = str(root / refusal.field.split(":")[0])
                print(json.dumps({"file": file, **asdict(refusal)}))
            continue
        # A note passes: printed for the agent, with the check still at 0.
        for note in loaded.notes if loaded else ():
            print(json.dumps({"file": str(root / "conventions.yml"), **asdict(note)}))
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
