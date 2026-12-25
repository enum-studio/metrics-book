import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path

import yaml

from metrics_book import project
from metrics_book.brand.assets import ensure_inside


def set_top_level(text: str, key: str, value: str) -> str | None:
    """stack.yml's text with the top-level key's version or number set to value,
    the rest of the file as it was; None when there is not exactly one such line."""
    result, count = re.subn(
        rf"^((?:{key}|\"{key}\"|'{key}'):[ \t]*)"
        r"(?:\"[0-9.]+\"|'[0-9.]+'|[0-9.]+)(?=[ \t]*(?:#|\r?$))",
        rf"\g<1>{value}",
        text,
        count=1,
        flags=re.MULTILINE,
    )
    return result if count == 1 else None


def write_core_format(root: Path) -> None:
    """Writes the format this core reads into the project's stack.yml before a
    migration reads the project: the core's readers read that format only, and
    every migration in the chain reads with them. mb upgrade writes the target
    format again after the last migration."""
    stack = root / project.STACK_FILE
    ensure_inside(root, stack)
    text = set_top_level(stack.read_text(newline=""), "format", str(project.FORMAT))
    if text is None:
        raise project.ProjectError(
            f"{project.STACK_FILE}: cannot rewrite the format line"
        )
    stack.write_text(text, newline="")


WAREHOUSE = "warehouse"
GONE_SETTINGS = frozenset(
    {"reader_service_account", "extra_outbound_hosts", "reader_user", "reader_role"}
)
"""The settings of a cloud warehouse's serving half, which format 5 has not."""


@contextmanager
def readable_stack(root: Path) -> Iterator[None]:
    """stack.yml with its warehouse as this core reads it, for the steps inside,
    and then as it was: only format_5 says what it changed there."""
    path = root / project.STACK_FILE
    ensure_inside(root, path)
    before = path.read_text(newline="")
    path.write_text(current_warehouse(before), newline="")
    try:
        yield
    finally:
        path.write_text(before, newline="")


def current_warehouse(text: str) -> str:
    """stack.yml's text with its warehouse as format 5 has it: `postgres` is
    `duckdb` with no settings, and the serving settings of any other type are
    gone. Every other line stays; a warehouse written in a way whose lines cannot
    be edited is written again as one flow mapping."""
    document = project.parse_yaml(project.STACK_FILE, text)
    tree = yaml.compose(text, Loader=yaml.SafeLoader)
    warehouse = document.get(WAREHOUSE) if isinstance(document, dict) else None
    if not isinstance(warehouse, dict):
        return text
    settings = warehouse.get("settings")
    if warehouse.get("type") == "postgres":
        wanted = {**warehouse, "type": "duckdb", "settings": {}}
        replaced: dict[str, str | None] = {"type": "duckdb", "settings": "{}"}
    elif isinstance(settings, dict) and GONE_SETTINGS & settings.keys():
        kept = {k: v for k, v in settings.items() if k not in GONE_SETTINGS}
        wanted = {**warehouse, "settings": kept}
        replaced = dict.fromkeys(GONE_SETTINGS)
    else:
        return text
    expected = {**document, WAREHOUSE: wanted}
    block = _value(tree, WAREHOUSE)
    if not isinstance(block, yaml.MappingNode):
        raise project.ProjectError(
            f"{project.STACK_FILE}: write warehouse as a mapping of its own"
        )
    lines = block if "type" in replaced else _value(block, "settings")
    whole = yaml.safe_dump(wanted, default_flow_style=True, sort_keys=False, width=4096)
    start, end = block.start_mark.index, _end(text, block)
    for edited in (
        _with_keys(text, lines, replaced),
        f"{text[:start]}{whole.strip()}{text[end:]}",
    ):
        try:
            if project.parse_yaml(project.STACK_FILE, edited) == expected:
                return edited
        except project.ProjectError:
            continue
    raise project.ProjectError(
        f"{project.STACK_FILE}: cannot rewrite the warehouse block",
        suggestion="write warehouse as a plain block with type and settings",
    )


def _value(mapping: yaml.Node | None, key: str) -> yaml.Node | None:
    if not isinstance(mapping, yaml.MappingNode):
        return None
    return next((value for name, value in mapping.value if name.value == key), None)


def _end(text: str, node: yaml.Node) -> int:
    """Where the node's own text ends: a block mapping's end mark is the next
    key, past the blank lines and comments between them."""
    children: list[yaml.Node] = []
    if isinstance(node, yaml.MappingNode) and not node.flow_style:
        children = [child for pair in node.value for child in pair]
    elif isinstance(node, yaml.SequenceNode) and not node.flow_style:
        children = list(node.value)
    if children:
        return _end(text, children[-1])
    return int(node.end_mark.index)


def _with_keys(
    text: str, mapping: yaml.Node | None, values: Mapping[str, str | None]
) -> str:
    """The text with each named key of a block mapping set to its value, or its
    lines removed where the value is None."""
    if not isinstance(mapping, yaml.MappingNode) or mapping.flow_style:
        return text
    for key, value in reversed(mapping.value):
        if key.value not in values:
            continue
        end = _end(text, value)
        new = values[key.value]
        if new is not None:
            # A block under its key moves up beside it.
            own = "\n" in text[key.end_mark.index : value.start_mark.index]
            head = f"{text[: key.end_mark.index]}: " if own else ""
            text = f"{head or text[: value.start_mark.index]}{new}{text[end:]}"
            continue
        first = text.rfind("\n", 0, key.start_mark.index) + 1
        last = text.find("\n", end)
        text = text[:first] + (text[last + 1 :] if last >= 0 else "")
    return text
