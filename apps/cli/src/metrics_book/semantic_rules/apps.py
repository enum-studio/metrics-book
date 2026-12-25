"""The rules on the `_meta.yaml` files under a root's apps/ and the reports they list
(docs/decisions/semantic.md, Where things are) that apps_meta.schema.json cannot say:
each lists the apps of its own folder, an app is an .html file there, and every
.html file is listed in the nearest `_meta.yaml` above it. The schema says the rest.
"""

import base64
import binascii
import re
from collections.abc import Mapping, Sequence
from dataclasses import replace
from difflib import get_close_matches
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, NamedTuple

import yaml
from ada_url import URL

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.action_kinds import starts_from_nothing
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.pages import page_parameter
from metrics_book.semantic_roots import APPS_FOLDER, META_FILE, REPORT_SUFFIX
from metrics_book.semantic_rules.aml import AmlBlock, files_under
from metrics_book.semantic_rules.live_columns import WHERE_IT_WORKS
from metrics_book.semantic_rules.rules import (
    Problem,
    template_key_problem,
    template_tag_of,
)
from metrics_book.semantic_rules.terms import Document, invalid_yaml, read_document


class ReportHead(HTMLParser):
    def __init__(self, html: str, depth: int = 0) -> None:
        super().__init__(scripting=True)
        self.depth = depth
        self.markup_problems = [
            (
                html.count("\n", 0, match.start()) + 1,
                "report.ambiguous_comment",
                match[0],
            )
            for match in re.finditer(r"<!---?>|<!\[", html)
        ]
        self.values: dict[str, str] = {}
        self.in_head = False
        self.unpinned_scripts: list[int] = []
        self.feed(html)
        self.close()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(reversed(attrs))
        if (
            tag == "script"
            and any(attributes.get(key) for key in ("src", "href", "xlink:href"))
            and not valid_integrity(attributes.get("integrity") or "")
        ):
            self.unpinned_scripts.append(self.getpos()[0])
        if tag == "iframe" and (srcdoc := attributes.get("srcdoc")):
            line = self.getpos()[0]
            if self.depth >= 8:
                self.markup_problems.append((line, "report.srcdoc_depth", "iframe"))
            else:
                nested = ReportHead(srcdoc, self.depth + 1)
                self.unpinned_scripts.extend(line for _ in nested.unpinned_scripts)
                self.markup_problems.extend(
                    (line, code, value) for _, code, value in nested.markup_problems
                )
        if tag in {"head", "body"}:
            self.in_head = tag == "head"
        elif tag == "meta" and self.in_head:
            key = attributes.get("name") or attributes.get("property") or ""
            if key.lower() in {"description", "og:image"}:
                self.values[key.lower()] = (attributes.get("content") or "").strip()

    def handle_endtag(self, tag: str) -> None:
        if tag == "head":
            self.in_head = False


def valid_integrity(value: str) -> bool:
    for token in re.split(r"[\t\n\f\r ]+", value):
        match = re.fullmatch(r"sha(256|384|512)-([A-Za-z0-9+/]+={0,2})", token)
        if match:
            try:
                digest = base64.b64decode(match[2], validate=True)
            except binascii.Error:
                continue
            if len(digest) == int(match[1]) // 8:
                return True
    return False


class Declarable(NamedTuple):
    """What a report may declare: the project's actions, the record types on an
    entity and the entity pages. An action on an app's operation is none of them."""

    actions: list[str]
    records: list[str]
    pages: list[str]
    app_actions: Mapping[str, Mapping[str, Any]]


def entity_record_types(home: Path) -> list[str]:
    """The record types a script may read: by an entity's keys with `mb.records`, or
    listed by filter with `mb.recordList`, which also lists a type on a metric. A
    period type holds targets, which a list does not answer, so it is not one."""
    found = []
    for path in definition_inputs(home, "records"):
        try:
            record = read_document(path, path.read_text()).value
        except (OSError, yaml.YAMLError):
            continue  # The records check refuses a file that cannot be read.
        if not isinstance(record, dict):
            continue
        attach = record.get("attach")
        if isinstance(record.get("entity"), str) or (
            isinstance(attach, dict) and attach.get("date") != "period"
        ):
            found.append(path.stem)
    return sorted(found)


def _action_files(home: Path) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for path in definition_inputs(home, "actions"):
        try:
            action = parse_yaml(path.relative_to(home).as_posix(), path.read_text())
        except (OSError, UnicodeError, ProjectError):
            continue  # The actions check refuses a file that cannot be read.
        if isinstance(action, dict):
            found[path.stem] = action
    return found


def app_actions(home: Path) -> dict[str, Mapping[str, Any]]:
    """Each action on an app's operation, as its file says it. A page's table may
    offer one (`row_action_problem`), and nothing else of ours does."""
    return {
        name: action
        for name, action in _action_files(home).items()
        if isinstance(target := action.get("target"), dict) and "app" in target
    }


def fill_actions(home: Path) -> dict[str, Mapping[str, Any]]:
    """Each action a table's `fill` may be about, as its file says it: on an app's
    operation, or with a handler."""
    return {
        name: action
        for name, action in _action_files(home).items()
        if isinstance(target := action.get("target"), dict)
        and ("app" in target or "handler" in target)
    }


def row_actions(home: Path) -> dict[str, dict[str, Any]]:
    """The actions that start on a row, by name, each with its file. A page has no
    row to give one, and neither has the place above a table or a records block."""
    return {
        name: action
        for name, action in _action_files(home).items()
        if not starts_from_nothing(action)
    }


def declarable(home: Path) -> Declarable:
    pages = {
        path.relative_to(home / "pages").with_suffix("").as_posix()
        for path in definition_inputs(home, "pages")
    }
    return Declarable(
        sorted(path.stem for path in definition_inputs(home, "actions")),
        entity_record_types(home),
        sorted(name for name in pages if page_parameter(name, pages)),
        app_actions(home),
    )


def valid_report_image(value: str) -> bool:
    try:
        return URL(value).protocol == "https:"
    except ValueError:
        return False


def check_apps(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """Every problem in the _meta.yaml files and the .html files under root's apps/,
    in file and line order."""
    apps = root / APPS_FOLDER
    files = files_under(apps, missing_ok=True)
    metas = [path for path in files if path.name == META_FILE]
    nearest = {
        path: nearest_meta(path, apps, metas)
        for path in files
        if path.suffix == REPORT_SUFFIX
    }
    template_tag = template_tag_of(root, apps)
    found: list[Problem] = []
    listed: dict[Path, set[Path]] = {}
    choices = declarable(root.parent)
    for path in metas:
        problems, keys = meta_problems(path, nearest, template_tag(path), choices)
        found += problems
        listed[path] = {path.parent / key for key in keys}
    for html, meta_path in nearest.items():
        text = html.read_text(errors="surrogateescape")
        parsed = ReportHead(text)
        for line, code, value in parsed.markup_problems:
            found.append(
                Problem(
                    html,
                    line,
                    "unsupported report markup",
                    code,
                    "markup",
                    value,
                    "Report markup parses the same in the checker and browser",
                    "Use ordinary <!-- comments --> and at most eight nested "
                    "srcdoc frames",
                )
            )
        head = parsed.values
        for line in parsed.unpinned_scripts:
            found.append(
                Problem(
                    html,
                    line,
                    "external script needs integrity",
                    "report.script_integrity",
                    "integrity",
                    None,
                    "Every external report script has integrity",
                    "Add the script's SHA-384 integrity attribute",
                )
            )
        image = head.get("og:image")
        if image is not None and not valid_report_image(image):
            found.append(
                Problem(
                    html,
                    1,
                    "og:image must be an absolute HTTPS URL",
                    "report.invalid_og_image",
                    "og_image",
                    image,
                    "Report images use absolute HTTPS URLs",
                    "Use an absolute HTTPS URL on the Metrics Book origin",
                )
            )
        if not head.get("description"):
            found.append(
                Problem(
                    html,
                    1,
                    "has no report description",
                    "report.no_description",
                    "description",
                    None,
                    "Every report needs a head description",
                    'Add <meta name="description" content="..."> inside <head>',
                )
            )
        if meta_path is None:
            where = f"in its folder or above, up to {apps}"
            found.append(
                Problem(
                    html,
                    1,
                    f"is in no {META_FILE}: add the app to one {where}",
                    "app_metadata",
                    "apps",
                    html.name,
                    "Every app needs metadata",
                    f"Add {html.name} to {META_FILE} {where}",
                )
            )
        elif html not in listed[meta_path]:
            where = f"{meta_path}, the nearest {META_FILE} above it"
            found.append(
                Problem(
                    html,
                    1,
                    f"is not listed in {where}",
                    "app_metadata",
                    "apps",
                    html.name,
                    "Every app needs metadata",
                    f"List {html.name} in {where}",
                )
            )
    return sorted(found, key=lambda problem: (problem.path, problem.line))


def nearest_meta(path: Path, apps: Path, metas: Sequence[Path]) -> Path | None:
    for folder in path.parents:
        if folder / META_FILE in metas:
            return folder / META_FILE
        if folder == apps:
            break
    return None


def meta_problems(
    path: Path,
    nearest: dict[Path, Path | None],
    tag: str | None,
    choices: Declarable,
) -> tuple[list[Problem], list[str]]:
    """The problems in one _meta.yaml and the keys of its apps, as written."""
    try:
        meta = read_document(path, path.read_text())
    except yaml.YAMLError as error:
        return [invalid_yaml(path, error, path.read_text(), "document")], []
    # A report's open is refused below, with its own words.
    found = [
        problem
        for problem in meta.schema_problems("apps_meta")
        if not problem.field.endswith(".open")
    ]
    apps = meta.value.get("apps") if isinstance(meta.value, dict) else None
    entries = (
        {str(key): entry for key, entry in apps.items()}
        if isinstance(apps, dict)
        else {}
    )
    for key, entry in entries.items():
        found += app_problems(meta, key, entry, nearest, tag)
        found += declaration_problems(meta, key, entry, choices)
    return found, list(entries)


def app_problems(
    meta: Document,
    key: str,
    entry: object,
    nearest: dict[Path, Path | None],
    tag: str | None,
) -> list[Problem]:
    where, target = ("apps", key), meta.path.parent / key
    found = []
    if target not in nearest:
        found.append(
            meta.problem(
                where, f"apps key {key} is not an .html file in {meta.path.parent}"
            )
        )
    elif nearest[target] != meta.path:
        found.append(
            meta.problem(
                where,
                f"apps key {key} is listed here, but the nearest {META_FILE} above "
                f"it is {nearest[target]}; list it there only",
            )
        )
    declared = entry.get("template") if isinstance(entry, dict) else None
    if sentence := template_key_problem(tag, declared):
        found.append(meta.problem((*where, "template"), f"app {key}: {sentence}"))
    return found


def declaration_problems(
    meta: Document, key: str, entry: object, choices: Declarable
) -> list[Problem]:
    """An action or page a report declares that the project does not have, as a
    custom block's are refused (semantic_rules/pages.py)."""
    if not isinstance(entry, dict):
        return []
    named: list[tuple[tuple[str | int, ...], object, list[str], str, str]] = []
    for field, values, allowed, code, rule in (
        (
            "actions",
            entry.get("actions"),
            choices.actions,
            codes.REPORT_UNKNOWN_ACTION,
            "A report's actions are actions of the project",
        ),
        (
            "records",
            entry.get("records"),
            choices.records,
            codes.REPORT_UNKNOWN_RECORD_TYPE,
            "A report's records are record types of the project, not targets",
        ),
        (
            "link",
            [entry["link"]] if "link" in entry else [],
            choices.pages,
            codes.REPORT_UNKNOWN_PAGE,
            "A report's link is an entity page of the project",
        ),
        (
            "links",
            entry.get("links"),
            choices.pages,
            codes.REPORT_UNKNOWN_PAGE,
            "A report's links are entity pages of the project",
        ),
    ):
        # Any other shape is the schema's refusal.
        for index, value in enumerate(values if isinstance(values, list) else []):
            where = ("apps", key, field, *(() if field == "link" else (index,)))
            named.append((where, value, allowed, code, rule))
    found = []
    if "open" in entry:
        opened = entry["open"]
        rule = "a report cannot open an app's entry from a row"
        found.append(
            replace(
                meta.problem(("apps", key, "open"), f"app {key}: {rule}"),
                code=codes.PAGES_APP_OPEN,
                value=opened.get("app") if isinstance(opened, dict) else opened,
                rule=rule,
                suggestion="Remove open: a page's table has it, and a report's "
                "link opens an entity page",
            )
        )
    offered = entry.get("actions")
    for index, value in enumerate(offered if isinstance(offered, list) else []):
        if not isinstance(value, str) or value not in choices.app_actions:
            continue
        rule = (
            f"{value} is on an app's operation, and a report cannot offer "
            "an app's action"
        )
        found.append(
            replace(
                meta.problem(("apps", key, "actions", index), f"app {key}: {rule}"),
                code=codes.PAGES_APP_ACTION,
                value=value,
                rule=rule,
                suggestion=f"Remove {value} from actions: {WHERE_IT_WORKS}",
            )
        )
    for where, value, allowed, code, rule in named:
        if not isinstance(value, str) or value in allowed:
            continue
        nearest = get_close_matches(value, allowed, n=1, cutoff=0)
        found.append(
            replace(
                meta.problem(where, f"app {key}: {rule}"),
                code=code,
                value=value,
                rule=rule,
                suggestion=nearest[0]
                if nearest
                else "Declare a matching name in the project",
            )
        )
    return found
