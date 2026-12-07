"""A report's kit variants against the project's look (design kit, K3): a `data-`
attribute named as a look setting on a kit component says how the project draws
it, so one that differs from the look is stale. A warning, never a refusal: the
report still draws, only not as the look asks."""

import re

from metrics_book.brand import Settings
from metrics_book.kit.components import attribute_choice, components
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.palettes import Finding

# A start tag with attributes; one left unclosed ends at the next <, so a scan
# never reads to the end of the file from each.
TAG = re.compile(r"<[a-zA-Z][\w-]*\s[^<>]*>")
# What is not markup: comments, and the text of script and style elements.
NOT_MARKUP = re.compile(
    r"<!--.*?(?:-->|\Z)|<(script|style)\b[^<>]*>(.*?)(?:</\1\s*>|\Z)",
    re.IGNORECASE | re.DOTALL,
)
NOT_NEWLINE = re.compile(r"[^\n]")
CLASS = re.compile(r"""\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)


def _value(tag: str, attribute: str) -> str | None:
    found = re.search(
        rf"""\s{re.escape(attribute)}\s*=\s*(?:"([^"]*)"|'([^']*)')""",
        tag,
        re.IGNORECASE,
    )
    return None if found is None else (found.group(1) or found.group(2) or "")


def _markup(text: str) -> str:
    """text with comments and the bodies of script and style blanked out, each
    character a space and each newline kept, so offsets and lines stay put."""

    def blank(found: re.Match[str]) -> str:
        whole = found.group(0)
        if found.group(1) is None:
            return NOT_NEWLINE.sub(" ", whole)
        body = found.start(2) - found.start(0)
        end = body + len(found.group(2))
        return whole[:body] + NOT_NEWLINE.sub(" ", found.group(2)) + whole[end:]

    return NOT_MARKUP.sub(blank, text)


def check_variants(text: str, name: str, settings: Settings) -> list[Finding]:
    """Each kit component in text whose variant attribute is not the look's value,
    with the look's value as the suggestion."""
    wanted = [
        (variant.get("container", each["class"]), variant["attribute"], variant)
        for each in components()
        for variant in each["variants"]
        if "attribute" in variant
    ]
    found: list[Finding] = []
    text = _markup(text)
    line, counted = 1, 0
    for tag in TAG.finditer(text):
        classes = CLASS.search(tag.group(0))
        if classes is None:
            continue
        names = (classes.group(1) or classes.group(2) or "").split()
        for on, attribute, variant in wanted:
            value = _value(tag.group(0), attribute) if on in names else None
            # Empty, or built at run time: not the report's to judge here.
            if value is None or not value.strip() or "${" in value:
                continue
            expected, _ = attribute_choice(variant, settings)
            if value.strip().lower() == expected:
                continue
            line += text.count("\n", counted, tag.start())
            counted = tag.start()
            refusal = Refusal(
                codes.KIT_VARIANT_STALE,
                f"{name}:{line} .{on}",
                value[:80],
                f"{attribute} on {on} is the look's {variant['setting']}",
                f'{attribute}="{expected}"',
            )
            what = (
                f"{attribute}={value[:80]!r} on {on} is not the look's "
                f'{variant["setting"]}; write {attribute}="{expected}"'
            )
            found.append(Finding(what, refusal, file=name, line=line, warning=True))
    return found
