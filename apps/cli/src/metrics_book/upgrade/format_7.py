"""Format 6 to 7: a link to a metric is a Markdown link, as every other link is
(docs/specs/2026-12-28-markdown-metric-links.md).

The migration rewrites each `[[key]]` and `[[dataset.key]]` of the texts under
`semantic/`, `terms/`, `pages/` and `blocks/` to
`[words](/catalog/metrics/<dataset>/<metric>)`: the descriptions of the AML files,
the text of the term files, and each `text` and `hint` of the YAML files. The words
are the metric's short name, else its label, else its key in words.

Nothing else in a file changes. A `[[key]]` in code is an example and stays. So does
one where no reader looks for a link: in a block's `settings`, which are its script's
own words, its `about`, a title or a comment. Each rewritten text is read again, and
one that does not read as meant stays as it was. What is left is reported with the
reason, and `mb check` refuses it with the link to write.

A copy of a template's file is rewritten too, and still counts as unedited when it
did before. A second run changes nothing.
"""

import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path

import yaml

from metrics_book.brand.assets import ensure_inside
from metrics_book.conventions.load import load_conventions
from metrics_book.semantic_rules.aml import (
    TOKEN,
    AmlField,
    AmlReadError,
    dedent,
    read_blocks,
    unescape,
)
from metrics_book.semantic_rules.links import BRACKET_LINK, METRIC_LINK, metric_link
from metrics_book.semantic_rules.rules import (
    MetricAddresses,
    link_to,
    markdown_tokens,
    metric_link_targets,
)
from metrics_book.templates.lock import file_digest, read_lock, write_lock
from metrics_book.upgrade.format_3 import YAML_SUFFIXES, _files
from metrics_book.upgrade.stack_file import write_core_format

FOLDERS = ("semantic", "terms", "pages", "blocks")
SUFFIXES = (".aml", ".md", *YAML_SUFFIXES)
# The Markdown of a page, and the keys under which these words mean something else.
TEXT_KEYS = frozenset({"hint", "text"})
OWN_WORDS = frozenset({"settings", "about"})
UNKNOWN = "no metric of the project has this key"
NOT_ALONE = "it stands inside another link, or right beside a mark that would change it"
NOT_READ = "the text would not read as meant"
UNREADABLE = "the file cannot be read"


@dataclass
class Rewriter:
    """The links of one file, as they are rewritten and as they are left."""

    addresses: MetricAddresses
    rewritten: int = 0
    left: list[dict[str, str]] = field(default_factory=list)

    def text(
        self,
        raw: str,
        read: Callable[[str], str | None],
        write: Callable[[str], str] = str,
    ) -> str:
        """The source of one text with its links moved. read gives what the source
        says, or None where it says nothing, and write puts words into it."""
        if not BRACKET_LINK.search(raw):
            return raw
        value = read(raw)
        keys = BRACKET_LINK.findall(raw)
        if value is None or BRACKET_LINK.findall(value) != keys:
            self.leave(keys, NOT_READ)
            return raw
        links: dict[int, AmlField] = {}
        places = _places(value)
        for index, match in enumerate(BRACKET_LINK.finditer(value)):
            place = places.get(index)
            metric = self.addresses.find(match[1])
            if place is None:
                continue
            if metric is None:
                self.leave([match[1]], UNKNOWN)
            elif (
                place == "link"
                or value[: match.start()].endswith(("!", "\\"))
                or value[match.end() :].startswith(("(", "["))
            ):
                self.leave([match[1]], NOT_ALONE)
            else:
                links[index] = metric
        if not links:
            return raw
        named = {
            index: link_to(metric, self.addresses.custom_labels)
            for index, metric in links.items()
        }
        # A name that the file's own syntax would read as more than words gives way
        # to the key in words, which holds nothing but letters and digits.
        plain = {
            index: metric_link("", metric.owner, metric.name)
            for index, metric in links.items()
        }
        for written in (named, plain):
            wanted = _replaced(value, written)
            source = _replaced(raw, {at: write(link) for at, link in written.items()})
            if (
                all(METRIC_LINK.fullmatch(link) for link in written.values())
                and len(metric_link_targets(wanted))
                == len(metric_link_targets(value)) + len(written)
                and read(source) == wanted
            ):
                self.rewritten += len(written)
                return source
        self.leave([BRACKET_LINK.findall(value)[at] for at in links], NOT_READ)
        return raw

    def leave(self, keys: Sequence[str], reason: str) -> None:
        self.left += [
            {
                "link": f"[[{key}]]",
                "reason": reason,
                "suggestion": self.addresses.link(key),
            }
            for key in keys
        ]


def migrate(root: Path) -> dict[str, object] | None:
    """Moves the project at root to format 7 and says what it did and left; None
    when no text had a link in brackets."""
    write_core_format(root)
    addresses, left = _addresses(root)
    lock = read_lock(root)
    locked = {
        path: template_id for template_id, entry in lock.items() for path in entry.files
    }
    rewritten: list[dict[str, object]] = []
    relocked: list[str] = []
    hashes: dict[str, dict[str, str]] = {}
    for name in FOLDERS:
        folder = root / name
        for path in _files(folder, SUFFIXES) if folder.is_dir() else ():
            ensure_inside(root, path)
            before = path.read_bytes()
            try:
                original = before.decode()
            except UnicodeError:
                continue
            file = path.relative_to(root).as_posix()
            links = Rewriter(addresses)
            text = _rewritten(name, path.suffix, original, links)
            left += [{"file": file, **each} for each in links.left]
            if text == original:
                continue
            after = text.encode()
            path.write_bytes(after)
            rewritten.append({"file": file, "links": links.rewritten})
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
    if not (rewritten or left):
        return None
    return {
        "links_rewritten": rewritten,
        "links_left": left,
        "templates_relocked": relocked,
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    lines = []
    rewritten = report.get("links_rewritten")
    for done in rewritten if isinstance(rewritten, list) else []:
        count = done["links"]
        lines.append(
            f"rewrote {done['file']}: {count} metric "
            f"{'link' if count == 1 else 'links'}"
        )
    left = report.get("links_left")
    for each in left if isinstance(left, list) else []:
        said = f"{each['link']}: {each['reason']}" if "link" in each else each["reason"]
        use = f"; use {each['suggestion']}" if "suggestion" in each else ""
        lines.append(f"left for you: {each['file']}: {said}{use}")
    return lines


def _addresses(root: Path) -> tuple[MetricAddresses, list[dict[str, str]]]:
    """Every metric of the project, and each AML file that cannot be read."""
    metrics: list[AmlField] = []
    left: list[dict[str, str]] = []
    semantic = root / "semantic"
    for path in _files(semantic, (".aml",)) if semantic.is_dir() else ():
        ensure_inside(root, path)
        try:
            blocks = read_blocks(path)
        except (AmlReadError, UnicodeError):
            left.append(
                {"file": path.relative_to(root).as_posix(), "reason": UNREADABLE}
            )
            continue
        metrics += [f for block in blocks for f in block.fields if f.kind == "metric"]
    loaded = load_conventions(root)
    terms = {path.stem for path in (root / "terms").rglob("*.md")}
    labels = loaded.conventions.metric_labels if loaded else ()
    return MetricAddresses(metrics, terms, labels), left


def _rewritten(folder: str, suffix: str, text: str, links: Rewriter) -> str:
    if not BRACKET_LINK.search(text):
        return text
    if suffix == ".aml":
        return _aml(text, links)
    if suffix in YAML_SUFFIXES:
        return _yaml(text, links)
    return _term(text, links) if folder == "terms" else text


def _aml(text: str, links: Rewriter) -> str:
    """An AML file with each description's links moved."""
    tokens = [m for m in TOKEN.finditer(text) if m.lastgroup != "skip"]
    edits = []
    for name, colon, value in zip(tokens, tokens[1:], tokens[2:], strict=False):
        if (name.lastgroup, name[0], colon[0]) != ("word", "description", ":"):
            continue
        if value.lastgroup == "heredoc" and value["language"] == "md":
            start, end = value.span("body")
            moved = links.text(value["body"], lambda raw: raw)
        elif value.lastgroup in ("string", "triple"):
            triple = value.lastgroup == "triple"
            width, quote = (3, "'''") if triple else (1, value[0][0])
            start, end = value.start() + width, value.end() - width

            def read(raw: str, *, triple: bool = triple) -> str | None:
                try:
                    return unescape(dedent(raw) if triple else raw, Path(), 0)
                except AmlReadError:
                    return None

            def write(link: str, *, quote: str = quote) -> str:
                escaped = quote.replace("'", r"\'").replace('"', r"\"")
                return link.replace("$", r"\$").replace(quote, escaped)

            moved = links.text(value[0][width:-width], read, write)
        else:
            continue
        edits.append((start, end, moved))
    for start, end, moved in reversed(edits):
        text = text[:start] + moved + text[end:]
    return text


def _term(text: str, links: Rewriter) -> str:
    """A term file with the links of its text moved; its frontmatter stays."""
    frontmatter = re.match(
        r"---[ \t]*\r?\n.*?^---[ \t]*(?:\r?\n|\Z)", text, re.M | re.S
    )
    start = frontmatter.end() if frontmatter else 0
    return text[:start] + links.text(text[start:], lambda raw: raw)


def _yaml(text: str, links: Rewriter) -> str:
    """A YAML file with the links of its text values moved. Each change is read back:
    that value says what it should, and no other value differs."""
    scalars = _scalars(text)
    if scalars is None:
        links.leave(BRACKET_LINK.findall(text), UNREADABLE)
        return text
    values = [node.value for node, _ in scalars]
    # From the end, so that the place of what is still to come stays.
    for index, (node, markdown) in reversed(list(enumerate(scalars))):
        if not markdown or not BRACKET_LINK.search(node.value):
            continue
        start, end = node.start_mark.index, node.end_mark.index
        head, tail = text[:start], text[end:]
        others = [*values[:index], *values[index + 1 :]]

        def read(
            raw: str,
            *,
            head: str = head,
            tail: str = tail,
            index: int = index,
            others: Sequence[str] = others,
        ) -> str | None:
            found = [each.value for each, _ in _scalars(head + raw + tail) or ()]
            if [*found[:index], *found[index + 1 :]] != others:
                return None
            return str(found[index])

        def write(link: str, *, style: str | None = node.style) -> str:
            if style == '"':
                return link.replace('"', r"\"")
            return link.replace("'", "''") if style == "'" else link

        text = head + links.text(text[start:end], read, write) + tail
        values[index] = read(text[start : len(text) - len(tail)]) or values[index]
    return text


def _scalars(text: str) -> list[tuple[yaml.ScalarNode, bool]] | None:
    """Every key and value of a YAML file, in order, each with whether it is a text
    in Markdown; None for a file that is no YAML."""
    try:
        tree = yaml.compose(text, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        return None
    seen: set[int] = set()

    def walk(
        node: yaml.Node | None, *, markdown: bool = False, own: bool = False
    ) -> Iterator[tuple[yaml.ScalarNode, bool]]:
        if node is None or id(node) in seen:
            return
        seen.add(id(node))
        if isinstance(node, yaml.ScalarNode):
            yield node, markdown and not own
        elif isinstance(node, yaml.SequenceNode):
            for item in node.value:
                yield from walk(item, own=own)
        elif isinstance(node, yaml.MappingNode):
            for key, value in node.value:
                yield from walk(key)
                name = key.value if isinstance(key, yaml.ScalarNode) else None
                yield from walk(
                    value, markdown=name in TEXT_KEYS, own=own or name in OWN_WORDS
                )

    return list(walk(tree))


def _places(text: str) -> dict[int, str]:
    """Where Markdown reads each `[[key]]` of a text, by its order: in the "text", or
    in another "link". One in code is in neither."""
    marked = iter(range(len(BRACKET_LINK.findall(text))))
    mark = "MBMETRIC"
    while mark in text:
        mark += "X"
    found: dict[int, str] = {}
    depth = 0
    for token in markdown_tokens(
        BRACKET_LINK.sub(lambda _: f"{mark}{next(marked)}Z", text)
    ):
        depth += token.nesting if token.type in ("link_open", "link_close") else 0
        if token.type == "text":
            for index in re.findall(rf"{mark}(\d+)Z", token.content):
                found[int(index)] = "link" if depth else "text"
    return found


def _replaced(text: str, written: Mapping[int, str]) -> str:
    """The text with the brackets at each place in written replaced."""
    places = iter(range(len(BRACKET_LINK.findall(text))))
    return BRACKET_LINK.sub(lambda match: written.get(next(places), match[0]), text)
