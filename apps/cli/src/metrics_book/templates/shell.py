"""Lock names identify owned entries; labels delimit the bytes install may replace."""

import json
import re
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.perf.rules import RulesDumper
from metrics_book.project import parse_yaml, validate
from metrics_book.project.pages import load_shell
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.lock import sha256
from metrics_book.templates.paths import project_path

SHELL = "shell.yml"
SECTIONS = ("groups", "filters", "home", "guides")
# What install adds to a shell without a home, and removal takes away again.
HOME = "home:\n  metrics: []\n"
# The same for the guides: the project's own guides are guides.pages.
GUIDES = "guides:\n  pages: []\n"
# What install adds for a section whose sequence sits under another key.
NESTED = {"home": HOME, "guides": GUIDES}
# Where each section's sequence sits: the home's key numbers are home.metrics.
PATHS = {
    "groups": ("groups",),
    "filters": ("filters",),
    "home": ("home", "metrics"),
    "guides": ("guides", "pages"),
}


def _value(document: dict[str, Any] | None, section: str) -> Any:
    value: Any = document
    for key in PATHS[section]:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def _entries(document: dict[str, Any] | None, section: str) -> list[Any]:
    return _value(document, section) or []


def _key(entry: Any) -> str:
    """A group or filter is owned by its name, a key number or a guide by
    itself (a guide written as a mapping, by its page)."""
    if isinstance(entry, str):
        return entry
    return str(entry["page"] if "page" in entry else entry["name"])


def _node(document: yaml.Node | None, section: str) -> yaml.Node | None:
    node = document
    for key in PATHS[section]:
        if not isinstance(node, yaml.MappingNode):
            return None
        node = next((value for k, value in node.value if k.value == key), None)
    return node


def _add_empty_list(text: str, section: str) -> str:
    """Give an existing mapping such as `guides: {hide: [...]}` its empty list."""
    top, key = PATHS[section]
    root = yaml.compose(text)
    entries = root.value if isinstance(root, yaml.MappingNode) else []
    parent = next((value for k, value in entries if k.value == top), None)
    if not isinstance(parent, yaml.MappingNode):
        raise TemplateError(f"shell.yml: {top} must list {key}: []")
    if parent.flow_style:
        at = parent.end_mark.index - 1
        return text[:at] + (", " if parent.value else "") + f"{key}: []" + text[at:]
    at = parent.end_mark.index
    lead = "" if text[:at].endswith("\n") else "\n"
    pad = " " * parent.value[0][0].start_mark.column
    return text[:at] + f"{lead}{pad}{key}: []\n" + text[at:]


def shell_block(document: dict[str, Any], names: dict[str, set[str]]) -> bytes:
    for section in SECTIONS:
        selected = [
            _key(entry)
            for entry in _entries(document, section)
            if _key(entry) in names[section]
        ]
        if len(selected) != len(set(selected)):
            raise TemplateError(f"shell.yml: ambiguous template ownership in {section}")
    block: dict[str, Any] = {
        section: [
            entry
            for entry in _entries(document, section)
            if _key(entry) in names[section]
        ]
        for section in SECTIONS
    }
    home = block.pop("home")
    if home:
        # Shaped as in shell.yml; without key numbers the digest is unchanged.
        block["home"] = {"metrics": home}
    guides = block.pop("guides")
    if guides:
        # The same: a template without guides keeps its digest.
        block["guides"] = {"pages": guides}
    return json.dumps(block, sort_keys=True).encode()


def _names(template_id: str, edits: Sequence[str]) -> dict[str, set[str]]:
    return {
        section: {
            edit.removeprefix(f"shell_{section}:{template_id}:")
            for edit in edits
            if edit.startswith(f"shell_{section}:{template_id}:")
        }
        for section in SECTIONS
    }


def _expected(template_id: str, edits: Sequence[str]) -> str | None:
    prefix = f"shell:{template_id}:"
    return next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )


def _source(template: Template) -> dict[str, Any] | None:
    for part in template.parts:
        if part.kind == "shell":
            if part.source != SHELL or part.destination != SHELL:
                raise TemplateError(
                    "A shell part names shell.yml as its source and destination"
                )
            if not project_path(template.root, SHELL).is_file():
                raise TemplateError("The shell source must be a regular shell.yml file")
            source = load_shell(template.root)
            if "teams" in (source.get("home") or {}):
                # Teams are the project's roles: a template cannot name them.
                raise TemplateError(
                    "A template's shell.yml lists no home.teams; a project adds them"
                )
            return source
    return None


def _read(root: Path) -> dict[str, Any]:
    return load_shell(project_path(root, SHELL).parent)


def _span(text: str, template_id: str, section: str) -> tuple[int, int] | None:
    label = rf"[ ]*# template:{re.escape(template_id)}@[^\n]+ shell {section}"
    pattern = rf"\n{label} begin\n.*?{label} end\n(?:[ ]*(?=\]))?"
    blocks = list(re.finditer(pattern, text, re.DOTALL))
    markers = re.findall(
        rf"# template:{re.escape(template_id)}@[^\n]+ shell {section} (?:begin|end)",
        text,
    )
    if not blocks and not markers:
        return None
    if len(blocks) != 1 or len(markers) != 2:
        raise TemplateError(f"shell.yml: restore its one labelled {section} block")
    start, end = blocks[0].span()
    padding = blocks[0].group().rsplit("\n", 1)[-1]
    preceding = text[:start].rsplit("\n", 1)[-1]
    key = PATHS[section][-1]
    if padding and preceding.strip() and not re.search(rf"{key}:\s*\[", preceding):
        # A formatted collection with project entries retains its closing indent.
        end -= len(padding)
    return start, end


def _splice(text: str, template: Template, source: dict[str, Any]) -> str:
    for section in SECTIONS:
        span = _span(text, template.id, section)
        old_body = ""
        if span is not None:
            old_body = "\n".join(text[span[0] : span[1]].splitlines()[2:-1]).strip()
            text = text[: span[0]] + text[span[1] :]
        depth = 2 * len(PATHS[section])
        entries = _entries(source, section)
        if not entries:
            remaining = parse_yaml(SHELL, text)
            if span is not None and _value(remaining, section) is None:
                text = text[: span[0]] + f"\n{' ' * depth}[]\n" + text[span[0] :]
            if span is not None and section in NESTED and NESTED[section] in text:
                # What install added for an absent home or guides goes again with it.
                added = NESTED[section]
                start = text.index(added)
                if start == 0 or text[start - 1] == "\n":
                    # Keys the project put beside it, such as home.teams, stay
                    # under their parent key: then only the empty list goes.
                    top, key = PATHS[section]
                    alone = (parse_yaml(SHELL, text) or {}).get(top) == {key: []}
                    keep = 0 if alone else added.index("\n") + 1
                    text = text[: start + keep] + text[start + len(added) :]
            continue
        node = _node(yaml.compose(text), section)
        if node is None:
            top = PATHS[section][0]
            if section in NESTED and top in (parse_yaml(SHELL, text) or {}):
                text = _add_empty_list(text, section)
            else:
                text += ("" if not text or text.endswith("\n") else "\n") + (
                    NESTED.get(section, f"{section}: []\n")
                )
            node = _node(yaml.compose(text), section)
        if not isinstance(node, yaml.SequenceNode):
            raise TemplateError(
                f"shell.yml: {'.'.join(PATHS[section])} must be a sequence"
            )
        indent = depth + 2 if node.flow_style else depth
        pad = " " * (depth + 2)
        label = (
            f"{' ' * indent}# template:{template.id}@{template.version} shell {section}"
        )
        closing = ""
        if node.flow_style:
            position = span[0] if span is not None else node.end_mark.index - 1
            prefix = old_body.startswith(",") if span is not None else bool(node.value)
            # Flow entries keep their generated text when the project runs Prettier.
            body = (f"{pad},\n" if prefix else "") + "".join(
                f"{pad}# prettier-ignore\n{pad}" + json.dumps(entry) + ",\n"
                for entry in entries
            )
            closing = " " * depth if text[position:].startswith("]") else ""
        else:
            position = span[0] if span is not None else node.end_mark.index
            body = "".join(
                " " * node.start_mark.column + line + "\n"
                for line in yaml.dump(
                    entries, Dumper=RulesDumper, sort_keys=False
                ).splitlines()
            )
        block = f"\n{label} begin\n{body}{label} end\n{closing}"
        text = text[:position] + block + text[position:]
    validate(SHELL, parse_yaml(SHELL, text), "shell")
    return text


def _checked_text(
    root: Path, template: Template, edits: Sequence[str], force: bool = False
) -> str:
    target = project_path(root, SHELL)
    text = (
        target.read_text(newline="")
        if target.is_file()
        else "groups: []\nfilters: []\n"
    )
    names = _names(template.id, edits)
    document = _read(root)
    actual = sha256(shell_block(document, names))
    for section in SECTIONS:
        span = _span(text, template.id, section)
        if names[section]:
            if span is None:
                raise TemplateError(f"shell.yml: restore the labelled {section} block")
            # A name outside the physical block must never be claimed by --force.
            outside = text[: span[0]] + text[span[1] :]
            outside_document = parse_yaml(SHELL, outside) or {}
            outside_entries = _entries(outside_document, section)
            if [
                entry
                for entry in _entries(document, section)
                if _key(entry) not in names[section]
            ] != outside_entries:
                raise TemplateError(
                    f"shell.yml: move project-owned {section} entries "
                    "outside the template block"
                )
            if any(_key(entry) in names[section] for entry in outside_entries):
                raise TemplateError(
                    f"shell.yml: ambiguous template ownership in {section}"
                )
    expected = _expected(template.id, edits)
    if expected is not None and actual != expected and not force:
        raise TemplateError("shell.yml: template block changed since installed")
    return text


def installed_shell(text: str, templates: Sequence[Template]) -> str:
    """A shell.yml with no template block yet, as installing templates leaves it."""
    for template in templates:
        source = _source(template)
        if source is not None:
            text = _splice(text, template, source)
    return text


def reconcile_shell(
    root: Path, template: Template, edits: Sequence[str]
) -> tuple[dict[str, str | None], tuple[str, ...]]:
    source = _source(template)
    if source is None:
        return {}, ()
    text = _checked_text(root, template, edits)
    names = _names(template.id, edits)
    wanted_names = {
        section: {_key(entry) for entry in _entries(source, section)}
        for section in SECTIONS
    }
    existing = _read(root)
    for section in SECTIONS:
        if any(
            _key(entry) in wanted_names[section] - names[section]
            for entry in _entries(existing, section)
        ):
            raise TemplateError(
                f"shell.yml: refuse to replace an unlabelled {section} entry"
            )
    wanted = sha256(shell_block(source, wanted_names))
    owned = (
        f"shell:{template.id}:{wanted}",
        *(
            f"shell_{section}:{template.id}:{name}"
            for section in SECTIONS
            for name in sorted(wanted_names[section])
        ),
    )
    if _expected(template.id, edits) == wanted:
        return {}, owned
    return {SHELL: _splice(text, template, source)}, owned


def undo_shell(
    root: Path, template: Template, edits: Sequence[str], force: bool
) -> dict[str, str | None]:
    if _expected(template.id, edits) is None or not project_path(root, SHELL).is_file():
        return {}
    text = _checked_text(root, template, edits, force)
    return {SHELL: _splice(text, template, {})}


def shell_problems(root: Path, template: Template, edits: Sequence[str]) -> list[str]:
    source = _source(template)
    if source is None:
        return []
    _checked_text(root, template, edits)
    names = _names(template.id, edits)
    wanted_names = {
        section: {_key(entry) for entry in _entries(source, section)}
        for section in SECTIONS
    }
    wanted = shell_block(source, wanted_names)
    if shell_block(_read(root), names) != wanted or _expected(
        template.id, edits
    ) != sha256(wanted):
        return ["shell.yml: template block differs from template or lock"]
    return []


def remaining_page_check(root: Path, template: Template) -> Callable[[], None]:
    def problems() -> dict[tuple[Path, str, str], Problem]:
        blocks = read_repo(root / "semantic") if (root / "semantic").is_dir() else ()
        return {
            (problem.path, problem.code, repr(problem.value)): problem
            for problem in check_pages(root / "semantic", blocks)
        }

    before = problems()

    def check() -> None:
        for key, problem in problems().items():
            if key in before:
                continue
            field = f"{problem.path.relative_to(root).as_posix()}." + re.sub(
                r"\.(\d+)(?=\.|$)", r"[\1]", problem.field
            )
            raise refuse(
                codes.TEMPLATE_REFUSED,
                "Removal would leave a reference to a removed template name.",
                field=field,
                value=str(problem.value),
                suggestion=(
                    f"Remove the reference at {field} before removing {template.id}."
                ),
            )

    return check
