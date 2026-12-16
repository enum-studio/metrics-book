"""A template owns its labelled policy tag block, never the project's own tags.

access/policy_tags.yml is the project's file. A template's tags sit inside its
`tags:` mapping between a labelled begin and end line: install merges the block
in, and remove takes it out and leaves every tag the project declared itself.
Deleting the two label lines makes the template's tags the project's own.
"""

import hashlib
import re
from collections.abc import Sequence
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.policy_tags import PII, dbt_columns
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path

TAGS = "access/policy_tags.yml"
EMPTY_TAGS = re.compile(rb"^tags:[ \t]*(\{[ \t]*\})?[ \t]*$", re.MULTILINE)


def markers(template: Template) -> tuple[bytes, bytes]:
    """The begin and end lines of a template's block, from its id and version,
    as every other template label is written."""
    label = f"  # template:{template.id}@{template.version} policy_tags"
    return f"{label} begin\n".encode(), f"{label} end\n".encode()


def _marker(template: Template, side: str) -> re.Pattern[bytes]:
    # Any version: a project keeps the block an earlier version labelled.
    name = re.escape(template.id.encode())
    return re.compile(
        rb"^  # template:" + name + rb"@[^\n]+ policy_tags " + side.encode() + rb"\n",
        re.MULTILINE,
    )


def tag_block(content: bytes, template: Template) -> bytes | None:
    """The template's labelled block in content, labelled by any version of
    the template; None when it has none."""
    begins = list(_marker(template, "begin").finditer(content))
    ends = list(_marker(template, "end").finditer(content))
    if not begins and not ends:
        return None
    if len(begins) != 1 or len(ends) != 1:
        raise TemplateError("policy_tags.yml: restore its one template block")
    start = begins[0].start()
    end = ends[0].end()
    if end <= start:
        raise TemplateError("policy_tags.yml: template block markers are reversed")
    return content[start:end]


def tags_suggestion(template_id: str) -> str:
    """What to do with a template tag block a project changed."""
    return (
        f"Delete the template's begin and end label lines in {TAGS} to keep its "
        "tags, edits included, as the project's own; mb templates remove "
        f"{template_id} then leaves them. Or run mb templates remove "
        f"{template_id} --force to remove the edited tags with the template, "
        f"then mb templates install {template_id} to put them back as the "
        "template has them."
    )


def _tags(content: bytes) -> dict[str, object]:
    """The tags a policy_tags.yml text declares; {} for none."""
    try:
        document = parse_yaml(TAGS, content.decode()) if content.strip() else {}
    except ProjectError as error:
        raise TemplateError(str(error)) from None
    if document is None:
        return {}
    tags = document.get("tags") if isinstance(document, dict) else None
    if not isinstance(document, dict) or not isinstance(tags, dict | None):
        raise TemplateError(f"{TAGS}: a mapping with tags: is required")
    return dict(tags or {})


def merge_tags(
    existing: bytes, source: bytes, template: Template, header: bytes = b"tags:\n"
) -> bytes:
    """existing with source as template's block, every other tag kept. A
    project without the file gets header first: the template file's lines
    above its block."""
    old = tag_block(existing, template)
    outside = existing.replace(old, b"") if old is not None else existing
    own = _tags(outside)
    wanted = _tags(b"tags:\n" + source)
    clash = sorted(set(own) & set(wanted))
    if clash:
        raise TemplateError(
            f"Refuse to replace the project's own {', '.join(clash)} in {TAGS}"
        )
    if old is not None:
        merged = existing.replace(old, source)
    else:
        merged = outside if outside.strip() else header
        merged = EMPTY_TAGS.sub(b"tags:", merged, count=1)
        if not merged.endswith(b"\n"):
            merged += b"\n"
        merged += source
    try:
        joined = _tags(merged) == {**own, **wanted}
    except TemplateError:
        joined = False
    if not joined:
        raise TemplateError(
            f"{TAGS}: the template block cannot join the tags: mapping; indent "
            "the project's tags by two spaces under tags:, without flow style"
        )
    return merged


def remove_tags(
    content: bytes, template: Template, header: bytes | None = None
) -> bytes | None:
    """content without template's block; None when only header, what install
    wrote above the block, is left."""
    block = tag_block(content, template)
    if block is None:
        return content
    rest = content.replace(block, b"")
    if rest == header:
        return None
    if not _tags(rest):
        rest = EMPTY_TAGS.sub(b"tags: {}", rest, count=1)
    return rest


def _edit(template: Template, source: bytes) -> str:
    return f"policy_tags:{template.id}:{hashlib.sha256(source).hexdigest()}"


def _source(template: Template) -> tuple[bytes, bytes] | None:
    """The lines of the template's own file above its tag block, and the block."""
    found = None
    for part in template.parts:
        if part.kind != "policy_tags":
            continue
        if part.source is None or part.destination != TAGS:
            raise TemplateError(
                "A policy_tags part names its source and access/policy_tags.yml"
            )
        # The template's own file is a whole policy_tags.yml, so formatters and
        # readers see a valid file; its labelled block is what a project gets,
        # and the lines above it head a project file install creates.
        whole = project_path(template.root, part.source).read_bytes()
        block = tag_block(whole, template)
        if block is None:
            raise TemplateError(f"{part.source}: label the template's tags block")
        # A project gets these labels, so they name this version of the
        # template, as markers() writes them.
        begin, end = markers(template)
        if not (block.startswith(begin) and block.endswith(end)):
            raise TemplateError(
                f"{part.source}: label the template's tags block "
                f"{begin.decode().strip()} and {end.decode().strip()}"
            )
        found = whole[: whole.index(block)], block
    return found


def installed_tags(templates: Sequence[Template]) -> bytes:
    """access/policy_tags.yml as installing templates writes it; empty for none."""
    text = b""
    for template in templates:
        found = _source(template)
        if found is not None:
            header, source = found
            text = merge_tags(text, source, template, header)
    return text


def reconcile_tags(
    root: Path, template: Template, edits: Sequence[str]
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    found = _source(template)
    if found is None:
        return {}, ()
    header, source = found
    target = project_path(root, TAGS)
    existing = target.read_bytes() if target.is_file() else b""
    block = tag_block(existing, template)
    prefix = f"policy_tags:{template.id}:"
    previous = next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )
    wanted = hashlib.sha256(source).hexdigest()
    if block is not None and hashlib.sha256(block).hexdigest() not in {
        wanted,
        previous,
    }:
        raise TemplateError(
            f"{TAGS}: the template's tags changed since installed",
            suggestion=tags_suggestion(template.id),
        )
    merged = merge_tags(existing, source, template, header)
    changes: dict[str, str | None] = {}
    if merged != existing:
        changes[TAGS] = merged.decode()
    return changes, (_edit(template, source),)


def undo_tags(
    root: Path, template: Template, edits: Sequence[str], force: bool
) -> dict[str, str | None]:
    prefix = f"policy_tags:{template.id}:"
    expected = next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )
    target = project_path(root, TAGS)
    if expected is None or not target.is_file():
        return {}
    content = target.read_bytes()
    block = tag_block(content, template)
    if block is None:
        return {}
    if hashlib.sha256(block).hexdigest() != expected and not force:
        raise TemplateError(
            f"{TAGS}: the template's tags changed since installed",
            suggestion=tags_suggestion(template.id),
        )
    found = _source(template)
    rest = remove_tags(content, template, found[0] if found is not None else None)
    if PII in _tags(b"tags:\n" + block) and PII not in _tags(rest or b""):
        _refuse_pii_shorthand(root, template)
    return {TAGS: None if rest is None else rest.decode()}


def _refuse_pii_shorthand(root: Path, template: Template) -> None:
    """`meta: { pii: true }` counts as pii only while pii is declared, so
    removing the template's pii would untag those columns without a word."""
    columns, _ = dbt_columns(root)
    using = sorted(column.address for column in columns if column.meta.get(PII) is True)
    if using:
        raise TemplateError(
            f"{TAGS}: {template.id} declares the project's only pii tag, and "
            f"meta.pii: true on {', '.join(using)} stops tagging those columns "
            "once it is removed",
            suggestion=(
                f"Delete the template's begin and end label lines in {TAGS} to "
                "keep pii as the project's own tag, then run mb templates remove "
                f"{template.id} again."
            ),
        )


def tag_problems(root: Path, template: Template, edits: Sequence[str]) -> list[str]:
    found = _source(template)
    if found is None:
        return []
    source = found[1]
    target = project_path(root, TAGS)
    block = tag_block(target.read_bytes(), template) if target.is_file() else None
    if block != source or _edit(template, source) not in edits:
        return [f"{TAGS}: the template's tags differ from template or lock"]
    return []
