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
SECTIONS = ("groups", "filters")


def shell_block(document: dict[str, Any], names: dict[str, set[str]]) -> bytes:
    for section in SECTIONS:
        selected = [
            entry["name"]
            for entry in document.get(section, [])
            if entry["name"] in names[section]
        ]
        if len(selected) != len(set(selected)):
            raise TemplateError(f"shell.yml: ambiguous template ownership in {section}")
    return json.dumps(
        {
            section: [
                entry
                for entry in document.get(section, [])
                if entry["name"] in names[section]
            ]
            for section in SECTIONS
        },
        sort_keys=True,
    ).encode()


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
            return load_shell(template.root)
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
    if padding and preceding.strip() and not re.search(rf"{section}:\s*\[", preceding):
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
        entries = source.get(section, [])
        if not entries:
            remaining = parse_yaml(SHELL, text)
            if span is not None and remaining.get(section) is None:
                text = text[: span[0]] + "\n  []\n" + text[span[0] :]
            continue
        document = yaml.compose(text)
        node = (
            next((value for key, value in document.value if key.value == section), None)
            if document
            else None
        )
        if node is None:
            text += (
                "" if not text or text.endswith("\n") else "\n"
            ) + f"{section}: []\n"
            document = yaml.compose(text)
            node = next(value for key, value in document.value if key.value == section)
        if not isinstance(node, yaml.SequenceNode):
            raise TemplateError(f"shell.yml: {section} must be a sequence")
        indent = 4 if node.flow_style else 2
        label = (
            f"{' ' * indent}# template:{template.id}@{template.version} shell {section}"
        )
        closing = ""
        if node.flow_style:
            position = span[0] if span is not None else node.end_mark.index - 1
            prefix = old_body.startswith(",") if span is not None else bool(node.value)
            # Flow entries keep their generated text when the project runs Prettier.
            body = ("    ,\n" if prefix else "") + "".join(
                "    # prettier-ignore\n    " + json.dumps(entry) + ",\n"
                for entry in entries
            )
            closing = "  " if text[position:].startswith("]") else ""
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
            outside_entries = outside_document.get(section, []) or []
            if [
                entry
                for entry in document.get(section, [])
                if entry["name"] not in names[section]
            ] != outside_entries:
                raise TemplateError(
                    f"shell.yml: move project-owned {section} entries "
                    "outside the template block"
                )
            if any(entry["name"] in names[section] for entry in outside_entries):
                raise TemplateError(
                    f"shell.yml: ambiguous template ownership in {section}"
                )
    expected = _expected(template.id, edits)
    if expected is not None and actual != expected and not force:
        raise TemplateError("shell.yml: template block changed since installed")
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
        section: {entry["name"] for entry in source.get(section, [])}
        for section in SECTIONS
    }
    existing = _read(root)
    for section in SECTIONS:
        if any(
            entry["name"] in wanted_names[section] - names[section]
            for entry in existing.get(section, [])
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
        section: {entry["name"] for entry in source.get(section, [])}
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
