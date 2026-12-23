"""Change one resource's labels in the resource's own file, touching nothing else.

`mb labels apply` and `remove` use this. The text of a YAML file is edited in
place, so comments, order and quoting stay; the result is read back and must
equal the old document with only the labels changed, or the edit is refused
(`labels.edit_unsafe`) and the person edits the key by hand. The places each
kind keeps its labels are in `label_uses`.
"""

import json
import re
from typing import Any

import yaml

from metrics_book.project.label_uses import DBT_KINDS, LabelUse
from metrics_book.project.labels import PREFIX

DBT = {*DBT_KINDS.values(), "dbt_source"}
Step = str | int


class UnsafeEditError(Exception):
    """The file is written in a form that cannot be changed without other edits."""


def edit_labels(text: str, use: LabelUse, labels: list[str], remove: str | None) -> str:
    """The file's text with `use`'s labels changed to `labels`.

    For a removal, `remove` names the label to drop from every place it is
    written; otherwise `labels` is the new list. Raises UnsafeEditError."""
    if "\r" in text:
        raise UnsafeEditError("the file has Windows line endings")
    if use.kind in ("dataset", "model", "dimension", "measure", "metric"):
        return _aml(text, use, labels, remove)
    if use.kind == "pipeline":
        return _json(text, labels)
    if use.kind == "term":
        return _frontmatter(text, use, labels, remove)
    return _yaml(text, use, labels, remove)


# AML


def _aml(text: str, use: LabelUse, labels: list[str], remove: str | None) -> str:
    lines = text.splitlines(keepends=True)
    start = use.line - 1
    if not 0 <= start < len(lines):
        raise UnsafeEditError("the resource is not where it was read")
    if remove is None:
        names = [
            each.removeprefix(PREFIX) for each in use.labels if isinstance(each, str)
        ]
        added = [each for each in labels if each not in names]
        line = lines[start]
        indent = line[: len(line) - len(line.lstrip(" \t"))]
        for label in reversed(added):
            lines.insert(start, f"{indent}@tag('{PREFIX}{label}')\n")
        return "".join(lines)
    pattern = re.compile(rf"@tag\(\s*(['\"]){PREFIX}{re.escape(remove)}\1\s*\)")
    found = False
    index = start
    while index < len(lines) and index < start + 60:
        line = lines[index]
        if pattern.search(line):
            found = True
            rest = pattern.sub("", line)
            if rest.strip():
                lines[index] = rest
            else:
                del lines[index]
                continue
        elif (
            "@tag(" not in line and line.strip() and not line.lstrip().startswith("//")
        ):
            break
        index += 1
    if not found:
        raise UnsafeEditError(f"the tag {PREFIX}{remove} is not before the resource")
    return "".join(lines)


# JSON (a pipeline's catalog.json)


def _json(text: str, labels: list[str]) -> str:
    """A pipeline's catalog.json has no comments, so it is read and written whole:
    keys keep their order and the file's indent, and a quirk of layout (spacing
    inside a line, escaped characters) is normalised. The data is unchanged."""
    try:
        document = json.loads(text) if text.strip() else {}
    except ValueError as error:
        raise UnsafeEditError("the file is not JSON") from error
    if not isinstance(document, dict):
        raise UnsafeEditError("the file is not a JSON object")
    indent: int | str = 2
    match = re.search(r"\n([ \t]+)\"", text)
    if match:
        indent = match.group(1) if "\t" in match.group(1) else len(match.group(1))
    document["labels"] = labels
    out = json.dumps(document, indent=indent, ensure_ascii=False)
    if not text or text.endswith("\n"):
        out += "\n"
    return out


# Terms: YAML frontmatter


def _frontmatter(
    text: str, use: LabelUse, labels: list[str], remove: str | None
) -> str:
    lines = text.split("\n")
    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        raise UnsafeEditError("the term has no frontmatter")
    end = lines.index("---", 1)
    head = "\n".join(lines[1:end]) + "\n"
    changed = _yaml(head, use, labels, remove)
    return "\n".join(["---", *changed.rstrip("\n").split("\n"), *lines[end:]])


# YAML


def _path(use: LabelUse) -> list[Step]:
    """The keys from the document to the mapping that holds the resource's labels."""
    field = use.field
    if use.kind in DBT:
        parts = re.findall(r"([a-z_]+)\[(\d+)\]", field)
        steps: list[Step] = []
        for key, index in parts:
            steps += [key, int(index)]
        return steps
    if use.kind in ("report", "report_folder"):
        key = field.split(".", 1)[0]
        name = field[len(key) + 1 : -len(".labels")]
        return [key, name]
    if use.kind == "sync":
        index = re.fullmatch(r"syncs\[(\d+)\]\.labels", field)
        if not index:
            raise UnsafeEditError("the sync is not where it was read")
        return ["syncs", int(index.group(1))]
    return []


def _child(node: yaml.Node, step: Step) -> tuple[yaml.Node | None, yaml.Node | None]:
    """(key node, value node) of a step in a block mapping or sequence."""
    if isinstance(node, yaml.MappingNode) and isinstance(step, str):
        for key, value in node.value:
            if isinstance(key, yaml.ScalarNode) and key.value == step:
                return key, value
    elif (
        isinstance(node, yaml.SequenceNode)
        and isinstance(step, int)
        and step < len(node.value)
    ):
        return None, node.value[step]
    return None, None


def _walk(root: yaml.Node, steps: list[Step]) -> yaml.Node | None:
    node: yaml.Node | None = root
    for step in steps:
        if node is None:
            return None
        _, node = _child(node, step)
    return node


def _shared(root: yaml.Node) -> set[int]:
    """The ids of the nodes more than one place in the document reaches: an anchor
    and its aliases. Editing one of them would change every place."""
    reached: dict[int, int] = {}
    seen: set[int] = set()
    stack = [root]
    while stack:
        node = stack.pop()
        if id(node) in seen:
            continue
        seen.add(id(node))
        children: list[yaml.Node] = []
        if isinstance(node, yaml.MappingNode):
            children = [part for pair in node.value for part in pair]
        elif isinstance(node, yaml.SequenceNode):
            children = list(node.value)
        for child in children:
            reached[id(child)] = reached.get(id(child), 0) + 1
            stack.append(child)
    return {each for each, count in reached.items() if count > 1}


def _refuse_shared(
    root: yaml.Node, target: yaml.Node, candidates: list[list[Step]]
) -> None:
    """Refuse when the resource, or any mapping or list the labels sit in, is
    shared through an anchor and aliases."""
    shared = _shared(root)
    if not shared:
        return
    nodes: list[yaml.Node | None] = [target]
    for candidate in candidates:
        for depth in range(1, len(candidate) + 1):
            nodes.append(_walk(target, candidate[:depth]))
    if any(node is not None and id(node) in shared for node in nodes):
        raise UnsafeEditError(
            "the resource, its config or its meta is written once and shared "
            "through a YAML anchor, so a change would reach every place that uses it"
        )


def _block(node: yaml.Node | None) -> yaml.MappingNode:
    if not isinstance(node, yaml.MappingNode) or node.flow_style or not node.value:
        raise UnsafeEditError(
            "a mapping on the way is written as a flow mapping or is empty"
        )
    return node


def _offsets(text: str) -> list[int]:
    out, total = [], 0
    for line in text.splitlines(keepends=True):
        out.append(total)
        total += len(line)
    out.append(total)
    return out


def _last_line(text: str, node: yaml.Node) -> int:
    """The 0-based index of the last content line of a node."""
    lines = text.split("\n")
    end = node.end_mark
    own = end.line < len(lines) and lines[end.line][: end.column].strip() != ""
    stop = end.line + (1 if own else 0)
    stop = min(stop, len(lines))
    while stop > 0:
        stripped = lines[stop - 1].strip()
        if stripped and not stripped.startswith("#"):
            return stop - 1
        stop -= 1
    raise UnsafeEditError("the mapping has no content")


def _insert_after(text: str, node: yaml.MappingNode, entry: list[str]) -> str:
    lines = text.split("\n")
    column = node.value[0][0].start_mark.column
    at = _last_line(text, node)
    pad = " " * column
    lines[at + 1 : at + 1] = [pad + each for each in entry]
    return "\n".join(lines)


def _render(labels: list[str]) -> str:
    return "[" + ", ".join(labels) + "]"


def _replace_value(
    text: str, key: yaml.Node, value: yaml.Node, labels: list[str]
) -> str:
    """Rewrite one existing labels value."""
    if not isinstance(value, yaml.SequenceNode):
        raise UnsafeEditError("labels is not a list")
    start, end = value.start_mark, value.end_mark
    if text[start.index : start.index + 1] in ("*", "&"):
        raise UnsafeEditError("labels is an anchor or an alias")
    if value.flow_style:
        return text[: start.index] + _render(labels) + text[end.index :]
    lines = text.split("\n")
    first, last = start.line, _last_line(text, value)
    names = [_item_text(item) for item in value.value]
    dropped: set[int] = set()
    for name, item in zip(names, value.value, strict=True):
        if name not in labels:
            if item.start_mark.line != item.end_mark.line:
                raise UnsafeEditError("a label is written over several lines")
            dropped.add(item.start_mark.line)
    body = [
        line
        for number, line in enumerate(lines[first : last + 1], first)
        if number not in dropped
    ]
    pad = " " * start.column
    body += [f"{pad}- {name}" for name in labels if name not in names]
    if not labels:
        after = _offsets(text)[last + 1] - (1 if last + 1 < len(lines) else 0)
        return text[: key.end_mark.index] + ": []" + text[after:]
    lines[first : last + 1] = body
    return "\n".join(lines)


def _item_text(item: yaml.Node) -> str:
    return item.value if isinstance(item, yaml.ScalarNode) else ""


def _candidates(use: LabelUse) -> list[list[Step]]:
    if use.kind in DBT:
        return [["config", "meta", "labels"], ["meta", "labels"]]
    return [["labels"]]


def _set(document: Any, steps: list[Step], value: list[str]) -> None:
    node: Any = document
    for step in steps[:-1]:
        node = node[step] if isinstance(step, int) else node.setdefault(step, {})
    node[steps[-1]] = value


def _yaml(text: str, use: LabelUse, labels: list[str], remove: str | None) -> str:
    try:
        root = yaml.compose(text)
    except yaml.YAMLError as error:
        raise UnsafeEditError("the file is not readable YAML") from error
    base = _path(use)
    target = None if root is None else _walk(root, base)
    if root is None or target is None:
        raise UnsafeEditError("the resource is not where it was read")
    target = _block(target)
    for depth in range(1, len(base) + 1):
        _refuse_shared(root, _walk(root, base[:depth]) or target, [])
    _refuse_shared(root, target, _candidates(use))
    places = []
    for candidate in _candidates(use):
        holder = _walk(target, candidate[:-1])
        if isinstance(holder, yaml.MappingNode):
            key, value = _child(holder, candidate[-1])
            if key is not None and value is not None:
                if not isinstance(value, yaml.SequenceNode):
                    raise UnsafeEditError(
                        "labels is empty or a single value, not a list: "
                        "write it as a list by hand"
                    )
                places.append((candidate, key, value))
    if remove is not None and remove in use.labels:
        written = {
            _item_text(item)
            for _, _, value in places
            for item in getattr(value, "value", [])
        }
        if remove not in written:
            raise UnsafeEditError("the label comes from a merged or aliased mapping")
    new = text
    expected = yaml.safe_load(text)
    if remove is not None:
        # Rewrite from the bottom of the file up, so earlier offsets hold.
        for candidate, key, value in sorted(
            places, key=lambda each: -each[1].start_mark.index
        ):
            current = [_item_text(item) for item in getattr(value, "value", [])]
            kept = [name for name in current if name != remove]
            if kept != current:
                new = _replace_value(new, key, value, kept)
                _set(expected, [*base, *candidate], kept)
    elif places:
        candidate, key, value = places[0]
        new = _replace_value(text, key, value, labels)
        _set(expected, [*base, *candidate], labels)
    else:
        new, created = _create(text, target, use, labels)
        _set(expected, [*base, *created], labels)
    try:
        if yaml.safe_load(new) != expected:
            raise UnsafeEditError("the file would change beyond its labels")
    except yaml.YAMLError as error:
        raise UnsafeEditError("the edit would make the file unreadable") from error
    return new


def _create(
    text: str, target: yaml.MappingNode, use: LabelUse, labels: list[str]
) -> tuple[str, list[Step]]:
    """Write a labels key the resource does not have yet, and say where it went."""
    line = f"labels: {_render(labels)}"
    if use.kind not in DBT:
        return _insert_after(text, target, [line]), ["labels"]
    _, config = _child(target, "config")
    _, meta = _child(target, "meta")
    plain = (
        isinstance(config, yaml.MappingNode)
        and not config.flow_style
        and bool(config.value)
        and not any(
            isinstance(key, yaml.ScalarNode) and key.value == "<<"
            for key, _ in config.value
        )
    )
    if plain and isinstance(config, yaml.MappingNode):
        _, inner = _child(config, "meta")
        if inner is None:
            return (
                _insert_after(text, config, ["meta:", f"  {line}"]),
                ["config", "meta", "labels"],
            )
        if isinstance(inner, yaml.MappingNode) and not inner.flow_style and inner.value:
            return (
                _insert_after(text, inner, [line]),
                ["config", "meta", "labels"],
            )
    # A config in flow style, with no meta of its own and no merged layer, is left
    # as it is, and the labels go in the node's own meta, which dbt combines with
    # config.meta. dbt refuses a node with both, and a new config.meta would replace
    # the meta of a merged layer, so a config with either is edited by hand.
    if isinstance(config, yaml.MappingNode) and any(
        isinstance(key, yaml.ScalarNode) and key.value in ("<<", "meta")
        for key, _ in config.value
    ):
        raise UnsafeEditError(
            "the config merges a layer or holds a meta the labels cannot join: "
            "write meta: {<<: *layer_meta, labels: [...]} on the node by hand, "
            "with an anchor (&layer_meta) on the layer's meta"
        )
    if meta is not None:
        return _insert_after(text, _block(meta), [line]), ["meta", "labels"]
    if config is not None:
        return _insert_after(text, target, ["meta:", f"  {line}"]), ["meta", "labels"]
    return (
        _insert_after(text, target, ["config:", "  meta:", f"    {line}"]),
        ["config", "meta", "labels"],
    )
