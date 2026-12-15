"""Copying single items of a template into a project, and reading its guide.

An item is a metric, a term or a report. A metric or a term-tagged dimension is
printed with the models and measures its definition names, for the agent to map
onto the project's own; a metric can also be inserted into a dataset file. A term
file and a report are copied into the project. A copied item keeps its
template:<id>@<v> tag or key and is the project's own from then on: it is never
in templates.lock.yml, so removing the template leaves it.

A term's domain names its folder in the catalog. It is left out of the copy, and
reported, when the project does not declare it, because mb check would refuse it.

Every item is found and every target checked before the first file is written.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path

import yaml

from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import RULE_BY_ID, Loaded, load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.project import Project, ProjectError, parse_yaml
from metrics_book.project.domains import first_segment, load_domains
from metrics_book.semantic_rules.aml import (
    AmlBlock,
    AmlField,
    AmlReadError,
    read_blocks,
    read_repo,
)
from metrics_book.semantic_rules.rules import is_term, item_sentences, words_of
from metrics_book.semantic_rules.terms import (
    relatable_names,
    spellings_of,
    term_problems,
)
from metrics_book.templates import TemplateError
from metrics_book.templates.dbt_files import insert_under
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path

SEMANTIC = "semantic"
TERMS = "terms"
APPS = "semantic/apps"
META = "_meta.yaml"
GUIDE = "GUIDE.md"
QUALIFIED = re.compile(r"\b([A-Za-z_]\w*)\.([A-Za-z_]\w*)\b")
BARE = re.compile(r"(?<![\w.])[A-Za-z_]\w*(?![\w.])")
DOMAIN_KEY = re.compile(r"""^domain:[ \t]*['"]?([\w.]+)['"]?[ \t]*\n""", re.M)
DOMAIN_TAG = re.compile(
    r"""^[ \t]*@tag\(\s*['"]domain:([\w.]+)['"]\s*\)[ \t]*\n""", re.M
)
QUERY_DATASET = re.compile(r"""\bdataset\s*:\s*['"`]([\w.]+)['"`]""")
COPY_GUIDANCE = (
    "The agent must rename the key, the label and the links, or add an exception."
)


@dataclass(frozen=True)
class WouldFail:
    rule_id: str
    name: str
    suggested_name: str | None


@dataclass(frozen=True)
class Reference:
    kind: str
    """model, measure, dimension or metric."""
    name: str
    """A model's name, or <owner>.<field>."""
    source: str
    """Its file in the template."""
    block: str


@dataclass(frozen=True)
class Copied:
    item: str
    kind: str
    """metric, term, term file or report."""
    source: str
    """Its file in the template."""
    owner: str | None = None
    """The dataset of a metric, the model of a term dimension."""
    block: str | None = None
    """The AML of a metric or a term dimension, its tag lines included."""
    references: tuple[Reference, ...] = ()
    written: tuple[str, ...] = ()
    """The project files written for it, by their path in the project."""
    datasets: tuple[str, ...] = ()
    """The datasets a report's queries name."""
    left_out_domains: tuple[str, ...] = ()
    """The domains a term names in the template and the project does not declare."""


@dataclass(frozen=True)
class CopyOutcome:
    items: tuple[Copied, ...]
    would_fail: tuple[WouldFail, ...] | None


def read_guide(template: Template) -> str | None:
    guide = project_path(template.root, GUIDE)
    return guide.read_text() if guide.is_file() else None


def copy_items(
    project: Project, template: Template, items: Sequence[str], into: str | None
) -> CopyOutcome:
    """Prints or copies each item; with into, inserts the metrics among them into
    that dataset file. Raises, having written nothing, when an item is not in the
    template, is ambiguous, or has a target that is in the way."""
    root = project.root.resolve()
    conventions = load_conventions(root)
    blocks = _read_semantic(template.root)
    writes: dict[Path, str] = {}
    metrics: list[AmlField] = []
    copied = []
    selected: list[AmlField | Path] = []
    for item in items:
        kind, where = _find(item, template, blocks)
        selected.append(where)
        if into is not None and kind != "metric":
            raise TemplateError(f"--into takes metrics, and {item} is not one")
        if isinstance(where, AmlField):
            metrics += [where] if kind == "metric" else []
            described = _describe(item, kind, where, template, blocks)
            if kind == "term" and described.block is not None:
                block, left_out = _declared_only(described.block, DOMAIN_TAG, root)
                described = replace(described, block=block, left_out_domains=left_out)
            copied.append(described)
        elif kind == "term file":
            copied.append(_copy_term_file(item, where, root, template, writes))
        else:
            copied.append(_copy_report(item, where, root, template, writes))
    if into is not None:
        owner = _insert(root, into, metrics, writes)
        selected = [replace(field, owner=owner) for field in metrics]
        copied = [replace(each, written=(into,)) for each in copied]
    findings = _would_fail(root, selected, conventions) if conventions else None
    for target, text in writes.items():
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
    return CopyOutcome(tuple(copied), findings)


def suggested_name(name: str, rule_id: str, conventions: Conventions) -> str | None:
    """Suggest a house style name for a configurable prefix or suffix rule."""
    rule = RULE_BY_ID.get(rule_id)
    if rule is None or rule.kind not in {"model_prefix", "metric_prefix", "suffix"}:
        return None
    old: str | tuple[str, ...] = getattr(DEFAULTS, rule.attribute)
    new: str | tuple[str, ...] = getattr(conventions, rule.attribute)
    old_values = (old,) if isinstance(old, str) else old
    new_values = (new,) if isinstance(new, str) else new
    for index, default in enumerate(old_values):
        configured = new_values[min(index, len(new_values) - 1)]
        if rule.kind != "suffix" and name.startswith(default):
            return configured + name[len(default) :]
        if rule.kind == "suffix":
            boundary = "$"
            if rule_id == "metrics.money_endings":
                boundary = r"(?=_local$|_[a-z]{3}$|$)"
            elif rule_id == "metrics.rate_suffix":
                boundary = r"(?=_|$)"
            ending = re.search(re.escape(default) + boundary, name)
            if ending:
                return name[: ending.start()] + configured + name[ending.end() :]
    return name + new_values[0] if rule.kind == "suffix" else new_values[0] + name


def _would_fail(
    root: Path, selected: list[AmlField | Path], loaded: Loaded
) -> tuple[WouldFail, ...]:
    style = loaded.conventions
    defaults = {root / path for path in default_style_paths(root)}
    blocks = _read_semantic(root)
    fields = [field for block in blocks for field in block.fields]
    fields += [field for field in selected if isinstance(field, AmlField)]
    metrics = [field for field in fields if field.kind == "metric"]
    terms = [field for field in fields if is_term(field)]
    findings: list[WouldFail] = []
    for item in selected:
        if isinstance(item, AmlField):
            name = f"{item.owner}.{item.name}"
            rules = [
                rule_id
                for _, _, rule_id in item_sentences(
                    item,
                    metrics,
                    terms,
                    lambda path: None,
                    conventions=style,
                    look_alikes=[
                        metric for metric in metrics if metric.path not in defaults
                    ],
                )
            ]
            source_name = item.name
        else:
            if item.suffix != ".md":
                continue
            name = source_name = item.stem
            spellings = [
                spelling._replace(
                    text=" ".join(words_of(spelling.text, conventions=style))
                )
                for field in fields
                if field.kind == "dimension"
                for spelling in spellings_of(field)
            ]
            rules = [
                problem.rule_id
                for problem in term_problems(
                    item,
                    spellings,
                    relatable_names(blocks),
                    None,
                    conventions=style,
                    house_style=True,
                )
            ]
        findings.extend(
            WouldFail(rule_id, name, suggested_name(source_name, rule_id, style))
            for rule_id in rules
            if rule_id is not None
            and not any(
                exception.rule == rule_id and exception.name == name
                for exception in loaded.exceptions
            )
        )
    return tuple(findings)


def _read_semantic(root: Path) -> tuple[AmlBlock, ...]:
    folder = project_path(root, SEMANTIC)
    try:
        return read_repo(folder) if folder.is_dir() else ()
    except AmlReadError as error:
        raise TemplateError(str(error)) from error


def _find(
    item: str, template: Template, blocks: tuple[AmlBlock, ...]
) -> tuple[str, AmlField | Path]:
    """The one metric, term dimension, term file or report the item names.

    <owner>.<name> picks the AML field called name in the dataset or model owner."""
    owner, _, name = item.rpartition(".")
    found: list[tuple[str, AmlField | Path]] = []
    for block in blocks:
        for field in block.fields:
            if field.name != name or (owner and block.name != owner):
                continue
            if block.kind == "dataset" and field.kind == "metric":
                found.append(("metric", field))
            elif (
                block.kind == "model"
                and field.kind == "dimension"
                and ("term" in field.tags)
            ):
                found.append(("term", field))
    if not owner:
        for kind, folder, suffix in (
            ("term file", TERMS, ".md"),
            ("report", APPS, ".html"),
        ):
            path = project_path(template.root, f"{folder}/{item}{suffix}")
            if path.is_file():
                found.append((kind, path))
    if not found:
        raise TemplateError(
            f"{template.id} has no metric, term or report called {item}"
        )
    if len(found) > 1:
        names = ", ".join(
            f"{w.owner}.{w.name} ({kind})"
            if isinstance(w, AmlField)
            else f"{kind} {w.name}"
            for kind, w in found
        )
        raise TemplateError(
            f"{item} is more than one item of {template.id}: {names}. Name an AML "
            "field as <dataset or model>.<name>."
        )
    return found[0]


def _describe(
    item: str,
    kind: str,
    field: AmlField,
    template: Template,
    blocks: tuple[AmlBlock, ...],
) -> Copied:
    root = template.root.resolve()
    return Copied(
        item=item,
        kind=kind,
        source=field.path.relative_to(root).as_posix(),
        owner=field.owner,
        block=_slice(field.path, field.start_line, field.end_line),
        references=definition_references(field, blocks, root)
        if kind == "metric"
        else (),
    )


def definition_references(
    metric: AmlField, blocks: tuple[AmlBlock, ...], root: Path
) -> tuple[Reference, ...]:
    """The models and measures the metric's definition names, and the metrics of its
    dataset it builds on, each followed by its own references."""
    models = {block.name: block for block in blocks if block.kind == "model"}
    fields = {(block.name, f.name): f for block in blocks for f in block.fields}
    dataset = next(b for b in blocks if b.kind == "dataset" and b.name == metric.owner)
    metrics = {field.name: field for field in dataset.fields if field.kind == "metric"}
    found: dict[str, Reference] = {}
    seen = {metric.name}

    def add(kind: str, name: str, path: Path, start: int, end: int) -> None:
        source = path.relative_to(root).as_posix()
        found.setdefault(name, Reference(kind, name, source, _slice(path, start, end)))

    def add_field(field: AmlField) -> None:
        name = f"{field.owner}.{field.name}"
        add(field.kind, name, field.path, field.start_line, field.end_line)

    def visit(current: AmlField) -> None:
        definition = current.definition or ""
        for model_name, field_name in QUALIFIED.findall(definition):
            model, field = models.get(model_name), fields.get((model_name, field_name))
            if model and field:
                header_end = model.fields[0].start_line - 1
                add("model", model.name, model.path, model.start_line, header_end)
                add_field(field)
        for word in BARE.findall(definition):
            if word in metrics and word not in seen:
                seen.add(word)
                add_field(metrics[word])
                visit(metrics[word])

    visit(metric)
    return tuple(found.values())


def _slice(path: Path, start: int, end: int) -> str:
    """Lines start to end of the file, 1-based and inclusive."""
    return "\n".join(path.read_text().splitlines()[start - 1 : end]).rstrip()


def _free(root: Path, destination: str) -> Path:
    target = project_path(root, destination)
    if target.exists():
        raise TemplateError(
            f"{destination} already exists; mb never overwrites a file of the project"
        )
    return target


def _declared_only(
    text: str, pattern: re.Pattern[str], root: Path
) -> tuple[str, tuple[str, ...]]:
    """text without the lines pattern finds that name a domain the project does not
    declare, and those domains."""
    found = pattern.findall(text)
    declared = load_domains(root) if found else {}
    left_out = tuple(each for each in found if first_segment(each) not in declared)
    return pattern.sub(
        lambda match: "" if match[1] in left_out else match[0], text
    ), left_out


def _copy_term_file(
    item: str, source: Path, root: Path, template: Template, writes: dict[Path, str]
) -> Copied:
    destination = f"{TERMS}/{source.name}"
    target = _free(root, destination)
    opening, rule, body = source.read_text().partition("\n---\n")
    head, left_out = _declared_only(f"{opening}\n", DOMAIN_KEY, root)
    writes[target] = head.removesuffix("\n") + rule + body
    relative = source.relative_to(template.root.resolve()).as_posix()
    return Copied(
        item,
        "term file",
        relative,
        written=(destination,),
        left_out_domains=left_out,
    )


def _copy_report(
    item: str, source: Path, root: Path, template: Template, writes: dict[Path, str]
) -> Copied:
    """Copies the HTML and adds the template's _meta.yaml entry for it to the
    project's, which is made when missing."""
    key = source.name
    entry = _meta_entry(template, key)
    html = _free(root, f"{APPS}/{key}")
    meta = project_path(root, f"{APPS}/{META}")
    if meta in writes:
        current = writes[meta]
    else:
        current = meta.read_text() if meta.is_file() else ""
    writes[html] = source.read_text()
    writes[meta] = _with_app(current, key, entry)
    relative = source.relative_to(template.root.resolve()).as_posix()
    return Copied(
        item,
        "report",
        relative,
        written=(f"{APPS}/{key}", f"{APPS}/{META}"),
        datasets=tuple(dict.fromkeys(QUERY_DATASET.findall(writes[html]))),
    )


def _meta_document(text: str) -> object:
    try:
        return parse_yaml(f"{APPS}/{META}", text)
    except ProjectError as error:
        raise TemplateError(str(error)) from None


def _meta_entry(template: Template, key: str) -> object:
    meta = project_path(template.root, f"{APPS}/{META}")
    document = _meta_document(meta.read_text(newline="")) if meta.is_file() else None
    apps = document.get("apps") if isinstance(document, dict) else None
    if not isinstance(apps, dict) or key not in apps:
        raise TemplateError(f"{key} has no entry in the template's {APPS}/{META}")
    return apps[key]


def _with_app(text: str, key: str, entry: object) -> str:
    """text with the app added first under apps:, in the indent the file uses
    there, and the rest of the file as it was."""
    where = f"{APPS}/{META}"
    document = _meta_document(text)
    document = {} if document is None else document
    apps = document.get("apps") if isinstance(document, dict) else None
    if not isinstance(document, dict) or not isinstance(apps or {}, dict):
        raise TemplateError(f"{where}: expected a mapping, with apps a mapping")
    if key in (apps or {}):
        raise TemplateError(f"{key} is already in {where}")
    block = yaml.safe_dump({key: entry}, sort_keys=False, allow_unicode=True)
    if "apps" not in document:
        head = f"{text.rstrip()}\n\n" if text.strip() else ""
        text = f"{head}apps:\n"
    return insert_under(text, "apps", block)


def _insert(
    root: Path, into: str, metrics: list[AmlField], writes: dict[Path, str]
) -> str:
    """Puts the metrics, tags included, before the closing brace of the one Dataset
    block of the file into."""
    target = project_path(root, into)
    if not target.is_file():
        raise TemplateError(f"{into} is not a file")
    try:
        datasets = [block for block in read_blocks(target) if block.kind == "dataset"]
    except AmlReadError as error:
        raise TemplateError(str(error)) from error
    if len(datasets) != 1:
        raise TemplateError(
            f"{into} must hold one Dataset block, and holds {len(datasets)}"
        )
    [dataset] = datasets
    defined = {field.name for field in dataset.fields}
    for metric in metrics:
        if metric.name in defined:
            raise TemplateError(f"{dataset.name} already defines {metric.name}")
        defined.add(metric.name)
    lines = target.read_text().splitlines(keepends=True)
    close = dataset.end_line - 1
    blocks = [_slice(m.path, m.start_line, m.end_line) for m in metrics]
    gap = "\n" if lines[close - 1].strip() else ""
    lines.insert(close, gap + "\n\n".join(blocks) + "\n")
    writes[target] = "".join(lines)
    return dataset.name
