"""python -m metrics_book.template_semantics PATH...

Builds the dev data of the template each PATH is in, then proves its metric tree and
golden queries on it: a line for each problem and a summary; exits 1 on a problem.
A template with neither is not built. Needs Docker and the anfra image."""

import argparse
import subprocess
import sys
from collections.abc import Sequence
from functools import partial
from pathlib import Path

from metrics_book.anfra_check.container import AnfraCheckError, stop_on_sigterm
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.aml import AmlReadError
from metrics_book.template_semantics.check import check_semantic


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="template_semantics", description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths: list[Path] = parser.parse_args(argv).paths
    stop_on_sigterm()

    roots = dict.fromkeys(r for p in paths if (r := semantic_root_of(p)))
    failed = False
    try:
        for root in roots:
            problems, summary = check_semantic(root, partial(build, root))
            print(*problems, f"{root.parent.name}: {summary}", sep="\n")
            failed |= bool(problems)
    except (AnfraCheckError, AmlReadError) as error:
        print(error)
        return 1
    return 1 if failed else 0


def build(root: Path) -> tuple[Path, list[Path]]:
    """Builds the dev data of the template that holds root; returns the file that
    serves its marts and the folders anfra needs for it, as its dev_anfra.py names
    them."""
    script = root / "scripts/dev_anfra.py"
    # A folder of its own, so the check never replaces the marts a running
    # dev preview serves from .metrics_book/state/dev/.
    checkout = root.resolve().parents[2]
    state = checkout / ".metrics_book/state/template-check" / root.parent.name
    said: dict[str, str] = {}
    for step in ("build", "database", "mounts"):
        run = [sys.executable, str(script), step, "--state", str(state)]
        answer = subprocess.run(
            run, capture_output=True, text=True, check=False, stdin=subprocess.DEVNULL
        )
        if answer.returncode:
            tail = "\n".join((answer.stdout + answer.stderr).splitlines()[-10:])
            raise AnfraCheckError(f"{script} {step} failed:\n{tail}")
        said[step] = answer.stdout.strip()
    return Path(said["database"]), [Path(line) for line in said["mounts"].splitlines()]


if __name__ == "__main__":
    sys.exit(main())
