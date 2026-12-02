"""The project's packages.yml, as far as installing a template touches it.

A template copies its dbt files into the project's own dbt project, where they are
models, tests and macros like any other. The one thing outside those files it can
need is a hub package its models call, such as dbt_utils, listed in packages.yml.
Install adds the entry when the project lacks it and the lock records that; remove
takes out only an entry install added, and only in the shape it wrote.
"""

import re
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path

import yaml
from yaml.tokens import BlockEntryToken, FlowSequenceEndToken, FlowSequenceStartToken

from metrics_book.dbt_packages import (
    pinned_lock,
    read_declarations,
    read_package,
    read_package_yaml,
)
from metrics_book.project import ProjectError
from metrics_book.templates import TemplateError
from metrics_book.templates.library import HubPackage, Template
from metrics_book.templates.lock import Installed
from metrics_book.templates.paths import project_path

TRANSFORM = "transform"
DBT_PROJECT = f"{TRANSFORM}/dbt_project.yml"
PACKAGES = f"{TRANSFORM}/packages.yml"
PACKAGES_LOCK = f"{TRANSFORM}/package-lock.yml"
"""Reviewed Git commits and dbt's declaration hash, rewritten by mb packages lock.
Template edits regenerate known pins and refuse unreviewed or private entries."""


def template_packages_text(initial: str, packages: Iterable[HubPackage]) -> str:
    """The exact document the installer writes when adding packages to mb init's."""
    for package in packages:
        initial = _insert_package(initial, package)
    return initial


class PackageEditError(TemplateError):
    """The packages document cannot be edited without changing other values."""


def hub_package_reconcile(
    root: Path,
    owned: Iterable[HubPackage],
    wanted: Iterable[HubPackage],
    packages_empty: str | None = None,
) -> tuple[dict[str, str | None], tuple[str, ...], tuple[str, ...], str | None]:
    """Reconcile entries this template owns with the packages it still needs.

    Returns files to write, entries still owned, changed packages kept, and the
    original empty document to restore. Only exact entries written by install
    can be updated or removed.
    """
    packages = project_path(root, PACKAGES)
    text = read_package(packages) if packages.is_file() else None
    expected = _document(text)
    intended = list(_entries(expected))
    expected["packages"] = intended
    owned_by_package = {each.package: each for each in owned}
    wanted_by_package = {each.package: each for each in wanted}
    listed = _listed(text) if text is not None else set()
    kept: set[str] = set()
    still_owned: set[str] = set()
    changed = False

    for package, previous in owned_by_package.items():
        desired = wanted_by_package.get(package)
        span = _exact_entry_span(text, previous) if text is not None else None
        if span is None:
            if package in listed:
                kept.add(package)
                if desired is not None:
                    still_owned.add(previous.edit)
            continue
        start, end, indent, index = span
        assert text is not None
        if desired is None:
            text = text[:start] + text[end:]
            intended.pop(index)
            _validate_edit(text, expected)
            changed = True
            listed.discard(package)
            continue
        still_owned.add(desired.edit)
        if previous.version != desired.version:
            text = (
                text[:start]
                + _package_entry(desired, indent, _newline(text))
                + text[end:]
            )
            intended[index] = {"package": desired.package, "version": desired.version}
            _validate_edit(text, expected)
            changed = True

    listed = _listed(text) if text is not None else set()
    for each in wanted_by_package.values():
        if each.package in listed:
            continue
        sequence = _packages_node(text) if text is not None else None
        if sequence is not None and sequence.flow_style and not sequence.value:
            packages_empty = text
        text = (
            f"packages:\n{_package_entry(each, 2)}"
            if text is None
            else _insert_package(text, each)
        )
        intended.insert(0, {"package": each.package, "version": each.version})
        _validate_edit(text, expected)
        listed.add(each.package)
        still_owned.add(each.edit)
        changed = True

    read_declarations(root / TRANSFORM)
    if not changed or text is None:
        return {}, tuple(sorted(still_owned)), tuple(sorted(kept)), packages_empty
    if packages_empty is not None and text == _empty_block(packages_empty)[0]:
        text = packages_empty
        packages_empty = None
    result = None if text.strip() == "packages:" else text
    _validate_edit(result, expected, allow_empty_block=False)
    edits: dict[str, str | None] = {PACKAGES: result}
    edits.update(_updated_lock(root, result))
    return edits, tuple(sorted(still_owned)), tuple(sorted(kept)), packages_empty


def hub_package_undo(
    root: Path, entries: Iterable[HubPackage], packages_empty: str | None = None
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    """Remove owned entries, returning files to write and changed entries kept."""
    edits, _, kept, _ = hub_package_reconcile(root, entries, (), packages_empty)
    return edits, kept


def missing_hub_packages(root: Path, wanted: Iterable[HubPackage]) -> list[str]:
    """The packages of wanted that the project's packages.yml does not list."""
    packages = project_path(root, PACKAGES)
    listed = _listed(read_package(packages)) if packages.is_file() else set()
    return [each.package for each in wanted if each.package not in listed]


def _updated_lock(root: Path, text: str | None) -> dict[str, str]:
    lock = project_path(root, PACKAGES_LOCK)
    previous = read_package(lock) if lock.is_file() else ""
    return {PACKAGES_LOCK: pinned_lock(_document(text), previous)}


def _listed(text: str) -> set[str]:
    return {
        str(entry["package"])
        for entry in _entries(_document(text))
        if isinstance(entry, dict) and "package" in entry
    }


def _document(text: str | None, *, allow_empty_block: bool = True) -> dict[str, object]:
    try:
        document = (
            read_package_yaml(PACKAGES, text) if text is not None else {"packages": []}
        )
    except ProjectError:
        raise PackageEditError(f"{PACKAGES}: cannot safely edit this YAML") from None
    if not isinstance(document, dict) or "packages" not in document:
        raise PackageEditError(f"{PACKAGES}: expected a packages list")
    document = dict(document)
    if document["packages"] is None and allow_empty_block:
        document["packages"] = []
    _entries(document)
    return document


def _entries(document: dict[str, object]) -> list[object]:
    entries = document["packages"]
    if not isinstance(entries, list):
        raise PackageEditError(f"{PACKAGES}: expected a packages list")
    return entries


def _validate_edit(
    text: str | None, expected: dict[str, object], *, allow_empty_block: bool = True
) -> None:
    if _document(text, allow_empty_block=allow_empty_block) != expected:
        raise PackageEditError(
            f"{PACKAGES}: the edit would change more than the intended packages"
        )


def transfer_hub_package(
    installed: dict[str, Installed],
    package: HubPackage,
    library: Iterable[Template],
    packages_empty: str | None = None,
) -> bool:
    """Pass ownership to other installed templates before undoing an entry.

    The caller excludes itself. Unknown templates may still need the package.
    """
    needs = {each.id: {p.package for p in each.hub_packages} for each in library}
    holders = [
        each
        for each in installed
        if each not in needs or package.package in needs[each]
    ]
    for each in holders:
        installed[each] = replace(
            installed[each],
            edits=tuple(sorted({*installed[each].edits, package.edit})),
            packages_empty=installed[each].packages_empty or packages_empty,
        )
    return bool(holders)


def _package_entry(entry: HubPackage, indent: int, newline: str = "\n") -> str:
    return (
        f"{' ' * indent}- package: {entry.package}{newline}"
        f"{' ' * indent}  version: {entry.version}{newline}"
    )


def _packages_node(text: str) -> yaml.SequenceNode | None:
    read_package_yaml(PACKAGES, text)
    document = yaml.compose(text)
    if isinstance(document, yaml.MappingNode):
        for key, value in document.value:
            if key.value == "packages" and isinstance(value, yaml.SequenceNode):
                return value
    return None


def _insert_package(text: str, entry: HubPackage) -> str:
    sequence = _packages_node(text)
    if sequence is not None and not sequence.flow_style:
        # Leading comments belong to the existing document, outside the new item.
        token = next(
            token
            for token in yaml.scan(text)
            if isinstance(token, BlockEntryToken)
            and sequence.start_mark.index
            <= token.start_mark.index
            < sequence.end_mark.index
        )
        mark = token.start_mark
        start = mark.index - mark.column
        return (
            text[:start]
            + _package_entry(entry, mark.column, _newline(text))
            + text[start:]
        )
    if sequence is not None and not sequence.value:
        block, start = _empty_block(text)
        return block[:start] + _package_entry(entry, 2, _newline(text)) + block[start:]
    raise PackageEditError(f"{PACKAGES}: cannot safely insert into this layout")


def _empty_block(text: str) -> tuple[str, int]:
    sequence = _packages_node(text)
    if sequence is None or not sequence.flow_style or sequence.value:
        raise PackageEditError(f"{PACKAGES}: the recorded empty list has changed")
    tokens = [
        token
        for token in yaml.scan(text)
        if sequence.start_mark.index <= token.start_mark.index < sequence.end_mark.index
        and isinstance(token, (FlowSequenceStartToken, FlowSequenceEndToken))
    ]
    start, end = tokens[0].start_mark.index, tokens[-1].end_mark.index
    if end == len(text) or text[end] in "\r\n":
        start = len(text[:start].rstrip(" \t"))
    block = text[:start] + text[end:]
    line_end = block.find("\n", start)
    if line_end == -1:
        block += _newline(text)
        return block, len(block)
    position = line_end + 1
    for line in block[position:].splitlines(keepends=True):
        if line.strip() and not line.lstrip().startswith("#"):
            break
        position += len(line)
    if position == len(block) and not block.endswith("\n"):
        block += _newline(text)
        position = len(block)
    return block, position


def _newline(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def insert_under(text: str, key: str, block: str) -> str:
    """text with the lines of block first under the top-level key, indented like
    what follows."""
    lines = text.splitlines(keepends=True)
    heading = re.compile(rf"{key}:[ \t]*(#.*)?\n?")
    for index, found in enumerate(lines):
        if heading.fullmatch(found):
            following = _first_content(lines, index)
            nested = following.startswith((" ", "\t", "-"))
            indent = following[: len(following) - len(following.lstrip())]
            added = [
                f"{indent if nested else '  '}{each}\n" for each in block.splitlines()
            ]
            lines[index + 1 : index + 1] = added
            return "".join(lines)
    raise TemplateError(
        f"cannot add {block.splitlines()[0]!r} under {key}, where it is not a block; "
        "add it by hand"
    )


def _exact_entry_span(text: str, entry: HubPackage) -> tuple[int, int, int, int] | None:
    """Locate an unchanged package item written by install, including its full map."""
    sequence = _packages_node(text)
    if sequence is None or sequence.flow_style:
        return None
    for index, item in enumerate(sequence.value):
        if not isinstance(item, yaml.MappingNode) or item.flow_style:
            continue
        start = item.start_mark.index - item.start_mark.column
        end = item.end_mark.index
        indent = item.start_mark.column - 2
        # The node ends at the next item or key, including any trailing comments.
        # Compare that whole span so no field or comment can be left orphaned.
        expected = _package_entry(entry, indent, _newline(text))
        following_indent = " " * item.end_mark.column if end < len(text) else ""
        if text[start:end] == expected + following_indent:
            return start, start + len(expected), indent, index
    return None


def _first_content(lines: list[str], index: int) -> str:
    """The first line after lines[index] that is neither blank nor a comment."""
    content = (each for each in lines[index + 1 :] if each.strip())
    return next((e for e in content if not e.lstrip().startswith("#")), "")
