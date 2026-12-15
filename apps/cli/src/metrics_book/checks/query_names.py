"""Refuse a capital letter in a name a query of a block or report gives a field.

In a project that declares a policy tag the api refuses every query whose plan
holds such a name, for everyone, because Postgres and DuckDB read a capital
differently (docs/decisions/masking_binding.md). So `explore { dimensions {
hasAccess: dim_members.has_access } }` must be `has_access:`.

It reads the AQL that is written out: each `explore { ... }` that starts a string
in `blocks/**/*.js` or a report in `semantic/apps/`, and each one in a file under
`pages/`. It cannot see a name a script puts together when it runs, anything
inside `${...}`, or an explore with text before it in its string. The api still
refuses those, with `invalid_query` and the name.
"""

import argparse
import json
import re
import sys
from collections.abc import Iterator
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import APPS, ProjectError
from metrics_book.project.policy_tags import POLICY_TAGS_FILE, load_policy_tags

# Where a project writes AQL for a screen, and the files it is written in.
SCRIPTS = {"blocks": {".js"}, APPS: {".html"}}
PAGES = {"pages": {".md", ".yml", ".yaml"}}
FOLDERS = SCRIPTS | PAGES
EXPLORE = re.compile(r"\bexplore\s*\{")
QUOTES = ("'", '"', "`")
# An escape, a quoted text, a comment, an interpolation's start, a name that is
# given (`name:`), any other word, or one character.
TOKEN = re.compile(
    r"""\\.|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|/\*.*?(?:\*/|\Z)|//[^\n]*|\$\{"""
    r"""|(?P<name>[^\W\d]\w*)\s*:(?!:)|\w+|.""",
    re.DOTALL,
)
RULE = (
    "In a project that declares a policy tag, a name a query gives a field is "
    "lower case with underscores: the api refuses any other for everyone"
)


def lower_name(name: str) -> str:
    """`tenureMonths` as `tenure_months`."""
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "_", name).lower()


def given_names(text: str, quoted_only: bool) -> Iterator[tuple[str, int]]:
    """Each name an explore in the text gives a field, with its line."""
    at = 0
    while start := EXPLORE.search(text, at):
        at = start.end()
        before = text[: start.start()].rstrip()[-1:]
        quote = before if before in QUOTES else None
        if quote is None and quoted_only:
            continue
        depth, skipping = 1, 0
        # `skipping` counts the open braces of an interpolation being passed over.
        while depth and at < len(text) and (skipping or text[at] != quote):
            token = TOKEN.match(text, at)
            assert token is not None
            at = token.end()
            word = token.group()
            if skipping:
                skipping += word.endswith("{") - (word == "}")
            elif word == "${":
                skipping = 1
            elif name := token["name"]:
                yield name, text.count("\n", 0, token.start()) + 1
            else:
                depth += (word == "{") - (word == "}")


def findings(root: Path) -> Iterator[dict[str, object]]:
    try:
        declared = bool(load_policy_tags(root))
    except ProjectError:
        declared = True  # the policy_tags check says what is wrong with the file
    if not declared:
        return
    for folder, suffixes in FOLDERS.items():
        for path in sorted((root / folder).rglob("*")):
            if path.suffix not in suffixes or path.is_symlink() or not path.is_file():
                continue
            text = path.read_text(errors="replace")
            for name, line in dict.fromkeys(given_names(text, folder in SCRIPTS)):
                if name == name.lower():
                    continue
                lower = lower_name(name)
                yield {
                    "file": str(path),
                    "line": line,
                    "what": f"The query names a column {name}, with a capital letter",
                    "code": codes.POLICY_TAGS_QUERY_NAME_CAPITAL,
                    "field": f"{path.relative_to(root).as_posix()}:{name}",
                    "value": name,
                    "rule": RULE,
                    "suggestion": f"Write {lower}, here and wherever the query's "
                    "sorts or the script reads the column",
                }


def project_of(path: Path) -> Path | None:
    """The project a changed file belongs to, when this check reads the file."""
    home = project_root(path)
    if home is None or path == home:
        return None
    inside = path.relative_to(home)
    read = inside == Path(POLICY_TAGS_FILE) or any(
        inside.is_relative_to(folder) and path.suffix in suffixes
        for folder, suffixes in FOLDERS.items()
    )
    return home if read else None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    roots = dict.fromkeys(
        root for path in paths if (root := project_of(path.absolute()))
    )
    found = [finding for root in roots for finding in findings(root)]
    for finding in found:
        print(json.dumps(finding))
    sys.stdout.flush()
    return int(bool(found))


register(
    Check(
        "query_names",
        "access",
        words("{python} -m metrics_book.checks.query_names {files}"),
        lambda path: project_of(path) is not None,
    )
)

if __name__ == "__main__":
    raise SystemExit(main())
