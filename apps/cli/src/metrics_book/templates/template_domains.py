"""A template owns its labelled block of access/domains.yml, never the project's
domains, and install and removal keep the dbt `_groups.yml` equal to what the
project declares afterwards (docs/specs/2026-11-29-access-by-domain.md, decision 9).
"""

from collections.abc import Collection, Sequence
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.domain_uses import aml_blocks, domain_uses, term_uses
from metrics_book.project.domains import (
    DBT_PROJECT,
    FILE,
    GROUPS_FILE,
    Domain,
    first_segment,
    groups_text,
    model_path,
)
from metrics_book.semantic_rules.aml import AmlReadError
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path
from metrics_book.templates.template_labels import (
    DOMAINS_BLOCK,
    _names,
    label_block,
    label_problems,
    reconcile_labels,
    undo_labels,
)


def _groups(root: Path, text: str) -> dict[str, str | None]:
    """The `_groups.yml` for the domains in text, as an edit: written when the
    project has a dbt project, removed when it declares none."""
    if not (root / DBT_PROJECT).is_file():
        return {}
    try:
        document = parse_yaml(FILE, text)
        validate(FILE, document, "domains")
    except ProjectError as error:
        raise TemplateError(f"{FILE}: {error}") from error
    domains = {
        name: Domain(name, entry["owner"], entry.get("restricted", False), None)
        for name, entry in document["domains"].items()
    }
    relative = f"{model_path(root)}/{GROUPS_FILE}"
    if not domains:
        return {relative: None} if (root / relative).is_file() else {}
    return {relative: groups_text(domains)}


def reconcile_domains(
    root: Path, template: Template, edits: Sequence[str]
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    changes, owned = reconcile_labels(root, template, edits, DOMAINS_BLOCK)
    text = changes.get(FILE)
    if text is not None:
        changes.update(_groups(root, text))
    return changes, owned


def undo_domains(
    root: Path,
    template: Template,
    edits: Sequence[str],
    force: bool,
    keep: Collection[str] = (),
) -> dict[str, str | None]:
    """access/domains.yml without the template's block, keeping the domains in
    keep as the project's own, and the `_groups.yml` that matches it."""
    undo = undo_labels(root, template, edits, force, DOMAINS_BLOCK, keep)
    text = undo.get(FILE)
    if text is not None:
        undo.update(_groups(root, text))
    return undo


def domain_problems(root: Path, template: Template, edits: Sequence[str]) -> list[str]:
    return label_problems(root, template, edits, DOMAINS_BLOCK)


def domains_in_use(
    root: Path, template: Template, owned: Collection[str]
) -> dict[str, list[str]]:
    """Each domain the template declares that a resource outside the template's
    own files still names, with those resources. Removing the template keeps
    these domains as the project's own, so none is left undeclared."""
    target = project_path(root, FILE)
    if not target.is_file():
        return {}
    block = label_block(target.read_bytes(), template, DOMAINS_BLOCK)
    if block is None:
        return {}
    declared = _names(b"domains:\n" + block, DOMAINS_BLOCK)
    try:
        blocks = aml_blocks(root)
    except AmlReadError:
        blocks = ()
    found: dict[str, list[str]] = {}
    try:
        terms = term_uses(root, blocks)
    except AmlReadError as error:
        # A term behind the link may name a domain this would take away.
        raise TemplateError(str(error)) from error
    for use in [*domain_uses(root, blocks), *terms]:
        name = first_segment(use.domain)
        if use.file not in owned and name in declared:
            found.setdefault(name, []).append(f"{use.kind}:{use.name}")
    return found
