"""Keep removal edits formatted without rewriting other project nodes."""

import json
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path

import yaml

from metrics_book.checks.registry import CHECK_DEADLINE_SECONDS
from metrics_book.checks.runner import subprocess_runner
from metrics_book.dev import DevError
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.formatting import FORMATTERS, format_plan
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import parse_yaml
from metrics_book.templates.paths import project_path


def _end(node: yaml.Node) -> int:
    if isinstance(node, yaml.SequenceNode) and not node.flow_style and node.value:
        return _end(node.value[-1])
    if isinstance(node, yaml.MappingNode) and not node.flow_style and node.value:
        return _end(node.value[-1][1])
    return node.end_mark.index


def _collections(text: str) -> dict[str, tuple[int, int]]:
    document = yaml.compose(text)
    if isinstance(document, yaml.MappingNode):
        return {
            key.value: (key.start_mark.index, _end(value))
            for key, value in document.value
        }
    return {"": (document.start_mark.index, _end(document))} if document else {}


def _scoped(before: str, edited: str, formatted: str, suffix: str) -> str:
    if suffix in (".yml", ".yaml", ".json"):
        old = parse_yaml("before removal", before)
        new = parse_yaml("after removal", edited)
        changed = (
            {key for key in new if key not in old or old[key] != new[key]}
            if isinstance(old, dict) and isinstance(new, dict)
            else {""}
        )
        spans, replacements = _collections(edited), _collections(formatted)
        for key in sorted(
            changed & spans.keys() & replacements.keys(),
            key=lambda k: spans[k][0],
            reverse=True,
        ):
            start, end = spans[key]
            other_start, other_end = replacements[key]
            edited = edited[:start] + formatted[other_start:other_end] + edited[end:]
        return edited
    original, lines, candidate = (
        before.splitlines(True),
        edited.splitlines(True),
        formatted.splitlines(True),
    )
    touched = [
        (j, k)
        for tag, _, _, j, k in SequenceMatcher(None, original, lines).get_opcodes()
        if tag != "equal"
    ]
    for tag, i, j, k, end in reversed(
        SequenceMatcher(None, lines, candidate).get_opcodes()
    ):
        if tag != "equal" and any(i <= stop and j >= start for start, stop in touched):
            lines[i:j] = candidate[k:end]
    return "".join(lines)


@dataclass(frozen=True)
class RemovalFormatting:
    before: dict[str, str]
    context: Path
    original_root: Path
    warnings: tuple[dict[str, str], ...]

    def _prettier(self, name: str, text: str) -> str:
        formatter = next(item for item in FORMATTERS if item.name == "prettier")
        try:
            return SubprocessExecutor().capture(
                (
                    *formatter.argv,
                    "--stdin-filepath",
                    str(project_path(self.original_root, name)),
                ),
                self.context,
                stdin=text,
                timeout=CHECK_DEADLINE_SECONDS,
            )
        except DevError as error:
            raise refuse(
                codes.TEMPLATE_REFUSED,
                "The formatter could not format the removal edit.",
                field=name,
                value=error.value,
                suggestion=f"Run mb fmt {name} and fix its error.",
            ) from error

    def apply(self, root: Path) -> None:
        for name, before in self.before.items():
            path = project_path(root, name)
            edited = path.read_text(newline="")
            kept = edited
            try:
                for invocation in format_plan(root, [path], context=self.context):
                    if invocation.name == "prettier":
                        path.write_bytes(self._prettier(name, edited).encode())
                        continue
                    outcome = subprocess_runner(invocation.argv, self.context)
                    if outcome.exit_code:
                        raise refuse(
                            codes.TEMPLATE_REFUSED,
                            "The formatter could not format the removal edit.",
                            field=name,
                            value=outcome.exit_code,
                            suggestion=f"Run mb fmt {name} and fix its error.",
                        )
                scoped = _scoped(
                    before, edited, path.read_text(newline=""), path.suffix
                )
                path.write_bytes(scoped.encode())
                for invocation in format_plan(
                    root, [path], check=True, context=self.context
                ):
                    exit_code = (
                        int(self._prettier(name, scoped) != scoped)
                        if invocation.name == "prettier"
                        else subprocess_runner(invocation.argv, self.context).exit_code
                    )
                    if exit_code:
                        raise refuse(
                            codes.TEMPLATE_REFUSED,
                            "Formatting would change a node outside the removal edit.",
                            field=name,
                            value=exit_code,
                            suggestion=f"Run mb fmt {name} and review its diff.",
                        )
                kept = scoped
            finally:
                path.write_bytes(kept.encode())


def prepare_formatting(
    root: Path, edits: dict[str, str | None], context: Path
) -> RemovalFormatting:
    original_root = context.resolve()
    # Known edit paths need repository policy without Git file discovery.
    context = next(
        (
            directory
            for directory in (original_root, *original_root.parents)
            if (directory / ".git").exists()
        ),
        original_root,
    )
    warnings = []
    eligible = {}
    for name, edited in edits.items():
        path = project_path(root, name)
        if edited is None or not path.is_file():
            continue
        before = path.read_text(newline="")
        if before == edited:
            continue
        original = project_path(original_root, name)
        original_file = (
            original.relative_to(context)
            if original.is_relative_to(context)
            else original
        )
        checks = format_plan(context, [original_file], check=True, context=context)
        if not checks:
            continue
        if any(check.name == "prettier" for check in checks):
            prettier = next(item for item in FORMATTERS if item.name == "prettier")
            information = subprocess_runner(
                (*prettier.argv, "--file-info", str(original_file)), context
            )
            if information.exit_code:
                raise refuse(
                    codes.TEMPLATE_REFUSED,
                    "Cannot read the file's formatter policy.",
                    field=name,
                    suggestion=f"Run mb fmt --check {name}.",
                )
            if json.loads(information.output)["ignored"]:
                continue
        outcomes = [subprocess_runner(check.argv, context) for check in checks]
        if any(
            not outcome.started or outcome.exit_code not in (0, 1)
            for outcome in outcomes
        ):
            raise refuse(
                codes.TEMPLATE_REFUSED,
                "The project's formatter could not check this file.",
                field=name,
                suggestion=f"Run mb fmt --check {name} and fix its error.",
            )
        if any(outcome.exit_code for outcome in outcomes):
            warnings.append({"file": name, "suggestion": "mb fmt"})
            continue
        eligible[name] = before
    return RemovalFormatting(eligible, context, original_root, tuple(warnings))
