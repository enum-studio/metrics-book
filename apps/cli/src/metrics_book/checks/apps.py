"""Refuse an unsafe declared app: a frontend in access/apps.yml, or an app with
its own backend in apps/<name>.yml.

A declared app signs a person in with PKCE and calls /api/v1 as them, so a
redirect URI or origin that is not https, a wildcard, an origin with a path and
a scope that writes are each refused with a code of their own. A file the
schema refuses is project_files' to report.

An app with its own backend gets a person's token and says which roles hold its
permissions, so apps/ and handlers/ need an owner in CODEOWNERS, and every name
an app file uses exists. `--app-files` runs these rules, which mb check does as
the check `app_files`; a warning never fails it."""

import argparse
import json
import sys
from collections.abc import Iterator
from pathlib import Path

import yaml

from metrics_book.checks.domains import _git, _merge_base
from metrics_book.checks.files import project_root
from metrics_book.checks.planning import remembered
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.definition_digest import definition_excluded
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.app_files import (
    FOLDER,
    GOALS,
    HANDLERS,
    SCHEMA,
    AppFile,
    AppFileProblem,
    app_file_problems,
    feed_type_problems,
    read_app_files,
)
from metrics_book.project.apps import FILE, app_problems
from metrics_book.project.assistant_tools import refused_code
from metrics_book.project.codeowners import (
    CODEOWNERS_PATHS,
    Ownership,
    git,
    parse_ownership,
    protected_commit,
    read_ownership,
)
from metrics_book.project.domain_exposure import POLICIES
from metrics_book.project.pages import load_shell, menu_entries
from metrics_book.project.parts import app_screen
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import Document, read_document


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


def _held(home: Path, folder: str) -> bool:
    """Whether a reviewed folder holds a file or a submodule; .gitkeep only keeps
    it in git."""
    base = home / folder
    return (
        base.is_symlink()
        or any(
            each.name != ".gitkeep"
            and not definition_excluded(each.relative_to(home).as_posix())
            and (each.is_symlink() or not each.is_dir())
            for each in base.rglob("*")
        )
        or _has_submodule(home, folder)
    )


def _has_submodule(home: Path, folder: str) -> bool:
    """Whether git has a submodule at or below folder. Its folder on disk stays
    empty until somebody fetches it."""
    try:
        entries = git(home, "ls-files", "--stage", "-z", "--", folder)
    except RefusalError:
        return False  # Without a repository there is no submodule.
    return any(entry.startswith(b"160000 ") for entry in entries.split(b"\0"))


@remembered
def _has_app_files(home: Path) -> bool:
    """Whether the project has an app or a handler, or lists an app in shell.yml."""
    if any(_held(home, folder) for folder in (FOLDER, HANDLERS)):
        return True
    try:
        shell = load_shell(home)
    except (ProjectError, RefusalError, OSError, UnicodeError, yaml.YAMLError):
        # A shell that does not read is project_files' to report.
        return False
    return any(map(app_screen, shell.get("parts", {}).values())) or any(
        isinstance(entry, dict) and entry.get("app", GOALS) != GOALS
        for group in shell.get("groups", [])
        for _, entry, _ in menu_entries(group)
    )


def _uses_app_files(path: Path) -> bool:
    home = project_root(path)
    return home is not None and _has_app_files(home)


def _finding(problem: Problem) -> dict[str, object]:
    return {
        "file": str(problem.path),
        "line": problem.line,
        "what": problem.what,
        "code": problem.code,
        "field": problem.field,
        "value": problem.value
        if isinstance(problem.value, (str, int, float))
        else None,
        "rule": problem.rule,
        "suggestion": problem.suggestion,
        **({"severity": "warning"} if problem.severity == "warning" else {}),
    }


def _refused(path: Path, error: RefusalError) -> Iterator[dict[str, object]]:
    for each in error.refusals:
        yield {
            "file": str(path),
            "line": 0,
            "what": each.rule,
            "code": each.code,
            "field": each.field,
            "value": each.value,
            "rule": each.rule,
            "suggestion": each.suggestion,
        }


def owner_findings(
    home: Path, protected_base: str | None = None
) -> Iterator[dict[str, object]]:
    """apps/ and handlers/ each need an owner once they hold a file: a line there
    gives a role a right, or sends a person's token to a new address."""
    folders = [folder for folder in (FOLDER, HANDLERS) if _held(home, folder)]
    if not folders:
        return
    path = next(
        (home / each for each in CODEOWNERS_PATHS if (home / each).is_file()),
        home / CODEOWNERS_PATHS[0],
    )
    relative = path.relative_to(home).as_posix()
    try:
        ownership = parse_ownership(
            path.read_bytes() if path.is_file() else b"", relative
        )
    except RefusalError as error:
        yield from _refused(path, error)
        return
    owners = frozenset(owner for rule in ownership.rules for owner in rule.owners)
    operator = next(iter(sorted(owners)), "@<owner>")
    owned = []
    for folder in folders:
        if _has_submodule(home, folder):
            # An owner of /apps/ is not asked when a pointer named apps moves.
            rule = (
                f"{folder}/ holds its files itself, so each change to them is reviewed"
            )
            yield {
                "file": str(path),
                "line": 0,
                "what": rule,
                "code": codes.APPS_OWNER_MISSING,
                "field": relative,
                "value": f"a submodule in {folder}/",
                "rule": rule,
                "suggestion": f"Remove the submodule and add its files to {folder}/",
            }
        elif _covered(ownership, owners, folder):
            owned.append(folder)
        else:
            rule = (
                f"{folder}/ has files, so {relative} names its owner, including "
                "after later lines"
            )
            yield {
                "file": str(path),
                "line": 0,
                "what": rule,
                "code": codes.APPS_OWNER_MISSING,
                "field": relative,
                "value": f"/{folder}/",
                "rule": rule,
                "suggestion": f"Add '/{folder}/ {operator}' as the last line of "
                f"{relative}, with the person or team who reviews it",
            }

    yield from _unreviewed_owners(home, path, ownership, owned, protected_base)


def _covered(ownership: Ownership, owners: frozenset[str], folder: str) -> bool:
    try:
        ownership.require_data_owners(owners, (f"{folder}/",))
    except RefusalError:
        return False
    return True


def _unreviewed_owners(
    home: Path,
    path: Path,
    ownership: Ownership,
    folders: list[str],
    protected_base: str | None,
) -> Iterator[dict[str, object]]:
    """Folders whose owner the protected branch does not know. One change could
    otherwise add an app and name its own author as the reviewer."""
    if not folders:
        return

    def finding(
        value: str, rule: str, suggestion: str, **more: str
    ) -> dict[str, object]:
        return {
            "file": str(path),
            "line": 0,
            "what": rule,
            "code": codes.APPS_OWNER_UNREVIEWED,
            "field": ownership.effective_file,
            "value": value,
            "rule": rule,
            "suggestion": suggestion,
            **more,
        }

    named = " and ".join(f"/{folder}/" for folder in folders)
    try:
        if below := git(home, "rev-parse", "--show-prefix").strip():
            place = below.decode(errors="replace")
            yield finding(
                place,
                "GitHub reads only the repository's own CODEOWNERS file, so the one in "
                f"{place} asks nobody to review {named}",
                f"Name an owner for {place} in the repository's own CODEOWNERS",
                severity="warning",
            )
            return
        tip = protected_commit(home, protected_base)
    except RefusalError as error:
        if protected_base is not None:
            yield from _refused(path, error)
            return
        yield finding(
            str(error.refusals[0].value),
            "Without the protected branch nobody can tell whether it knew the owner "
            f"of {named} before this change",
            "On the branch of the change, in a full checkout, run "
            "mb check --protected-base BRANCH with the branch reviews merge into",
            severity="warning",
        )
        return
    try:
        # The tip, not the fork point: GitHub asks the owners the branch names now.
        before = read_ownership(home, revision=tip)
    except RefusalError as error:
        yield from _refused(path, error)
        return
    known = frozenset(owner for rule in before.rules for owner in rule.owners)
    places = dict.fromkeys((before.effective_file, ownership.effective_file))
    unowned = next((each for each in places if not before.owners_for(each)), None)
    current = _holds(home, tip)
    for folder in folders:
        # A folder that was there without an owner is judged as a new one.
        there = f"{folder}/" not in before.absent_paths
        if there and _covered(before, known, folder):
            continue
        if unowned is not None or not _covered(ownership, known, folder):
            yield finding(
                f"/{folder}/" if unowned is None else f"/{unowned}",
                f"A new {folder}/ is owned by someone the protected branch already "
                "names, in a CODEOWNERS file with an owner",
                f"Merge the owner of /{folder}/ first, then add the folder"
                if unowned is None
                else f"Merge an owner for /{unowned} and /{folder}/ first, then add "
                "the folder",
            )
        elif not current:
            yield finding(
                f"/{folder}/",
                f"A change that adds {folder}/ starts from the protected branch as it "
                "is now, so both name the same owners",
                "Merge the protected branch into this one, then run mb check again",
            )


def _holds(home: Path, commit: str) -> bool:
    """Whether HEAD has this commit in its history."""
    try:
        git(home, "merge-base", "--is-ancestor", commit, "HEAD")
    except RefusalError:
        return False
    return True


def policy_findings(home: Path) -> Iterator[dict[str, object]]:
    """The policies that decide an app; without them Cerbos denies every app."""
    for name in ("app", "app_permission", "app_service"):
        path = home / POLICIES / f"{name}.yaml"
        if not path.is_file():
            rule = f"Cerbos decides an app by its {name} policy, and denies without it"
            yield {
                "file": str(path),
                "line": 0,
                "what": rule,
                "code": codes.APPS_POLICIES_OUTDATED,
                "field": "access.policies",
                "value": path.name,
                "rule": rule,
                "suggestion": "mb access policies sync --dry-run",
            }


def _read(
    home: Path,
) -> tuple[list[AppFile], list[dict[str, object]], dict[Path, Document]]:
    """The app files that keep their schema, and what is wrong with the others."""
    apps: list[AppFile] = []
    findings: list[dict[str, object]] = []
    documents: dict[Path, Document] = {}
    for name, path, source in read_app_files(home):
        try:
            parse_yaml(path.name, source)
            document = read_document(path, source)
        except ProjectError as error:
            findings.append(
                {
                    "file": str(path),
                    "line": 0,
                    "what": str(error),
                    "code": codes.APPS_INVALID,
                    "field": path.relative_to(home).as_posix(),
                    "value": None,
                    "rule": "An app file is valid YAML",
                    "suggestion": "Fix the YAML the message names",
                }
            )
            continue
        documents[path] = document
        problems = document.schema_problems(SCHEMA)
        findings += [
            {
                **_finding(each),
                "code": refused_code(each.field, each.value, codes.APPS_INVALID),
                "rule": each.what,
            }
            for each in problems
        ]
        if not problems:
            apps.append(AppFile(name, path, document.value, source))
    return apps, findings, documents


def app_file_findings(
    home: Path, protected_base: str | None = None
) -> list[dict[str, object]]:
    """Every problem of the project's apps, each on its line."""
    findings = list(owner_findings(home, protected_base))
    try:
        apps, invalid, documents = _read(home)
        findings += invalid
        if documents:
            findings += policy_findings(home)
        semantic = home / "semantic"
        blocks = read_repo(semantic) if semantic.is_dir() else ()
        # An invalid file is still an app: shell.yml may name it.
        broken = {path.stem for path in (home / FOLDER).glob("*.yml")} - {
            app.name for app in apps
        }
        problems = [
            each
            for each in app_file_problems(home, apps, blocks)
            if not (each.code == codes.APPS_UNKNOWN_APP and each.value in broken)
        ]
        shell = home / "shell.yml"
        if any(each.path == shell for each in problems):
            documents[shell] = read_document(shell, shell.read_text(newline=""))
    except (ProjectError, RefusalError, AmlReadError, OSError, yaml.YAMLError) as error:
        # The project_files and semantic checks report the file that does not read.
        # Nothing here was proved, so this check fails with them.
        return [
            *findings,
            {
                "file": str(home),
                "line": 0,
                "what": f"the apps cannot be checked: {error}",
                "code": codes.APPS_INVALID,
                "field": FOLDER,
                "value": None,
                "rule": "Apps are checked against project files that read",
                "suggestion": "Fix the file the message names, then run mb check again",
            },
        ]
    if base := _merge_base(home):
        for app in apps:
            problems += _feed_changes(home, base, app)
    return findings + [_located(documents[each.path], each) for each in problems]


def _feed_changes(home: Path, base: str, app: AppFile) -> list[AppFileProblem]:
    if "feeds" not in app.document:
        return []
    earlier = _git(home, "show", f"{base}:./{FOLDER}/{app.path.name}")
    if earlier is None:
        return []
    try:
        before = parse_yaml(app.path.name, earlier)
    except ProjectError:
        return []
    return list(feed_type_problems(app, before)) if isinstance(before, dict) else []


def _located(document: Document, problem: AppFileProblem) -> dict[str, object]:
    return {
        "file": str(problem.path),
        "line": document.problem(problem.where, problem.rule).line,
        "what": f"{problem.field or problem.path.stem}: {problem.rule}",
        "code": problem.code,
        "field": problem.field or "name",
        "value": problem.value,
        "rule": problem.rule,
        "suggestion": problem.suggestion,
        **({"severity": "warning"} if problem.severity == "warning" else {}),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.apps", description=__doc__
    )
    parser.add_argument("paths", nargs="*", type=Path, default=[Path.cwd()])
    parser.add_argument("--app-files", action="store_true", help="check apps/")
    parser.add_argument("--protected-base", help="origin's branch reviews merge into")
    arguments = parser.parse_args(argv)
    paths: list[Path] = arguments.paths
    homes = dict.fromkeys(
        home for path in paths if (home := project_root(path.absolute()))
    )
    findings = [
        finding
        for home in homes
        for finding in (
            app_file_findings(home, arguments.protected_base)
            if arguments.app_files
            else apps_findings(home)
        )
    ]
    for finding in findings:
        print(json.dumps(finding))
    return int(any(finding.get("severity") != "warning" for finding in findings))


register(
    Check(
        "declared_apps",
        "access",
        words("{python} -m metrics_book.checks.apps {files}"),
        _declares_apps,
        required=True,
    )
)
register(
    Check(
        "app_files",
        "access",
        words("{python} -m metrics_book.checks.apps --app-files {files}"),
        _uses_app_files,
        required=True,
    )
)

if __name__ == "__main__":
    sys.exit(main())
