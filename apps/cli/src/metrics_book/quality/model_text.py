"""What a model's description says, for the score and the `model_descriptions`
check. The template is docs/standards/sql.md: the first words say what one row
is, then `**Purpose:**`, `**How it is worked out:**`, `**Leaves out:**` and
`**Known limits:**`."""

import re

HEADING = re.compile(r"\s*#{1,6}\s")
LABEL = re.compile(r"(?:[-*]\s+)?\*\*[^*\n]{1,60}(?::\*\*|\*\*\s*:)\s*")
SENTENCE_END = re.compile(r"(?<=[.!?])\s+")
WORD = re.compile(r"[a-z0-9_]{4,}")
# Words any description may use; they say nothing new about a model.
COMMON = frozenset(
    """each every with from that this these those which what when where have has
    will into only also than then they their there table model mart data row rows
    contains holds shows gives lists used uses""".split()  # noqa: SIM905
)
# Fewer new words than this, and a text only says the grain again.
NEW_WORDS = 3


def section_text(text: str, name: str) -> str:
    """What stands under `**Name:**` or a heading `Name`, up to the next label
    or heading; empty when the section is missing."""
    label = re.escape(name)
    start = re.search(
        rf"(?im)^\s*(?:[-*]\s*)?\*\*{label}(?::\*\*|\*\*\s*:)"
        rf"|^\s*#{{1,6}}\s*{label}\s*:?\s*$",
        text,
    )
    if start is None:
        return ""
    lines: list[str] = []
    for line in text[start.end() :].splitlines():
        if HEADING.match(line) or (LABEL.match(line) and lines):
            break
        lines.append(line)
    return "\n".join(lines).strip()


def grain_sentence(text: str) -> str:
    """The first sentence, past any heading: what one row is."""
    for line in text.splitlines():
        if line.strip() and not HEADING.match(line):
            return SENTENCE_END.split(line.strip(), maxsplit=1)[0]
    return ""


def _words(text: str) -> set[str]:
    # A plural is the same word: "bookings" adds nothing to "booking".
    return {w.rstrip("s") for w in WORD.findall(text.casefold()) if w not in COMMON}


def repeats_grain(text: str, grain: str) -> bool:
    """Whether `text` says nothing the grain sentence does not."""
    return len(_words(text) - _words(grain)) < NEW_WORDS


def says_only_the_grain(text: str) -> bool:
    """Whether a written description stops at what one row is, or says it again."""
    grain = grain_sentence(text)
    if not grain:
        return False
    rest = "\n".join(
        LABEL.sub("", line, count=1)
        for line in text.split(grain, 1)[1].splitlines()
        if not HEADING.match(line)
    )
    return repeats_grain(rest, grain)
