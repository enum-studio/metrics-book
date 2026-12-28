"""The link to a metric in a Markdown text,
`[words](/catalog/metrics/<dataset>/<metric>)`.

Its own module, so a remote read that rewrites links imports a regex and not
every rule of a semantic root. Every reader takes the form from here: the api
hides a link to a metric the reader may not see by this one spelling, words and
address together, so no second copy may read it another way.
"""

import html
import re
from urllib.parse import unquote

METRIC_PREFIX = "/catalog/metrics/"
# One spelling: some words without a bracket or a line break, then the address and
# nothing else. metric_link_spelling (rules.py) refuses every other one. The api's
# own reader (packages/charts/src/references.ts) takes all that this takes.
METRIC_LINK = re.compile(
    r"(?<![\\!])\[(?P<words>(?=[^\[\]\n]*[^\[\]\s])[^\[\]\n]*)(?<!\\)\]"
    r"\(/catalog/metrics/(?P<dataset>[A-Za-z0-9_]+)/(?P<metric>[A-Za-z0-9_]+)\)"
)
# The form of project format 6 and before. A catalog built then still holds it, so
# what reads a built catalog reads both; mb check refuses it.
BRACKET_LINK = re.compile(r"\[\[([^]\n]+)\]\]")

# The start of a metric's address. `//`, `/./` and `/x/../` lead there too. It is what
# the api takes out of a text for everyone (metric-links.ts), so mb check refuses it.
ADDRESS = re.compile(
    r"catalog[\\/](?:\S{0,200}?[\\/]|[^\r\n]{0,200}?\.\.[\\/])?metrics[\\/]", re.I
)
# The start of a half-open range, `[0, 30)` or `[start, end)`, as the api reads one
# (HALF_OPEN in packages/charts/src/references.ts).
_BOUND = r"[^\s,()\[\]]{1,40}(?:[ \t][^\s,()\[\]]{1,40}){0,2}"
HALF_OPEN = re.compile(
    rf"\[\s*(?:[-+\u2212]?[\d.\u221e]+\s*,[^()\[\]\r\n]{{0,40}}"
    rf"|{_BOUND}\s*,\s*{_BOUND}\s*)\)"
)
# Characters nobody sees, and the tab that a browser drops from an address.
UNSEEN = re.compile("[\t\u00ad\u200b-\u200f\u2060-\u2064\ufeff]")


def metric_link(words: str, dataset: str, metric: str) -> str:
    """The link to a metric. The words lose what Markdown, or a table cell, would
    read as markup; words of nothing else become the key in words."""
    plain = words.translate(str.maketrans("[]", "()"))
    plain = " ".join(re.sub(r"[\\`*_<>~|]", " ", plain).split())
    if html.unescape(plain) != plain:
        plain = " ".join(plain.replace("&", " and ").split())
    # Without its `<`, "Share <1%" would say something else.
    if not re.search(r"\w", plain) or re.search("[<>]", words):
        plain = metric.replace("_", " ").strip().capitalize() or metric
    return f"[{plain}]({METRIC_PREFIX}{dataset}/{metric})"


def holds_metric_address(text: str) -> bool:
    """Whether a text holds the start of a metric's address in any spelling: with
    escapes, character references or percent signs, in capitals, with a detour in
    the path, or on another host."""
    return ADDRESS.search(_decoded(text)) is not None


def open_bracket(text: str) -> str | None:
    """The words from a bracket that nothing closes, or None. The api cannot tell
    them from a link that lost its end, so it takes them out of the text for
    everyone, to the next blank line."""
    for block in re.split(r"\n[ \t]*\n", METRIC_LINK.sub("", text)):
        opened: list[int] = []
        for mark in re.finditer(r"(?<!\\)[\[\]]", block):
            if mark[0] == "]":
                del opened[-1:]
            elif not HALF_OPEN.match(block, mark.start()):
                opened.append(mark.start())
        for at in opened:
            if re.search(r"\w", words := block[at:].split("\n")[0]):
                return words[:60]
    return None


def addressed_metrics(text: str) -> set[str]:
    """The `<dataset>.<metric>` of every metric's address in a text, in any spelling
    holds_metric_address knows and in code too."""
    return {
        f"{found[1]}.{found[2]}"
        for found in re.finditer(
            rf"{ADDRESS.pattern}[\\/]*(\w+)[\\/]+(\w+)", _decoded(text), ADDRESS.flags
        )
    }


def _decoded(text: str) -> str:
    """A text with its escapes read, as Markdown and then a browser read an address.
    One escape can hide another: `&#37;2F` is `%2F`, which is a slash."""
    for _ in range(4):
        read = re.sub(r"\\([!-/:-@\[-`{-~])", r"\1", unquote(html.unescape(text)))
        read = UNSEEN.sub("", read)
        if read == text:
            break
        text = read
    return text
