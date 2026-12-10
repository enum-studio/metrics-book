"""Refuse an unsafe declared app in access/apps.yml.

A declared app signs a person in with PKCE and calls /api/v1 as them, so a
redirect URI or origin that is not https, a wildcard, an origin with a path and
a scope that writes are each refused with a code of their own. A file the
schema refuses is project_files' to report."""

import argparse
import json
import sys
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.apps import FILE, app_problems


def apps_findings(home: Path) -> list[dict[str, object]]:
    path = home / FILE
    if not path.is_file():
        return []
    try:
        document = parse_yaml(FILE, path.read_text(newline=""))
        validate(FILE, document, "apps")
    except (ProjectError, OSError):
        return []
    return [
        {
            "file": str(path),
            "line": 0,
            "what": problem.rule,
            "code": problem.code,
            "field": problem.field,
            "value": problem.value,
            "rule": problem.rule,
            "suggestion": problem.suggestion,
        }
        for problem in app_problems(document)
    ]


def _declares_apps(path: Path) -> bool:
    home = project_root(path)
    return home is not None and (home / FILE).is_file()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.apps", description=__doc__
    )
    parser.add_argument("paths", nargs="*", type=Path, default=[Path.cwd()])
    paths: list[Path] = parser.parse_args(argv).paths
    homes = dict.fromkeys(
        home for path in paths if (home := project_root(path.absolute()))
    )
    findings = [finding for home in homes for finding in apps_findings(home)]
    for finding in findings:
        print(json.dumps(finding))
    return int(bool(findings))


register(
    Check(
        "declared_apps",
        "access",
        words("{python} -m metrics_book.checks.apps {files}"),
        _declares_apps,
        required=True,
    )
)

if __name__ == "__main__":
    sys.exit(main())
