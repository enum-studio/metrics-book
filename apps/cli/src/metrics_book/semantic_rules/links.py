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
# Characters nobody sees, and the tab that a browser drops from an address.
UNSEEN = re.compile("[\t\u00ad\u200b-\u200f\u2060-\u2064\ufeff]")


def metric_link(words: str, dataset: str, metric: str) -> str:
    """The link to a metric. The words lose what Markdown, or a table cell, would
    read as markup; words of nothing else become the key in words."""
    plain = words.translate(str.maketrans("[]", "()"))
    plain = " ".join(re.sub(r"[\\`*_<>~|]", " ", plain).split())
    if html.unescape(plain) != plain:
        plain = " ".join(plain.replace("&", " and ").split())
    if not re.search(r"\w", plain):
        plain = metric.replace("_", " ").strip().capitalize() or metric
    return f"[{plain}]({METRIC_PREFIX}{dataset}/{metric})"


def holds_metric_address(text: str) -> bool:
    """Whether a text holds the start of a metric's address in any spelling: with
    escapes, character references or percent signs, in capitals, with a detour in
    the path, or on another host."""
    return ADDRESS.search(_decoded(text)) is not None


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
