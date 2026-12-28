"""Move metric aliases from Definition into Also called without rewriting AML."""

import argparse
import re
from collections.abc import Callable, Sequence
from pathlib import Path

from metrics_book.semantic_rules.aml import TOKEN
from metrics_book.semantic_rules.rules import OPTIONAL_LINES

LABEL = re.compile(r"^([ \t]*)\*\*([^*\n]+):\*\*", re.MULTILINE)
ALSO_CALLED = re.compile(r"[ \t]*Also called ([^.\n]+)\.")


def _description(text: str) -> str:
    labels = list(LABEL.finditer(text))
    definition = next((i for i, m in enumerate(labels) if m[2] == "Definition"), None)
    if definition is None:
        return text
    start = labels[definition].end()
    end = labels[definition + 1].start() if definition + 1 < len(labels) else len(text)
    body = text[start:end]
    aliases = [
        a.strip()
        for m in ALSO_CALLED.finditer(body)
        for a in re.split(r",\s*|\s+or\s+", m[1])
        if a.strip()
    ]
    if not aliases:
        return text
    text = text[:start] + ALSO_CALLED.sub("", body) + text[end:]
    labels = list(LABEL.finditer(text))
    existing = next((m for m in labels if m[2] == "Also called"), None)
    if existing:
        return (
            text[: existing.end()]
            + " "
            + ", ".join(aliases)
            + ","
            + text[existing.end() :]
        )
    later = OPTIONAL_LINES[OPTIONAL_LINES.index("Also called") + 1 :]
    following = next((m for m in labels if m[2] in later), None)
    indent = labels[0][1]
    line = indent + "**Also called:** " + ", ".join(aliases)
    if following:
        head = text[: following.start()].rstrip()
        # Sections stacked line by line stay stacked; separated ones stay separated.
        gap = "\n\n" if text.count("\n", len(head), following.start()) > 1 else "\n"
        return head + gap + line + gap + text[following.start() :]
    trailing = re.search(r"\n[ \t]*$", text)
    if trailing:
        head = text[: trailing.start()].rstrip()
        return head + "\n\n" + line + text[trailing.start() :]
    return text.rstrip() + "\n\n" + line


def format_descriptions(text: str) -> str:
    return edit_descriptions(text, _description)


def edit_descriptions(text: str, change: Callable[[str], str]) -> str:
    """An AML file's text with change applied to each metric's description. The rest
    of the file, and the spelling of every escape, stays as it was."""
    tokens = [m for m in TOKEN.finditer(text) if m.lastgroup != "skip"]
    stack: list[str] = []
    pending = ""
    edits = []
    for i, token in enumerate(tokens):
        value = token[0]
        if token.lastgroup == "word" and value in (
            "metric",
            "dimension",
            "model",
            "Model",
            "Dataset",
        ):
            pending = value
        elif value == "{":
            stack.append(pending)
            pending = ""
        elif value == "}":
            stack.pop()
        elif (
            value == "description"
            and stack
            and stack[-1] == "metric"
            and i + 2 < len(tokens)
            and tokens[i + 1][0] == ":"
        ):
            raw = tokens[i + 2]
            if raw.lastgroup not in ("string", "triple"):
                continue
            width = 3 if raw.lastgroup == "triple" else 1
            body = raw[0][width:-width]
            # Keep the original spelling of every escape outside inserted line breaks.
            escaped = "\n" not in body and r"\n" in body
            if escaped:
                body = body.replace(r"\n", "\n")
            crlf = "\r\n" in body
            formatted = change(body.replace("\r\n", "\n"))
            if crlf:
                formatted = formatted.replace("\n", "\r\n")
            if escaped:
                formatted = formatted.replace("\n", r"\n")
            edits.append((raw.start() + width, raw.end() - width, formatted))
    for start, end, replacement in reversed(edits):
        text = text[:start] + replacement + text[end:]
    return text


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    failed = False
    for path in arguments.paths:
        original = path.read_text(newline="")
        formatted = format_descriptions(original)
        if formatted == original:
            continue
        if arguments.check:
            print(f"{path}: move aliases into **Also called:**; run mb fmt")
            failed = True
        else:
            path.write_text(formatted, newline="")
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
