"""The rules on the names, descriptions and tags of a semantic root's AML
(docs/standards/naming.md, docs/decisions/semantic.md), which anfra does not check.
"""

import re
import unicodedata
from collections.abc import Callable, Collection, Iterable, Iterator, Sequence
from dataclasses import dataclass
from difflib import get_close_matches
from pathlib import Path
from typing import override
from urllib.parse import unquote, urlsplit

from markdown_it import MarkdownIt
from markdown_it.token import Token

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_roots import terms_folder_of
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, metric_references
from metrics_book.semantic_rules.links import (
    BRACKET_LINK,
    METRIC_LINK,
    METRIC_PREFIX,
    addressed_metrics,
    holds_metric_address,
    metric_link,
    open_bracket,
)
from metrics_book.semantic_rules.number_format import FormatProblem, parse_format
from metrics_book.templates.library import MANIFEST, load_template
from metrics_book.templates.lock import read_lock

UNITS = ("money", "count", "quantity", "rate", "ratio", "duration")
TIERS = ("north_star", "driver", "guardrail", "diagnostic")
DIRECTIONS = ("higher_is_better", "lower_is_better", "in_band", "neutral")
ROLLUPS = ("sum", "last", "first", "average", "median", "ratio", "distinct")
# Each tag a metric carries exactly once, with the values it may take.
ONE_OF_TAGS = (
    ("unit", UNITS),
    ("tier", TIERS),
    ("direction", DIRECTIONS),
    ("rollup", ROLLUPS),
)
METRIC_LINES = ("Definition", "Question", "Formula")
OPTIONAL_LINES = (
    "Decision",
    "Left out",
    "Watch out",
    "Use instead",
    "When it moves",
    "Short name",
    "Also called",
    "Read it by",
)
# Counted in characters: a tile's label and a table's heading hold it on a phone.
SHORT_NAME_MAX = 30
READING_SECTIONS = ("Decision", "Watch out", "When it moves")
# One line of Use instead: another metric and when to read that one.
INSTEAD_LINE = re.compile(rf"(?:- )?{METRIC_LINK.pattern}: (?P<reason>\S.*)")
# One line of When it moves that names a metric. Any other line is prose.
MOVES_LINE = re.compile(
    rf"(?:- )?{METRIC_LINK.pattern}: "
    r"(?P<way>same way|opposite way|either way), (?P<reason>\S.*)"
)
MOVES_MEANT = re.compile(
    rf"\s*(?:[-*+] )?{METRIC_LINK.pattern}"
    r"(?::|.*\b(?:same|opposite|either) way\b)"
)
# A link to a metric as a suggestion writes it when no one metric is meant.
LINK_FORM = f"[words]({METRIC_PREFIX}<dataset>/<metric>)"
IMPORTANCE = ("critical", "high", "medium", "low")
ENCODED_BRACKET = re.compile(
    r"\\[\[\]]|%5[bd]|&(#0*9[13]|#x0*5[bd]|lbrack|rbrack|lsqb|rsqb);", re.I
)
LINE_LABEL = re.compile(r"^\*\*([^*\n]+):\*\*", re.MULTILINE)
# A dimension's other names: the label's own line, whatever stands below it.
ALIASES_LINE = re.compile(r"^\*\*Aliases:\*\*[ \t]*(.*)$", re.MULTILINE)
OLD_LINES = {
    "Aliases": "move the content into **Also called:**",
    "Grain and filters": "move the content into Formula",
    "Sample questions": "remove the line",
    # Project format 5; mb upgrade moves the text (upgrade/format_6.py).
    "When to use": "move the question into **Question:** and each other metric "
    "into **Use instead:**",
    "Why it matters": "move the content into **Decision:**",
    "Not for": "move the content into **Watch out:**",
    "Not the same as": "move each metric into **Use instead:**",
    "Caveats": "move the content into **Watch out:**",
    "Decisions": "move the content into **Decision:**",
    "Moves with": "move each line into **When it moves:**",
}
SNAKE_CASE = re.compile(r"[a-z][a-z0-9]*(_[a-z0-9]+)*")
# A tag is a key, a colon and a value, in ASCII; `term` is the one tag without a value.
TAG_SPELLING = re.compile(r"[a-z0-9_]+:[a-z0-9_.@:]+|term")
# The key of the retired sensitivity tag, which mb check refuses
# (access.sensitivity_tag_retired): a restricted domain closes a dataset now.
SENSITIVITY_KEY = "sensitivity"


@dataclass(frozen=True)
class Problem:
    path: Path
    line: int
    what: str
    code: str
    field: str
    value: object
    rule: str
    suggestion: str
    rule_id: str | None = None
    name: str | None = None
    severity: str = "error"
    # The project path an exception names, for a rule whose target is a file.
    exception_path: str | None = None

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: {self.what}"


def check_aml(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """Every problem in the blocks read from the AML under root, in file and line
    order."""
    fields = [field for block in blocks for field in block.fields]
    metrics = [field for field in fields if field.kind == "metric"]
    terms = [field for field in fields if is_term(field)]
    template_tag = template_tag_of(root)
    exceptions = exceptions or Exceptions()
    default_paths = {(root.parent / path).absolute() for path in default_style}
    items: list[AmlBlock | AmlField] = [*blocks, *fields]
    found = [
        Problem(
            item.path,
            item.start_line,
            f"{item.kind} {item.name}: {sentence}",
            "semantic_rule",
            field,
            getattr(item, field),
            f"{item.kind} must follow the semantic naming standard",
            sentence,
            rule_id,
            f"{item.owner}.{item.name}" if isinstance(item, AmlField) else None,
        )
        for item in items
        for field, sentence, rule_id in item_sentences(
            item,
            metrics,
            terms,
            template_tag,
            conventions=DEFAULTS
            if item.path.absolute() in default_paths
            else conventions,
            look_alikes=[
                metric
                for metric in metrics
                if not house_style
                or (metric.path.absolute() in default_paths)
                == (item.path.absolute() in default_paths)
            ],
        )
        if not (
            isinstance(item, AmlField)
            and item.path.absolute() not in default_paths
            and exceptions.waives(rule_id, f"{item.owner}.{item.name}")
        )
    ]
    addresses = metric_addresses(root, blocks, conventions)
    for item in items:
        text = item.description or ""
        # An encoded [[key]] of a metric is refused below, by a code of its own.
        encoded = item.kind == "metric" and bracket_link_spelling(text) is not None
        for fault in addresses.problems(text, brackets=not encoded):
            found.append(
                Problem(
                    item.path,
                    item.start_line,
                    f"{item.kind} {item.name}: {fault.rule}; use {fault.suggestion}",
                    codes.SEMANTIC_METRIC_LINK_SPELLING
                    if fault.spelling
                    else "unknown_metric_link",
                    "description",
                    fault.value,
                    fault.rule,
                    fault.suggestion,
                )
            )
        if words := open_bracket(text):
            rule = (
                "A bracket closes, or opens a range such as [start, end): the catalog "
                "leaves out what follows an open one, and a metric's Formula with it"
            )
            found.append(
                Problem(
                    item.path,
                    item.start_line,
                    f"{item.kind} {item.name}: no bracket closes {words!r}",
                    codes.SEMANTIC_BRACKET_OPEN,
                    "description",
                    words,
                    rule,
                    "Close the bracket or leave it out",
                    severity="warning",
                )
            )
    for block in blocks:
        for tag in block.tags:
            if block.kind == "dataset" and tag.startswith("domain:") and "." in tag:
                rule = (
                    "a dataset's domain: tag is one word, because the "
                    "<domain>_viewer role reads it exactly"
                )
                word = tag.split(".")[0]
                found.append(
                    Problem(
                        block.path,
                        block.start_line,
                        f"{block.kind} {block.name}: the tag {tag!r} has a dot; {rule}",
                        "dataset_domain_nested",
                        "tags",
                        tag,
                        rule,
                        f"Tag the dataset {word} and nest on its metrics, as {tag}",
                    )
                )
    for metric in metrics:
        text = metric.description or ""
        if spelling := bracket_link_spelling(text):
            value = next(
                (
                    m[0]
                    for m in re.finditer(BRACKET_LINK.pattern + r"|<[^>\n]+>|\S+", text)
                    if bracket_link_spelling(m[0])
                ),
                text,
            )
            decoded = sorted(bracket_links(value) or set(BRACKET_LINK.findall(value)))
            found.append(
                Problem(
                    metric.path,
                    metric.start_line,
                    f"metric {metric.name}: {spelling}",
                    "encoded_metric_link",
                    "description",
                    value,
                    LINK_RULE,
                    (addresses.link(decoded[0]) if decoded else LINK_FORM)
                    + " or drop the encoded bracket from the URL",
                )
            )
        for sentence in re.findall(r"Also called ([^.]+)\.", text):
            named = [
                (link[0], link["words"]) for link in METRIC_LINK.finditer(sentence)
            ]
            named += [
                (link[0], link[1].replace("_", " "))
                for link in BRACKET_LINK.finditer(sentence)
            ]
            for value, words in named:
                plain = 'Use plain names without links in "Also called ..."'
                found.append(
                    Problem(
                        metric.path,
                        metric.start_line,
                        f"metric {metric.name}: {plain}",
                        "metric_link_in_alias",
                        "description",
                        value,
                        "Another name of a metric is plain text",
                        words,
                    )
                )
        if metric.format is not None and isinstance(
            read := parse_format(metric.format), FormatProblem
        ):
            found.append(
                Problem(
                    metric.path,
                    metric.start_line,
                    f"metric {metric.name}: format {metric.format!r}, section "
                    f"{read.section}: {read.rule}; {read.suggestion}",
                    codes.SEMANTIC_FORMAT_INVALID,
                    "format",
                    metric.format,
                    read.rule,
                    read.suggestion,
                )
            )
        if any(
            other.name == metric.name and other.owner != metric.owner
            for other in metrics
        ):
            rule = "Metric keys must be unique across the project"
            suggestion = "Rename one metric and update its references"
            found.append(
                Problem(
                    metric.path,
                    metric.start_line,
                    f"metric {metric.name}: {rule}; {suggestion}",
                    "duplicate_metric_key",
                    "name",
                    metric.name,
                    rule,
                    suggestion,
                )
            )
    found.extend(reading_problems(root, blocks, conventions, default_paths, exceptions))
    found.extend(
        shared_name_problems(
            root, metrics, line="Also called", custom_labels=conventions.metric_labels
        )
    )
    dimensions = [field for field in fields if field.kind == "dimension"]
    found.extend(shared_name_problems(root, dimensions, line="Aliases"))
    return sorted(found, key=lambda problem: (problem.path, problem.line))


def item_sentences(
    item: AmlBlock | AmlField,
    metrics: Sequence[AmlField],
    terms: Sequence[AmlField],
    template_tag: Callable[[Path], str | None],
    *,
    conventions: Conventions = DEFAULTS,
    look_alikes: Sequence[AmlField] | None = None,
) -> Iterator[tuple[str, str, str | None]]:
    # A template tags every block, metric and term, since `mb templates copy` can
    # copy a metric or a term on its own.
    tag = template_tag(item.path)
    tagged = isinstance(item, AmlBlock) or item.kind == "metric" or is_term(item)
    if tag and tagged and tag not in item.tags:
        yield "tags", f"needs @tag('{tag}')", None
    for tag_text in item.tags:
        for sentence in tag_sentences(tag_text):
            yield "tags", sentence, None
    if isinstance(item, AmlBlock):
        return
    if item.kind == "metric":
        yield from metric_sentences(
            item, metrics, conventions=conventions, look_alikes=look_alikes
        )
    elif item.kind == "measure" and not item.hidden:
        yield "hidden", "must be hidden: true; people query metrics, not measures", None
    elif item.kind == "dimension":
        yield from dimension_sentences(item, terms, conventions=conventions)


def tag_sentences(tag: str) -> Iterator[str]:
    """The sentences for a tag that is misspelt. A sensitivity tag is refused by
    the domains check (access.sensitivity_tag_retired), wherever it sits."""
    if not TAG_SPELLING.fullmatch(tag):
        yield (
            f"the tag {tag!r} is not spelt in one way; it may hold only lowercase a to "
            "z, digits, _ . @ and :, as key:value"
        )


def is_sensitivity_tag(tag: str) -> bool:
    """Whether the tag is the retired sensitivity tag, `sensitivity:<anything>`,
    in any case."""
    key, colon, _ = tag.partition(":")
    return bool(colon) and key.strip().lower() == SENSITIVITY_KEY


def is_term(field: AmlField) -> bool:
    return field.kind == "dimension" and "term" in field.tags


def template_tag_of(
    root: Path, folder: Path | None = None
) -> Callable[[Path], str | None]:
    """The tag a path's blocks, metrics, terms and apps carry, or None: the
    template's id and version in the core's `templates/<id>/semantic/`, the id and
    the version in templates.lock.yml in a project's `templates/<id>/` folder of
    `folder`, which is the folder of root that holds the path when None."""
    if (root.parent / MANIFEST).is_file():
        template = load_template(root.parent)
        return lambda path: f"template:{template.id}@{template.version}"
    installed = read_lock(root.parent)

    def project_tag(path: Path) -> str | None:
        base = folder or root / path.relative_to(root).parts[0]
        parts = path.relative_to(base).parts
        if len(parts) > 2 and parts[0] == "templates" and parts[1] in installed:
            return f"template:{parts[1]}@{installed[parts[1]].version}"
        return None

    return project_tag


def template_key_problem(tag: str | None, declared: object) -> str | None:
    """The sentence for a term or app whose `template:` key is not the id and
    version of the tag it is under, if it is not."""
    wanted = tag.removeprefix("template:") if tag else None
    return f"needs template: {wanted}" if wanted and declared != wanted else None


def metric_sentences(
    metric: AmlField,
    metrics: Sequence[AmlField],
    *,
    conventions: Conventions = DEFAULTS,
    look_alikes: Sequence[AmlField] | None = None,
) -> Iterator[tuple[str, str, str | None]]:
    yield from name_sentences(metric, conventions=conventions)
    mine = label_words(metric.label, conventions=conventions)
    sharing = [
        m
        for m in (metrics if look_alikes is None else look_alikes)
        if m.name != metric.name
        and mine & label_words(m.label, conventions=conventions)
    ]
    sections = metric_sections(metric.description or "")
    use = metric_links(sections.get("Use instead", ""))
    if (
        "semantic.look_alike_links" not in conventions.off
        and sharing
        and use.isdisjoint(other.name for other in sharing)
    ):
        nearest = min(
            sharing, key=lambda other: (other.owner != metric.owner, other.name)
        )
        yield (
            "description",
            "the line **Use instead:** must name at least one look-alike "
            "with a link; "
            f"use - {link_to(nearest, conventions.metric_labels)}: "
            "say when to read that one",
            "semantic.look_alike_links",
        )
    keys = {other.name: other for other in metrics}
    missing = metric_references(metric.definition or "", set(keys)) - metric_links(
        sections.get("Formula", "")
    )
    if missing:
        links = " ".join(
            link_to(keys[key], conventions.metric_labels) for key in sorted(missing)
        )
        formula = sections.get("Formula", "").replace("\n", " ")
        yield (
            "description",
            f"Formula must link AQL metrics {', '.join(sorted(missing))}; "
            f"use **Formula:** {formula} {links}",
            None,
        )
    if metric.name in metric_links(metric.description or ""):
        yield "description", "a metric cannot link itself; remove the self link", None
    for key, values in ONE_OF_TAGS:
        yield from (
            ("tags", sentence, None)
            for sentence in one_of_sentences(metric, key, values)
        )
    if len(domains := tags_of(metric, "domain:")) != 1:
        yield "tags", f"needs exactly one domain: tag; it has {len(domains)}", None
    for key in conventions.required_tags:
        count = len(tags_of(metric, f"{key}:"))
        if count != 1:
            yield (
                "tags",
                f"needs exactly one {key}: tag; it has {count}",
                "metrics.required_tags",
            )

    units = tags_of(metric, "unit:")
    ends_in_vat = conventions.money_ending.search(metric.name)
    if (
        "metrics.money_endings" not in conventions.off
        and "money" in units
        and not ends_in_vat
    ):
        yield (
            "name",
            "a money metric's name must end in "
            f"{' or '.join(conventions.money_endings)}, then an "
            "optional currency code like _eur, or _local beside a "
            "currency_code column",
            "metrics.money_endings",
        )
    elif "metrics.money_endings" not in conventions.off and len(
        conventions.money_word.findall(metric.name)
    ) > (1 if ends_in_vat else 0):
        yield (
            "name",
            f"{' or '.join(conventions.money_endings)} may only end the name, "
            "before an optional currency code like _eur or _local",
            "metrics.money_endings",
        )
    for pattern, condition, tag, rule_id in conventions.tag_of_name:
        if (
            rule_id not in conventions.off
            and pattern.search(metric.name)
            and tag not in metric.tags
        ):
            yield "tags", f"a name {condition} needs {tag}", rule_id
    if "metrics.period_words" not in conventions.off and (
        period := conventions.period_word.search(metric.name)
    ):
        yield (
            "name",
            f"the name holds '{period[1]}', but a period comparison is not "
            "a metric; "
            "compare periods in the query",
            "metrics.period_words",
        )


def one_of_sentences(
    metric: AmlField, key: str, values: Sequence[str]
) -> Iterator[str]:
    """The sentence for a metric that does not carry exactly one `key:` tag, or whose
    tag is not one of values."""
    options = f"{', '.join(values[:-1])} or {values[-1]}"
    found = tags_of(metric, f"{key}:")
    if len(found) != 1:
        yield f"needs exactly one {key}: tag ({options}); it has {len(found)}"
    elif found[0] not in values:
        yield f"has {key}:{found[0]}, which is none of {options}"


def metric_description_sentences(
    metric: AmlField, *, conventions: Conventions = DEFAULTS
) -> Iterator[tuple[str, str, str]]:
    """The section a description fault is in ("" for the whole text), the fault
    and the change that fixes it."""
    text = metric.description or ""
    # A project adds sections through documentation: in conventions.yml; they
    # follow the core optional ones, in the order the project lists them.
    # Existing project sections keep their order and content, even when a
    # later core release uses the same name for a display label.
    optional_lines = (
        *(label for label in OPTIONAL_LINES if label not in conventions.metric_labels),
        *conventions.metric_labels,
    )
    allowed = ", ".join(f"**{label}:**" for label in (*METRIC_LINES, *optional_lines))
    for label in LINE_LABEL.findall(text):
        if label not in (*METRIC_LINES, *optional_lines):
            suggestion = OLD_LINES.get(label, f"use only {allowed}")
            yield label, f"the line **{label}:** is not allowed", suggestion
            return
    labels = LINE_LABEL.findall(text)
    sections = metric_sections(text)
    for index, label in enumerate(METRIC_LINES):
        if (
            index >= len(labels)
            or labels[index] != label
            or not sections.get(label)
            or (index == 0 and text.split("**", 1)[0].strip())
        ):
            yield (
                label,
                needs(label),
                "start with Definition, Question, Formula in that order",
            )
            return
    optional = labels[len(METRIC_LINES) :]
    if outside := next((x for x in optional if x not in optional_lines), None):
        yield (
            outside,
            f"the line **{outside}:** is not an optional section",
            "start with Definition, Question, Formula in that order, then use "
            "only the optional sections "
            + ", ".join(f"**{label}:**" for label in optional_lines),
        )
        return
    if (
        len(set(optional)) != len(optional)
        or optional != sorted(optional, key=optional_lines.index)
        or any(not sections.get(label) for label in optional)
    ):
        yield (
            "",
            "the optional sections repeat, are out of order or are empty",
            "write each optional section once, in this order, with text: "
            + ", ".join(optional_lines),
        )
        return
    suggestions = {
        "heading_open": "Use a paragraph or - list instead of a heading",
        "image": "Describe the image in words",
    }
    for suggestion in dict.fromkeys(
        suggestions[token.type]
        for token in markdown_tokens(text)
        if token.type in suggestions
    ):
        yield "", suggestion, suggestion
    for sentence in markdown_safety_sentences(text, relative_prefixes=CATALOG_PREFIXES):
        yield "", sentence, sentence


def markdown_safety_sentences(
    text: str, *, relative_prefixes: tuple[str, ...] = ()
) -> Iterator[str]:
    if any(t.type in {"html_inline", "html_block"} for t in markdown_tokens(text)):
        yield "Use Markdown instead of raw HTML"
    for token in markdown_tokens(text):
        if token.type == "link_open":
            href = str(token.attrGet("href") or "")
            if not href.startswith(("#", *relative_prefixes)) and urlsplit(
                href
            ).scheme.lower() not in {
                "http",
                "https",
                "mailto",
            }:
                yield "Use an http, https or mailto link, or a relative # anchor"


class MetricMarkdown(MarkdownIt):
    # Expose unsafe destinations as tokens so the check refuses them, rather
    # than treating them as ordinary text as a safe renderer would.
    @override
    def validateLink(self, url: str) -> bool:
        return True


MARKDOWN = MetricMarkdown("commonmark")
# remark-gfm on the web accepts both ~text~ and ~~text~~.
SHORT_NAME_MARKDOWN = MetricMarkdown(
    "commonmark", {"strikethrough_single_tilde": True}
).enable("strikethrough")


def markdown_tokens(text: str, parser: MarkdownIt = MARKDOWN) -> Iterator[Token]:
    for token in parser.parse(text):
        yield token
        yield from token.children or ()


CATALOG_PREFIXES = ("/catalog/terms/", METRIC_PREFIX)
LINK_RULE = f"A text links a metric in one spelling, {LINK_FORM}"


def metric_link_targets(text: str) -> list[str]:
    """The `<dataset>/<metric>` of every link to a metric that Markdown reads."""
    return [
        href.removeprefix(METRIC_PREFIX)
        for token in markdown_tokens(text)
        if token.type == "link_open"
        and (href := str(token.attrGet("href") or "")).startswith(METRIC_PREFIX)
    ]


def metric_link_spelling(text: str) -> str | None:
    """The api and the runner take a link to a metric the reader may not see out of
    the text, words and address together, by this one spelling, so no other may
    pass, and no address of a metric may stand outside a link."""
    if not holds_metric_address(text):
        return None
    written = [f"{m['dataset']}/{m['metric']}" for m in METRIC_LINK.finditer(text)]
    if sorted(written) != sorted(metric_link_targets(text)) or holds_metric_address(
        METRIC_LINK.sub("\n", text)
    ):
        return (
            f"Write a link to a metric literally as {LINK_FORM}: some words without "
            "a bracket or a line break, no title, no reference, no escape or percent "
            "sign in the address, and not in code"
        )
    return None


def bracket_link_spelling(text: str) -> str | None:
    """Whether a text hides a `[[key]]`, the form before project format 7, from the
    readers that still take it out of a text by its literal brackets."""
    literal = set(BRACKET_LINK.findall(text))
    if (
        not bracket_links(text) <= literal
        or ENCODED_BRACKET.search(text)
        or any("\\" in key for key in literal)
    ):
        return (
            "Write metric links literally, without bracket escapes "
            "or character references"
        )
    return None


PAGE_PREFIX = "/pages/"
PAGE_LINK = re.compile(r"(?<!!)\[[^\[\]]*\]\(/pages/([^()\s]+)\)")


def page_links(text: str) -> list[str]:
    """The page path of every link to `/pages/<path>` that Markdown reads."""
    return [
        href.removeprefix(PAGE_PREFIX)
        for token in markdown_tokens(text)
        if token.type == "link_open"
        and (href := str(token.attrGet("href") or "")).startswith(PAGE_PREFIX)
    ]


def page_link_spelling(text: str) -> str | None:
    """The api takes a link to a page the reader may not open out of the text by
    this one spelling (page-figures.ts), so no other may pass."""
    if sorted(page_links(text)) != sorted(PAGE_LINK.findall(text)):
        return (
            "Write a link to a page literally as [words](/pages/<path>): no title, "
            "no reference, no bracket in the words, and not in code"
        )
    return None


def metric_links(text: str) -> set[str]:
    """The key of every metric a text links; none when one is spelled another way."""
    if metric_link_spelling(text):
        return set()
    return {m["metric"] for m in METRIC_LINK.finditer(text)}


def linked_metrics(text: str) -> set[str]:
    """Every metric a page's text links, as `<dataset>.<metric>` or as the key of a
    `[[key]]`, in any spelling. The api decides who may see the text by these, so none
    may be missed."""
    return addressed_metrics(text) | bracket_links(text)


def hint_metrics(text: str) -> set[str]:
    """What linked_metrics reads, and each `[[key]]` in code too."""
    return linked_metrics(text) | set(BRACKET_LINK.findall(text))


def bracket_links(text: str) -> set[str]:
    """The key of every `[[key]]` Markdown reads as text, so none in code."""
    return {
        key
        for token in markdown_tokens(text)
        if token.type == "text"
        for key in BRACKET_LINK.findall(token.content)
    }


def link_to(metric: AmlField, custom_labels: Sequence[str] = ()) -> str:
    """The link to a metric, in the name the metric goes by: its short name, else
    its label, else its key in words."""
    words = metric_short_name(metric.description or "", custom_labels) or metric.label
    return metric_link(words or "", metric.owner, metric.name)


@dataclass(frozen=True)
class LinkFault:
    """A link to a metric that mb check refuses, and the link to write instead."""

    value: str
    rule: str
    suggestion: str
    spelling: bool = True


class MetricAddresses:
    """Where each metric of a project is, for the links its texts hold."""

    def __init__(
        self,
        metrics: Iterable[AmlField],
        terms: Collection[str] = (),
        custom_labels: Sequence[str] = (),
    ) -> None:
        self.metrics = {f"{metric.owner}.{metric.name}": metric for metric in metrics}
        self.terms = terms
        self.custom_labels = custom_labels
        self.by_key = {metric.name: metric for metric in self.metrics.values()}

    def find(self, name: str) -> AmlField | None:
        """The metric of a key or a `<dataset>.<key>`."""
        return self.metrics.get(name) or self.by_key.get(name)

    def link(self, name: str) -> str:
        """The link to write for a name someone linked: the metric's, the term's, or
        that of the metric whose name is nearest. What is no name is a list."""
        if not re.fullmatch(r"[\w .:/@-]*[^\W\d][\w .:/@-]*", name):
            return f"`[[{name}]]` in code marks, or a link in the form {LINK_FORM}"
        key = "_".join(name.strip().lower().split())
        metric = self.find(name) or self.find(key)
        if metric is None and key in self.terms:
            return f"[{key.replace('_', ' ')}](/catalog/terms/term:{key})"
        metric = metric or self.by_key.get(key.rsplit(".", 1)[-1])
        if metric is None:
            names = sorted(self.metrics if "." in key else self.by_key)
            nearest = get_close_matches(key, names, n=1, cutoff=0)
            metric = self.find(nearest[0]) if nearest else None
        if metric is None:
            return "Declare a metric key"
        return link_to(metric, self.custom_labels)

    def problems(self, text: str, *, brackets: bool = True) -> Iterator[LinkFault]:
        """Every link to a metric that is not in the one spelling or names no metric
        at that address. A `[[key]]` in code is an example, and stays."""
        for key in sorted(bracket_links(text)) if brackets else ():
            yield LinkFault(f"[[{key}]]", LINK_RULE, self.link(key))
        if spelling := metric_link_spelling(text):
            value = next(
                (
                    m[0]
                    for m in re.finditer(r"!?\[[^\n]*?\]\([^)\n]*\)|\S+", text)
                    if metric_link_spelling(m[0])
                ),
                text,
            )
            meant = sorted(addressed_metrics(value))
            yield LinkFault(
                value, spelling, self.link(meant[0]) if meant else LINK_FORM
            )
            return
        for match in METRIC_LINK.finditer(text):
            name = f"{match['dataset']}.{match['metric']}"
            if name in self.metrics:
                continue
            known = self.by_key.get(match["metric"])
            yield LinkFault(
                match[0],
                "A link to a metric names a metric of the project and its own dataset",
                metric_link(match["words"], known.owner, known.name)
                if known
                else self.link(name),
                spelling=False,
            )


def metric_addresses(
    root: Path, blocks: Iterable[AmlBlock], conventions: Conventions = DEFAULTS
) -> MetricAddresses:
    return MetricAddresses(
        (f for block in blocks for f in block.fields if f.kind == "metric"),
        {path.stem for path in terms_folder_of(root).rglob("*.md")},
        conventions.metric_labels,
    )


def metric_sections(text: str) -> dict[str, str]:
    parts = LINE_LABEL.split(text)
    return {parts[i]: parts[i + 1].strip() for i in range(1, len(parts), 2)}


def metric_aliases(text: str) -> list[str]:
    """The other names a metric's description gives it, as search and the catalog
    read them: its **Also called:** section, else the sentence an older Definition
    holds. A metric link is no name."""
    # A link's words may hold a comma, so it goes before the names are split.
    sections = metric_sections(BRACKET_LINK.sub("[]", METRIC_LINK.sub("[]", text)))
    names = (
        sections["Also called"].split(",")
        if "Also called" in sections
        else [
            name
            for sentence in re.findall(
                r"Also called ([^.]+)\.", sections.get("Definition", "")
            )
            for name in re.split(r",\s*|\s+or\s+", sentence)
        ]
    )
    return [name.strip() for name in names if name.strip() and "[]" not in name]


def metric_short_name(text: str, custom_labels: Sequence[str] = ()) -> str | None:
    """The one name tiles, chart labels and table headings show for a metric: its
    **Short name:** section, or None, and then they show its full name. A text that
    is no plain name, such as one that links a metric, is none: the catalog reads
    descriptions nobody checked."""
    if "Short name" in custom_labels:
        return None
    name = metric_sections(text).get("Short name", "")
    return name if name and is_short_name(name) else None


def is_short_name(name: str) -> bool:
    """Short enough, and plain: no Markdown, no comma, and no control or invisible
    format character, which the api refuses in a page's label."""
    return (
        len(name) <= SHORT_NAME_MAX
        and not any(
            c in "[]<>*," or unicodedata.category(c) in ("Cc", "Cf") for c in name
        )
        and all(
            token.type in {"paragraph_open", "inline", "text", "paragraph_close"}
            for token in markdown_tokens(name, SHORT_NAME_MARKDOWN)
        )
    )


def same_name(name: str) -> str:
    """What two names share when people read them as one: case, the width of a
    character and the space around it do not tell them apart."""
    return unicodedata.normalize("NFKC", name).casefold().strip()


def same_short_name(name: str) -> str:
    """What a short name and another name share when people read them as one on a
    page: as same_name, and no space or last s tells them apart either."""
    key = "".join(same_name(name).split())
    return key.removesuffix("s") or key


def dimension_aliases(text: str) -> list[str]:
    """The other names a dimension's description gives it on its **Aliases:** line.
    What stands below the line is prose, and neither `None` nor a link to a metric
    is a name."""
    line = ALIASES_LINE.search(METRIC_LINK.sub("[]", text))
    return [
        name.strip()
        for name in (line[1] if line else "").split(",")
        if name.strip().lower() not in ("", "none") and "[]" not in name
    ]


def shared_name_problems(
    root: Path,
    fields: Sequence[AmlField],
    *,
    line: str,
    custom_labels: Sequence[str] = (),
) -> Iterator[Problem]:
    """Each name, from the description's **line:** or a metric's **Short name:**,
    that points at two of the metrics or two of the dimensions people can see: both
    write it, or it is the other's label or key. Two datasets that write one
    dimension of a model write the same field, as the catalog reads it. A hidden
    metric's short name counts too, since a page can show the metric.

    A short name is compared more loosely than the others. Duplicate metric keys
    are reported separately by the project-wide uniqueness check."""
    metrics = line == "Also called"
    # Who keeps a name several have: its label or key, then its short name.
    ranks = {"name": 0, "label": 0, "Short name": 1, line: 2}
    # Every field that has a name, as what, and how it writes the name.
    holders: dict[str, dict[str, tuple[AmlField, str, str]]] = {}
    loose: dict[str, dict[str, tuple[AmlField, str, str]]] = {}
    short_names: dict[str, dict[str, tuple[AmlField, str, str]]] = {}
    for field in fields:
        text = field.description or ""
        short = (
            [(metric_short_name(text, custom_labels) or "", "Short name")]
            if metrics
            else []
        )
        aliases = metric_aliases(text) if metrics else dimension_aliases(text)
        names = (
            short
            if field.hidden
            else [
                (field.name, "name"),
                (field.label or "", "label"),
                *short,
                *((alias, line) for alias in aliases),
            ]
        )
        for name, how in names:
            if key := same_name(name):
                entry = (field, how, name)
                qualified = _qualified(field)
                loose_key = same_short_name(name)
                holders.setdefault(key, {}).setdefault(qualified, entry)
                loose.setdefault(loose_key, {}).setdefault(qualified, entry)
                if how == "Short name":
                    short_names.setdefault(loose_key, {})[qualified] = entry
    groups = [
        (loose[key], shorts)
        for key, shorts in short_names.items()
        if len({field.name for field, _, _ in loose[key].values()}) > 1
    ] + [
        (held, {})
        for key, held in holders.items()
        if same_short_name(key) not in short_names
    ]
    kind = "metric" if metrics else "field"
    for held, shorts in groups:
        if len(held) < 2:
            continue
        name = next(iter(held.values()))[2]
        best = min(ranks[how] for _, how, _ in held.values())
        owners = {
            field.name if shorts else key
            for key, (field, how, _) in held.items()
            if ranks[how] == best
        }
        changes = {}
        for key, (field, how, _) in held.items():
            # A short name can repeat its own label or key. A different metric's
            # label or key still requires that short name to change.
            if key in shorts and best == 0 and owners - {field.name}:
                changes[key] = shorts[key]
            elif ranks[how] > best and not (shorts and field.name in owners):
                changes[key] = held[key]
        borrowed: dict[tuple[str, str], list[str]] = {}
        for key, (_, how, written) in changes.items():
            borrowed.setdefault((how, written), []).append(key)
        suggestions = [
            f"Remove {written!r} from **{how}:** of " + ", ".join(keys)
            for (how, written), keys in sorted(
                borrowed.items(), key=lambda each: ranks[each[0][0]]
            )
        ]
        if best and len(owners) > 1:
            shown = "Short name" if best == ranks["Short name"] else line
            usually = "" if metrics else ", usually the dimension table's,"
            suggestions.insert(
                0,
                f"Keep {name!r} under **{shown}:** of one {kind}{usually} and on the "
                f"others remove it or write a name that says which {kind} it is",
            )
        if not suggestions:
            continue
        suggestion = "; ".join(suggestions)
        listed = ", ".join(
            f"{key} ({field.path.relative_to(root.parent)}:{field.start_line}, {how}"
            + (")" if same_name(written) == same_name(name) else f" {written!r})")
            for key, (field, how, written) in (held | changes).items()
        )
        # The first that has to change: one that borrows it, else any that writes it.
        first, how, written = next(iter(changes.values()), next(iter(held.values())))
        yield Problem(
            first.path,
            first.start_line,
            f"{name!r} names {len(held)} {kind}s: {listed}; {suggestion}",
            codes.SEMANTIC_NAME_SHARED,
            f"description.{how}",
            written,
            f"A name people use for a {kind} points at one {kind}",
            suggestion,
            name=f"{first.owner}.{first.name}",
        )


def _qualified(field: AmlField) -> str:
    return f"{field.model or field.owner}.{field.name}"


def dimension_sentences(
    dimension: AmlField,
    terms: Sequence[AmlField],
    *,
    conventions: Conventions = DEFAULTS,
) -> Iterator[tuple[str, str, str | None]]:
    yield from name_sentences(dimension, conventions=conventions)
    if is_term(dimension) and len(folders := tags_of(dimension, "domain:")) > 1:
        yield (
            "tags",
            "a term sits in one catalog folder, so it has at most one domain: tag; "
            f"it has {len(folders)}",
            None,
        )
    name, boolean = (
        dimension.name,
        dimension.name.startswith(conventions.boolean_prefixes),
    )
    if (
        "columns.boolean_prefixes" not in conventions.off
        and dimension.type == "truefalse"
        and not boolean
    ):
        yield (
            "name",
            "a truefalse dimension's name must start with "
            f"{' or '.join(conventions.boolean_prefixes)}",
            "columns.boolean_prefixes",
        )
    elif (
        "columns.boolean_prefixes" not in conventions.off
        and dimension.type != "truefalse"
        and boolean
    ):
        yield (
            "type",
            "only a truefalse dimension's name starts with "
            f"{' or '.join(conventions.boolean_prefixes)}",
            "columns.boolean_prefixes",
        )
    if (
        "columns.date_suffix" not in conventions.off
        and dimension.type == "date"
        and not name.endswith(conventions.date_suffix)
    ):
        yield (
            "name",
            f"a date dimension's name must end in {conventions.date_suffix}",
            "columns.date_suffix",
        )
    if (
        "columns.timestamp_suffix" not in conventions.off
        and dimension.type == "datetime"
        and not name.endswith(conventions.timestamp_suffix)
    ):
        yield (
            "name",
            f"a datetime dimension's name must end in {conventions.timestamp_suffix}",
            "columns.timestamp_suffix",
        )
    if is_term(dimension):
        # An id is text but not categorical, so it lists no values.
        categorical = dimension.type == "text" and not dimension.primary_key
        values = ["Values"] if categorical else []
        for sentence in description_sentences(
            dimension, ["Aliases", "Not the same as", *values]
        ):
            yield "description", sentence, None
        for other in terms:
            if other.name == name and other != dimension:
                yield (
                    "tags",
                    f"is tagged term here and in {other.owner} ({other.path}:"
                    f"{other.start_line}); tag a term on one dimension only",
                    None,
                )


def name_sentences(
    field: AmlField, *, conventions: Conventions = DEFAULTS
) -> Iterator[tuple[str, str, str | None]]:
    if not SNAKE_CASE.fullmatch(field.name):
        yield "name", "the name must be snake_case (lowercase words joined by _)", None
        return
    in_words = field.name.replace("_", " ")
    if not field.label:
        yield "label", "has no label", None
    elif (
        "semantic.label_matches_name" not in conventions.off
        and " ".join(words_of(field.label, conventions=conventions)) != in_words
    ):
        yield (
            "label",
            f"the label '{field.label}' must say the name in words, '{in_words}', "
            "in sentence case with acronyms in upper case",
            "semantic.label_matches_name",
        )


def description_sentences(field: AmlField, lines: Sequence[str]) -> Iterator[str]:
    if field.description is None:
        yield "has no description"
        return
    if not starts_with_sentence(field.description):
        yield "the description must start with a sentence that ends in a full stop"
    for line in lines:
        if not has_line(field, line):
            yield needs(line)


def starts_with_sentence(text: str) -> bool:
    """Whether the first paragraph of text, up to its first **Line:**, ends in a
    full stop."""
    intro = re.split(r"^\*\*", text, maxsplit=1, flags=re.MULTILINE)[0]
    return re.split(r"\n\s*\n", intro.strip())[0].endswith(".")


def needs(line: str) -> str:
    return f"the description needs a line **{line}:** with text"


def find_line(field: AmlField, line: str) -> re.Match[str] | None:
    """The match of the line **line:** with text in the description, whose group
    `text` runs to the next line that starts with ** or the next blank line."""
    pattern = (
        rf"^\*\*{re.escape(line)}:\*\*[ \t]*(?P<text>\S.*?)(?=\n\*\*|\n[ \t]*\n|\Z)"
    )
    return re.search(pattern, field.description or "", re.MULTILINE | re.DOTALL)


def has_line(field: AmlField, line: str) -> bool:
    return find_line(field, line) is not None


def tags_of(field: AmlField, prefix: str) -> list[str]:
    return [tag.removeprefix(prefix) for tag in field.tags if tag.startswith(prefix)]


def words_of(label: str, *, conventions: Conventions = DEFAULTS) -> list[str]:
    return re.sub(r"[^a-z0-9]+", " ", conventions.fold(label.lower())).split()


def label_words(
    label: str | None, *, conventions: Conventions = DEFAULTS
) -> frozenset[str]:
    """A label's words in lowercase with a final s dropped, naming words left out."""
    return (
        frozenset(
            w.removesuffix("s") for w in words_of(label or "", conventions=conventions)
        )
        - conventions.singular_naming_words
    )


def owner_team(value: str) -> str:
    team = re.sub(r"[^a-z0-9_]", "_", value.lower()).strip("_")
    return team if re.match(r"[a-z]", team) else "team_" + team


def section_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """A critical or high importance metric that leaves a reading section unwritten.
    A warning: `mb check` shows it and still passes."""
    for block in blocks:
        for metric in block.fields:
            sections = metric_sections(metric.description or "")
            unwritten = [label for label in READING_SECTIONS if not sections.get(label)]
            if (
                metric.kind == "metric"
                and {"importance:critical", "importance:high"} & set(metric.tags)
                and unwritten
            ):
                yield Problem(
                    metric.path,
                    metric.start_line,
                    f"metric {metric.name}: {', '.join(unwritten)} not written",
                    codes.SEMANTIC_SECTION_MISSING,
                    "description",
                    unwritten,
                    "A critical or high importance metric writes "
                    + ", ".join(READING_SECTIONS),
                    f"Write **{unwritten[0]}:** in the description",
                    name=f"{metric.owner}.{metric.name}",
                    severity="warning",
                )


def reading_problems(
    root: Path,
    blocks: Sequence[AmlBlock],
    conventions: Conventions,
    default_paths: set[Path],
    exceptions: Exceptions,
) -> Iterator[Problem]:
    metrics = [f for b in blocks for f in b.fields if f.kind == "metric"]
    models = {b.name: b for b in blocks if b.kind == "model"}
    datasets = {b.name: b for b in blocks if b.kind == "dataset"}
    dimensions = {
        f"{f.owner}.{f.name}" for b in blocks for f in b.fields if f.kind == "dimension"
    }
    term_names = {p.stem for p in terms_folder_of(root).rglob("*.md")}
    pairs: set[frozenset[str]] = set()
    for metric in metrics:

        def problem(
            code: str,
            field: str,
            value: object,
            rule: str,
            suggestion: str,
            rule_id: str | None = None,
            *,
            metric: AmlField = metric,
            message: str | None = None,
        ) -> Problem:
            return Problem(
                metric.path,
                metric.start_line,
                f"metric {metric.name}: {message or rule}",
                code,
                field,
                value,
                rule,
                suggestion,
                rule_id,
                f"{metric.owner}.{metric.name}",
            )

        style = DEFAULTS if metric.path.absolute() in default_paths else conventions
        for key, allowed in (
            ("importance", IMPORTANCE),
            ("owner", ()),
            ("role", ("building_block",)),
        ):
            values = tags_of(metric, key + ":")
            if len(values) > 1:
                yield problem(
                    codes.SEMANTIC_TAG_COUNT,
                    "tags",
                    len(values),
                    f"At most one {key}: tag is allowed",
                    f"Keep one {key}: tag",
                )
            for value in values:
                if (allowed and value not in allowed) or (
                    key == "owner" and not re.fullmatch(r"[a-z][a-z0-9_]*", value)
                ):
                    yield problem(
                        codes.SEMANTIC_TAG_VALUE,
                        "tags",
                        f"{key}:{value}",
                        f"The {key}: tag must use an allowed value",
                        ", ".join(allowed) if allowed else "owner:" + owner_team(value),
                    )
        if (
            not tags_of(metric, "importance:")
            and "role:building_block" not in metric.tags
            and "metrics.importance" not in style.off
            and not (
                metric.path.absolute() not in default_paths
                and exceptions.waives(
                    "metrics.importance", f"{metric.owner}.{metric.name}"
                )
            )
        ):
            yield problem(
                codes.SEMANTIC_IMPORTANCE_REQUIRED,
                "tags",
                0,
                "A metric needs an importance: tag unless it is role:building_block",
                ", ".join("importance:" + v for v in IMPORTANCE),
                "metrics.importance",
            )
        text = metric.description or ""
        generated = set(LINE_LABEL.findall(text)) & {"Who may see it", "Where it sits"}
        if generated:
            for label in sorted(generated):
                yield problem(
                    codes.SEMANTIC_SECTION_GENERATED,
                    "description",
                    label,
                    f"**{label}:** is generated",
                    "Remove it, it is generated",
                )
        else:
            for label, fault, suggestion in metric_description_sentences(
                metric, conventions=conventions
            ):
                yield problem(
                    codes.SEMANTIC_SECTION_FORM,
                    "description",
                    (metric_sections(text).get(label) if label else text) or None,
                    "A description holds the three required sections, then "
                    "the optional ones once each, in order, with text",
                    suggestion,
                    message=fault if fault == suggestion else f"{fault}; {suggestion}",
                )
        sections = metric_sections(text)
        if "Also called" in sections:
            aliases = sections["Also called"]
            if (
                not all(name.strip() for name in aliases.split(","))
                or any(c in aliases for c in "\n[]<>*")
                or re.search(r"\s+or\s+", aliases)
            ):
                yield problem(
                    codes.SEMANTIC_SECTION_ALIASES,
                    "description.Also called",
                    aliases,
                    "**Also called:** is a comma-separated list of plain names",
                    "Orders, Purchases",
                )
        short = sections.get("Short name", "")
        if "Short name" not in conventions.metric_labels and not is_short_name(short):
            yield problem(
                codes.SEMANTIC_SECTION_SHORT_NAME,
                "description.Short name",
                short,
                "**Short name:** is one plain name of at most "
                f"{SHORT_NAME_MAX} characters, without a comma",
                "Orders",
            )
        left_out = sections.get("Left out", "")
        if "\n" in left_out or METRIC_LINK.search(left_out):
            yield problem(
                codes.SEMANTIC_LEFT_OUT_FORM,
                "description.Left out",
                left_out,
                "**Left out:** is one comma-separated line in plain words, "
                "without metric links",
                "shipping, VAT, cancelled orders",
            )
        instead: set[str] = set()
        for line in sections.get("Use instead", "").splitlines():
            if not line.strip():
                continue
            match = INSTEAD_LINE.fullmatch(line.strip())
            if not match or match["metric"] in instead:
                yield problem(
                    codes.SEMANTIC_SECTION_COMPARISON,
                    "description.Use instead",
                    line,
                    "Each Use instead line names one other metric, once, and says "
                    "when to read that one",
                    f"Keep one line for {match['metric']}"
                    if match
                    else f"- {LINK_FORM}: say in a few words what it shows",
                )
                continue
            instead.add(match["metric"])
        linked: set[str] = set()
        after_metric = right_after = False
        for line in sections.get("When it moves", "").splitlines():
            match = MOVES_LINE.fullmatch(line.strip())
            if not line.strip():
                right_after = False
                continue
            carries_on = after_metric and (
                line[0].isspace()
                or (right_after and not re.match(r"(?:[-*+]|\d+[.)]) ", line))
            )
            if not match:
                if MOVES_MEANT.match(line):
                    after_metric = right_after = True
                    yield problem(
                        codes.SEMANTIC_MOVES_WITH_FORM,
                        "description.When it moves",
                        line,
                        "A When it moves line that starts with a metric needs a "
                        "direction and a reason",
                        f"- {LINK_FORM}: same way, explain why",
                    )
                elif carries_on:
                    yield problem(
                        codes.SEMANTIC_MOVES_WITH_FORM,
                        "description.When it moves",
                        line,
                        "All that a When it moves line says of a metric stands on "
                        "that one line",
                        "Join this line to the one above it, or put what to check "
                        "first above the list",
                    )
                else:
                    after_metric = False
                continue
            after_metric = right_after = True
            key = match["metric"]
            pair = frozenset((metric.name, key))
            if key in linked:
                yield problem(
                    codes.SEMANTIC_MOVES_WITH_REPEATED,
                    "description.When it moves",
                    key,
                    "A When it moves section names each metric once",
                    f"Keep one line for {key}",
                )
                continue
            linked.add(key)
            if pair in pairs:
                yield problem(
                    codes.SEMANTIC_MOVES_WITH_TWICE,
                    "description.When it moves",
                    sorted(pair),
                    "A When it moves link counts both ways",
                    "Keep it on one of the two metrics",
                )
            pairs.add(pair)
        dataset = datasets.get(metric.owner)
        if dataset is None:
            continue
        available = {
            f.name
            for name in dataset.models
            if name in models
            for f in models[name].fields
            if f.kind == "dimension"
        } | {f.name for f in dataset.fields if f.kind == "dimension"}
        qualified = {
            f"{name}.{f.name}"
            for name in dataset.models
            if name in models
            for f in models[name].fields
            if f.kind == "dimension"
        } | {
            f"{f.model or f.owner}.{f.name}"
            for f in dataset.fields
            if f.kind == "dimension"
        }
        for raw_name in sections.get("Read it by", "").split(","):
            name = raw_name.strip().strip("`")
            if name and name not in available | qualified:
                nearest = get_close_matches(
                    name, sorted(available | qualified), n=1, cutoff=0
                )
                yield problem(
                    codes.SEMANTIC_READ_IT_BY_UNKNOWN,
                    "description.Read it by",
                    name,
                    "Read it by dimensions must exist in the metric's dataset",
                    nearest[0] if nearest else "Declare a dimension in this dataset",
                )
        for token in markdown_tokens(text):
            if token.type != "link_open":
                continue
            href = unquote(str(token.attrGet("href") or ""))
            if not href.startswith("/catalog/terms/"):
                continue
            target = href.removeprefix("/catalog/terms/")
            choices = dimensions if target.startswith("dimension:") else term_names
            key = target.removeprefix("dimension:").removeprefix("term:")
            if key not in choices:
                nearest = get_close_matches(key, sorted(choices), n=1, cutoff=0)
                yield problem(
                    codes.SEMANTIC_SECTION_LINK_UNKNOWN,
                    "description",
                    key,
                    "Dimension and term links must exist in the project",
                    nearest[0] if nearest else "Declare the linked term or dimension",
                )
