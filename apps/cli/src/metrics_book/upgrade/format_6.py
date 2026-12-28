"""Format 5 to 6: a metric's description has eleven sections, each with one job.

Format 5 had thirteen, and one fact often stood in two of them. The migration
rewrites the description of every metric under `semantic/`, and keeps every word:

- When to use: the question goes to Question, each sentence with a metric link
  to Use instead, and any other list item to Watch out;
- Decisions, then Why it matters: Decision;
- Caveats and Not for: Watch out;
- Not the same as: Use instead, on the metric's own line;
- When it moves, then Moves with: When it moves.

Every other section stays as it is. A project's own section keeps its text and its
place after the core's; one that has the name of a new core section joins it.

`documentation.metric` in `conventions.yml` follows: a section is off only when
every section it came from was off, and an entry for an old section names the new.

A copy of a template's file is rewritten too, and still counts as unedited when it
did before. The text moves by rule, so the report asks the agent to read it again.
"""

import re
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import replace
from itertools import chain
from pathlib import Path

import yaml

from metrics_book import project
from metrics_book.brand.assets import ensure_inside
from metrics_book.semantic_rules.format import LABEL, edit_descriptions
from metrics_book.semantic_rules.links import BRACKET_LINK as METRIC_LINK
from metrics_book.semantic_rules.rules import METRIC_LINES, OPTIONAL_LINES
from metrics_book.templates.lock import file_digest, read_lock, write_lock
from metrics_book.upgrade.format_3 import CONVENTIONS, _files
from metrics_book.upgrade.stack_file import write_core_format

# Each section format 6 has not, and the one that takes its place.
MOVED: Mapping[str, str] = {
    "When to use": "Question",
    "Decisions": "Decision",
    "Why it matters": "Decision",
    "Caveats": "Watch out",
    "Not for": "Watch out",
    "Not the same as": "Use instead",
    "Moves with": "When it moves",
}
SECTIONS = (*METRIC_LINES, *OPTIONAL_LINES)
KNOWN = {name.casefold(): name for name in (*SECTIONS, *MOVED)}
# A link to a metric is a `[[key]]` in formats 5 and 6 (format_7.py moves it), so
# these are this migration's own and not what mb check reads today.
MOVES_LINE = re.compile(
    r"(?:- )?\[\[([^]\n]+)\]\]: (same way|opposite way|either way), (\S.*)"
)
MOVES_MEANT = re.compile(
    r"\s*(?:[-*+] )?\[\[[^]\n]+\]\](?::|.*\b(?:same|opposite|either) way\b)"
)
# A full stop ends a sentence before a capital, a link, bold text or code; the dot
# of a numbered item or of e.g. does not.
SENTENCE = re.compile(r"(?<=[.!?])(?<!\b\d\.)(?<!e\.g\.)(?<!i\.e\.)\s+(?=[A-Z\[*`])")
ITEM = re.compile(r"[-*+] +")
NEW_ITEM = re.compile(r"(?:[-*+]|\d+[.)]) ")
LEADING_LINK = re.compile(r"^(\s*(?:[-*+] )?)(?=\[\[)")
FOR_USE = re.compile(r"For (.+), use \[\[([^]\n]+)\]\]\.?")
STARTS_WITH_LINK = re.compile(r"\[\[([^]\n]+)\]\] (\w.*)", re.DOTALL)
READ_AGAIN = (
    "each metric's text moved to the new sections by rule, and no word is lost. "
    "Read each metric again: write Question as one question, cut what Use instead "
    "or Watch out now says twice, and name what is not counted in Left out "
    "(docs/standards/naming.md)"
)


def migrate(root: Path) -> dict[str, object] | None:
    """Moves the project at root to format 6 and says what it did; None when
    nothing changed."""
    write_core_format(root)
    changed_conventions = _write_conventions(root)
    lock = read_lock(root)
    locked = {
        path: template_id for template_id, entry in lock.items() for path in entry.files
    }
    moved: list[dict[str, object]] = []
    relocked: list[str] = []
    hashes: dict[str, dict[str, str]] = {}
    semantic = root / "semantic"
    for path in _files(semantic, (".aml",)) if semantic.is_dir() else ():
        ensure_inside(root, path)
        before = path.read_bytes()
        try:
            original = before.decode()
        except UnicodeError:
            continue
        text = edit_descriptions(original, move_description)
        if text == original:
            continue
        file = path.relative_to(root).as_posix()
        after = text.encode()
        path.write_bytes(after)
        moved.append({"file": file, "metrics": _changed_metrics(original, text)})
        template_id = locked.get(file)
        if (
            template_id is not None
            and file_digest(file, before) == lock[template_id].files[file]
        ):
            hashes.setdefault(template_id, {})[file] = file_digest(file, after)
            relocked.append(file)
    if hashes:
        write_lock(
            root,
            {
                template_id: replace(
                    entry, files=entry.files | hashes.get(template_id, {})
                )
                for template_id, entry in lock.items()
            },
        )
    if not (moved or changed_conventions):
        return None
    return {
        "descriptions_moved": moved,
        "templates_relocked": relocked,
        "conventions_rewritten": changed_conventions,
        "notice": READ_AGAIN if moved else None,
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    lines = []
    moved = report.get("descriptions_moved")
    for done in moved if isinstance(moved, list) else []:
        count = len(done["metrics"])
        lines.append(
            f"rewrote {done['file']}: the descriptions of {count} "
            f"{'metric' if count == 1 else 'metrics'}"
        )
    if report.get("conventions_rewritten"):
        lines.append(f"rewrote {CONVENTIONS}: documentation.metric")
    if report.get("notice"):
        lines.append(f"left for you: {report['notice']}")
    return lines


def _changed_metrics(before: str, after: str) -> list[str]:
    """The metrics whose description differs, by their order in the file."""
    names = re.compile(r"^[ \t]*metric[ \t]+(\w+)", re.MULTILINE)

    def blocks(text: str) -> dict[str, str]:
        parts = names.split(text)
        return dict(zip(parts[1::2], parts[2::2], strict=True))

    old = blocks(before)
    return [name for name, body in blocks(after).items() if old.get(name) != body]


def move_description(text: str) -> str:
    """A metric's description in format 6's sections. One that has none of the
    sections format 6 dropped is returned as it is."""
    labels = list(LABEL.finditer(text))
    if not any(KNOWN.get(m[2].casefold()) in MOVED for m in labels):
        return text
    indent = labels[0][1]
    stacked = not any(_space_before(text[: m.start()]) for m in labels[1:])
    old: dict[str, str] = {}
    for index, match in enumerate(labels):
        end = labels[index + 1].start() if index + 1 < len(labels) else len(text)
        name = KNOWN.get(match[2].casefold(), match[2])
        body = _dedent(text[match.end() : end], indent)
        old[name] = f"{old[name]}\n\n{body}".strip() if name in old else body
    new = {name: body for name, body in old.items() if name not in MOVED}
    question, watch, instead = _when_to_use(old.get("When to use", ""))
    for name in ("Caveats", "Not for", "Watch out"):
        lead = "Not for: " if name == "Not for" else ""
        watch += [lead + each for each in _statements(old.get(name, ""))]
    for name in ("Not the same as", "Use instead"):
        for each in _statements(old.get(name, "")):
            for sentence in SENTENCE.split(each):
                (instead if METRIC_LINK.search(sentence) else watch).append(sentence)
    left_out = old.get("Left out", "")
    if "\n" in left_out or METRIC_LINK.search(left_out):
        watch += [f"Left out: {each}" for each in _statements(left_out)]
        del new["Left out"]
    new |= {
        "Question": _paragraphs(question, old.get("Question", "")),
        "Decision": _paragraphs(
            old.get("Decisions", ""),
            old.get("Decision", ""),
            old.get("Why it matters", ""),
        ),
        "Watch out": _list(watch),
        "Use instead": "\n".join(_instead(instead)),
        "When it moves": _moves(
            old.get("When it moves", ""), old.get("Moves with", "")
        ),
    }
    order = [*SECTIONS, *(name for name in new if name not in SECTIONS)]
    written = [
        # A list starts on its own line, as the standard writes it.
        f"**{name}:**{chr(10) if ITEM.match(new[name]) else ' '}{new[name]}"
        for name in order
        if new.get(name)
    ]
    body = ("\n" if stacked else "\n\n").join(written)
    return (
        text[: labels[0].start()]
        + "\n".join(indent + line if line else "" for line in body.split("\n"))
        + text[len(text.rstrip()) :]
    )


def _space_before(text: str) -> bool:
    """Whether an empty line ends the text."""
    return text[len(text.rstrip()) :].count("\n") > 1


def _dedent(body: str, indent: str) -> str:
    return "\n".join(
        line.removeprefix(indent).rstrip() for line in body.split("\n")
    ).strip()


def _paragraphs(*texts: str) -> str:
    return "\n\n".join(text for text in texts if text)


def _statements(body: str) -> list[str]:
    """Each paragraph and each list item of a section, without its marker."""
    found: list[list[str]] = []
    fresh = True
    for line in body.split("\n"):
        if not line.strip():
            fresh = True
            continue
        item = ITEM.match(line)
        if item or fresh or not found:
            found.append([line[item.end() :] if item else line.strip()])
        else:
            found[-1].append(line.strip())
        fresh = False
    return ["\n".join(lines).strip() for lines in found]


def _when_to_use(body: str) -> tuple[str, list[str], list[str]]:
    """The question, the list items without a metric link, and the statements that
    link a metric."""
    head, items = [], []
    for index, line in enumerate(lines := body.split("\n")):
        if ITEM.match(line):
            items = _statements("\n".join(lines[index:]))
            break
        head.append(line)
    question: list[str] = []
    instead: list[str] = []
    for paragraph in _statements("\n".join(head)):
        kept: list[str] = []
        for sentence in SENTENCE.split(paragraph):
            (instead if METRIC_LINK.search(sentence) else kept).append(sentence)
        if kept:
            question.append(" ".join(kept))
    watch = [item for item in items if not METRIC_LINK.search(item)]
    instead += [item for item in items if METRIC_LINK.search(item)]
    # Question is required, so a text of links alone gives it the first one too.
    return "\n\n".join(question) or "".join(instead[:1]), watch, instead


def _list(items: Sequence[str]) -> str:
    return "\n".join("- " + item.replace("\n", "\n  ") for item in items)


def _instead(statements: Sequence[str]) -> Iterator[str]:
    """One line for each metric, with all that was said of it."""
    reasons: dict[str, list[str]] = {}
    for statement in statements:
        line = " ".join(statement.split())
        if match := FOR_USE.fullmatch(line):
            key, reason = match[2], f"for {match[1]}"
        elif match := STARTS_WITH_LINK.fullmatch(line):
            key, reason = match[1], match[2]
        else:
            found = METRIC_LINK.search(line)
            assert found is not None  # Only a statement with a link comes here.
            key = found[1]
            reason = re.sub(r"^\[\[[^]]+\]\]: *", "", line)
        if not re.search(r"\w", METRIC_LINK.sub("", reason)):
            reason = "the metric to read next to this one"
        reasons.setdefault(key, []).append(reason)
    for key, said in reasons.items():
        parts = [*(each.removesuffix(".") for each in said[:-1]), said[-1]]
        yield f"- [[{key}]]: {'; '.join(parts)}"


def _moves(prose: str, moves: str) -> str:
    """What to check first, then one line for each metric it moves with."""
    said: list[str] = []
    found: dict[str, list[str]] = {}
    ways: dict[str, str] = {}
    seen: set[tuple[str, ...]] = set()
    checked = _carried_on(prose)
    listed = [
        line if ITEM.match(line) else f"- {line}"
        for line in map(str.strip, _carried_on(moves))
        if line
    ]
    for index, line in enumerate([*checked, *listed]):
        match = MOVES_LINE.fullmatch(line.strip())
        if match is None:
            meant = index < len(checked) and MOVES_MEANT.match(line)
            said.append(LEADING_LINK.sub(r"\1Look at ", line) if meant else line)
            continue
        key, way, reason = match.groups()
        held = found.setdefault(key, [])
        if match.groups() in seen:
            continue
        seen.add(match.groups())
        # A reason under another direction than the one before it says which.
        held.append(reason if ways.get(key) == way else f"{way}, {reason}")
        ways[key] = way
    lines = [
        f"- [[{key}]]: "
        + "; ".join([*(each.removesuffix(".") for each in held[:-1]), held[-1]])
        for key, held in found.items()
    ]
    return "\n".join(filter(None, ["\n".join(said).strip(), *lines]))


def _carried_on(text: str) -> list[str]:
    """The text's lines. One about a metric takes in what carries it on: a line
    right after it that is no item, and any indented one. What is said of a metric
    then stays with it."""
    lines: list[str] = []
    about: int | None = None
    for line in text.split("\n"):
        meant = MOVES_MEANT.match(line) is not None
        follows = about == len(lines) - 1 and not NEW_ITEM.match(line)
        if (
            about is not None
            and line.strip()
            and not meant
            and (line[0].isspace() or follows)
        ):
            lines[about] += f" {ITEM.sub('', line.strip(), count=1)}"
            continue
        if line.strip():
            about = len(lines) if meant else None
        lines.append(line.rstrip())
    return lines


def _write_conventions(root: Path) -> bool:
    path = root / CONVENTIONS
    if not path.is_file() or path.is_symlink():
        return False
    ensure_inside(root, path)
    before = path.read_text(newline="")
    after = current_conventions(before)
    if after == before:
        return False
    path.write_text(after, newline="")
    return True


@contextmanager
def readable_conventions(root: Path) -> Iterator[None]:
    """conventions.yml as this core reads it, for the steps inside, and then as it
    was: only this migration says what it changed there."""
    path = root / CONVENTIONS
    if not path.is_file() or path.is_symlink():
        yield
        return
    ensure_inside(root, path)
    before = path.read_text(newline="")
    path.write_text(current_conventions(before), newline="")
    try:
        yield
    finally:
        path.write_text(before, newline="")


def current_conventions(text: str) -> str:
    """conventions.yml's text with `documentation.metric` in format 6's sections.
    The rest of the file stays as it was; a comment inside that entry moves to its
    top. A file that cannot be read, or written so that it says just this, stays
    for the check that names its fault."""
    try:
        document = project.parse_yaml(CONVENTIONS, text)
        tree = yaml.compose(text, Loader=yaml.SafeLoader)
    except (project.ProjectError, yaml.YAMLError):
        return text
    documentation = (
        document.get("documentation") if isinstance(document, dict) else None
    )
    metric = documentation.get("metric") if isinstance(documentation, dict) else None
    if not isinstance(documentation, dict) or not isinstance(metric, dict):
        return text
    wanted = _metric_template(metric)
    if wanted == metric:
        return text
    node = _value(_value(tree, "documentation"), "metric")
    start, end = node.start_mark.index, _end(node)
    newline = "\r\n" if "\r\n" in text else "\n"
    comments = [
        found[0].strip()
        for found in re.finditer(r"(?:^|(?<=\s))#[^\r\n]*", text[start:end])
    ]
    flow = bool(getattr(node, "flow_style", False))
    written = yaml.safe_dump(
        wanted, sort_keys=False, default_flow_style=flow, width=10_000
    ).strip()
    # The dump quotes off, which YAML 1.1 reads as false; this file's reader does not.
    written = written.replace("'off':", "off:")
    if flow:
        tail = text[end:].rstrip("\r\n")
        changed = text[:start] + written + newline.join([tail, *comments, ""])
    else:
        lines = [*comments, *written.split("\n")]
        joined = (newline + " " * node.start_mark.column).join(lines)
        changed = text[:start] + joined + text[end:]
    expected = {**document, "documentation": {**documentation, "metric": wanted}}
    try:
        return changed if project.parse_yaml(CONVENTIONS, changed) == expected else text
    except (project.ProjectError, yaml.YAMLError):
        return text


def _metric_template(metric: Mapping[str, object]) -> dict[str, object]:
    wanted = dict(metric)
    entries = metric.get("sections")
    sections: list[object] = []
    if isinstance(entries, list):
        by_name: dict[str, dict[str, object]] = {}
        for entry in entries:
            name = entry.get("name") if isinstance(entry, dict) else None
            if not isinstance(name, str):
                sections.append(entry)
                continue
            core = KNOWN.get(name.casefold())
            new = MOVED.get(core, core) if core else name
            if new in METRIC_LINES:
                continue
            item = {**entry, "name": new}
            if (first := by_name.get(new)) is None:
                by_name[new] = item
                sections.append(item)
                continue
            # Where only one of the two is required, it is for that one's metrics.
            asking = [each for each in (first, item) if each.get("required") is True]
            groups = [_tags(each) for each in asking or (first, item)]
            if asking:
                first["required"] = True
            if all(groups):
                first["applies_to"] = list(dict.fromkeys(chain(*groups)))
            else:
                first.pop("applies_to", None)
        wanted["sections"] = sections
    off = metric.get("off")
    if isinstance(off, list):
        listed = {
            KNOWN.get(name.casefold(), name) if isinstance(name, str) else name
            for name in off
        }
        asked = {entry.get("name") for entry in sections if isinstance(entry, dict)}
        kept: list[object] = []
        for name in off:
            core = KNOWN.get(name.casefold()) if isinstance(name, str) else None
            new = MOVED.get(core, core) if core else name
            sources = {old for old, target in MOVED.items() if target == new}
            if new == "When it moves":
                sources.add("When it moves")
            # A new name, or a project's own, stays as written.
            stays = core not in MOVED and new != "When it moves"
            moved = stays or sources <= listed
            if moved and new not in [*kept, *asked]:
                kept.append(new)
        wanted["off"] = kept
    return wanted


def _tags(entry: Mapping[str, object]) -> list[object]:
    value = entry.get("applies_to")
    return value if isinstance(value, list) else [value] if value is not None else []


def _value(node: yaml.Node | None, key: str) -> yaml.Node:
    assert isinstance(node, yaml.MappingNode)  # The parsed document holds the key.
    found: yaml.Node = next(value for name, value in node.value if name.value == key)
    return found


def _end(node: yaml.Node) -> int:
    """Where a node's own text ends: a block's end mark is past the comments that
    follow it."""
    if not isinstance(node, yaml.CollectionNode) or node.flow_style or not node.value:
        return int(node.end_mark.index)
    last = node.value[-1]
    return _end(last[1] if isinstance(last, tuple) else last)
