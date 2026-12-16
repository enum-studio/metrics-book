"""A template owns its labelled block of labels.yml or access/domains.yml, never the
project's own entries.

The two files work the same way, so one implementation serves both: a `Block`
names the file, its top-level key and the part kind that carries it.

Removing a template keeps every entry of its block that a project resource still
names: the entry moves out of the block into the project's own part of the file,
without its `template:` key, so nothing is left undeclared (rule 9).
"""

import hashlib
import re
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.project import parse_yaml
from metrics_book.project.label_uses import label_uses
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path


@dataclass(frozen=True)
class Block:
    file: str
    key: str  # the file's top-level key, which is also the marker word and part kind

    @property
    def empty(self) -> "re.Pattern[str]":
        return re.compile(rf"^{self.key}:[ \t]*\{{\}}[ \t]*(?:#[^\n]*)?(?:\n|\Z)", re.M)

    @property
    def bare(self) -> "re.Pattern[str]":
        return re.compile(rf"^{self.key}:[ \t]*\n*\Z", re.M)


LABELS_BLOCK = Block("labels.yml", "labels")
DOMAINS_BLOCK = Block("access/domains.yml", "domains")
LABELS = LABELS_BLOCK.file


def markers(
    template_id: str, version: int, block: Block = LABELS_BLOCK
) -> tuple[bytes, bytes]:
    base = f"  # template:{template_id}@{version} {block.key}"
    return f"{base} begin\n".encode(), f"{base} end\n".encode()


def label_block(
    content: bytes, template: Template, block: Block = LABELS_BLOCK
) -> bytes | None:
    begin, end = markers(template.id, template.version, block)
    if begin not in content and end not in content:
        return None
    if content.count(begin) != 1 or content.count(end) != 1:
        raise TemplateError(f"{block.file}: restore its one template block")
    start = content.index(begin)
    stop = content.index(end) + len(end)
    if stop <= start:
        raise TemplateError(f"{block.file}: template block markers are reversed")
    return content[start:stop]


def _names(content: bytes, block: Block = LABELS_BLOCK) -> set[str]:
    document = parse_yaml(block.file, content.decode())
    found = document.get(block.key) if isinstance(document, dict) else None
    return set(found) if isinstance(found, dict) else set()


def merge_labels(
    existing: bytes, source: bytes, template: Template, block: Block = LABELS_BLOCK
) -> bytes:
    old = label_block(existing, template, block)
    outside = existing.replace(old, b"") if old is not None else existing
    clash = _names(outside, block) & _names(f"{block.key}:\n".encode() + source, block)
    if clash:
        raise TemplateError(
            f"{block.file} already declares {', '.join(sorted(clash))}; rename the "
            f"project's {block.key.removesuffix('s')} or remove it before "
            "installing the template"
        )
    if old is not None:
        return existing.replace(old, source)
    text = existing.decode()
    if block.empty.search(text):
        return block.empty.sub(
            lambda _: f"{block.key}:\n" + source.decode(), text, 1
        ).encode()
    if existing and not existing.endswith(b"\n"):
        existing += b"\n"
    return existing + source


def installed_block(
    text: bytes, templates: Sequence[Template], block: Block = LABELS_BLOCK
) -> bytes:
    """A file with no template block yet, as installing templates leaves it."""
    for template in templates:
        for part in template.parts:
            if part.kind == block.key and part.source is not None:
                source = project_path(template.root, part.source).read_bytes()
                text = merge_labels(text, source, template, block)
    return text


ENTRY = re.compile(r"^  ([^\s#][^:]*):")
TEMPLATE_KEY = re.compile(r"^    template:")


def _kept_entries(found: bytes, keep: Collection[str]) -> bytes:
    """The entries of a template block named in keep, without the block's markers,
    comments or their `template:` key: what the project keeps as its own."""
    kept: list[str] = []
    current: str | None = None
    for line in found.decode().splitlines(keepends=True)[1:-1]:
        if match := ENTRY.match(line):
            current = match[1].strip().strip("'\"")
        elif not line.startswith("    "):
            current = None
            continue
        if current in keep and not TEMPLATE_KEY.match(line):
            kept.append(line)
    return "".join(kept).encode()


def remove_labels(
    content: bytes,
    template: Template,
    block: Block = LABELS_BLOCK,
    keep: Collection[str] = (),
) -> bytes:
    found = label_block(content, template, block)
    if found is None:
        return content
    text = content.replace(found, _kept_entries(found, keep)).decode()
    return block.bare.sub(f"{block.key}: {{}}\n", text, 1).encode()


def reconcile_labels(
    root: Path,
    template: Template,
    edits: Sequence[str],
    block: Block = LABELS_BLOCK,
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    changes: dict[str, str | None] = {}
    owned: list[str] = []
    for part in template.parts:
        if part.kind != block.key:
            continue
        if part.source is None or part.destination != block.file:
            raise TemplateError(f"A {block.key} part names its source and {block.file}")
        source = project_path(template.root, part.source).read_bytes()
        target = project_path(root, block.file)
        existing = (
            target.read_bytes() if target.is_file() else f"{block.key}: {{}}\n".encode()
        )
        found = label_block(existing, template, block)
        wanted = hashlib.sha256(source).hexdigest()
        prefix = f"{block.key}:" + template.id + ":"
        previous = next(
            (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)),
            None,
        )
        if found is not None and hashlib.sha256(found).hexdigest() not in {
            wanted,
            previous,
        }:
            raise TemplateError(
                f"{block.file}: template {block.key} changed since installed"
            )
        merged = merge_labels(existing, source, template, block)
        if existing != merged or not target.is_file():
            changes[block.file] = merged.decode()
        owned.append(prefix + wanted)
    return changes, tuple(owned)


def undo_labels(
    root: Path,
    template: Template,
    edits: Sequence[str],
    force: bool,
    block: Block = LABELS_BLOCK,
    keep: Collection[str] = (),
) -> dict[str, str | None]:
    """The file without the template's block, keeping the entries in keep as the
    project's own."""
    prefix = f"{block.key}:" + template.id + ":"
    expected = next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )
    target = project_path(root, block.file)
    if expected is None or not target.is_file():
        return {}
    content = target.read_bytes()
    found = label_block(content, template, block)
    if found is None:
        return {}
    if hashlib.sha256(found).hexdigest() != expected and not force:
        raise TemplateError(
            f"{block.file}: template {block.key} changed since installed"
        )
    return {block.file: remove_labels(content, template, block, keep).decode()}


def label_problems(
    root: Path,
    template: Template,
    edits: Sequence[str],
    block: Block = LABELS_BLOCK,
) -> list[str]:
    for part in template.parts:
        if part.kind != block.key:
            continue
        if part.source is None:
            raise TemplateError(f"A {block.key} part needs a source")
        target = project_path(root, block.file)
        found = (
            label_block(target.read_bytes(), template, block)
            if target.is_file()
            else None
        )
        source = project_path(template.root, part.source).read_bytes()
        expected = (
            f"{block.key}:" + template.id + ":" + hashlib.sha256(source).hexdigest()
        )
        if found != source or expected not in edits:
            return [f"{block.file}: template {block.key} differ from template or lock"]
    return []


def labels_in_use(
    root: Path, template: Template, owned: Collection[str]
) -> dict[str, list[str]]:
    """Each label the template declares that a resource outside the template's own
    files still carries, with those resources. Removing the template keeps these
    labels as the project's own, so none is left undeclared."""
    target = project_path(root, LABELS)
    if not target.is_file():
        return {}
    block = label_block(target.read_bytes(), template)
    if block is None:
        return {}
    declared = _names(b"labels:\n" + block)
    found: dict[str, list[str]] = {}
    for use in label_uses(root).uses:
        if use.file in owned:
            continue
        for label in dict.fromkeys(each for each in use.labels if each in declared):
            found.setdefault(str(label), []).append(use.resource)
    return found
