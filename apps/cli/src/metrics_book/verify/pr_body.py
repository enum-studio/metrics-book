import re

from markdown_it import MarkdownIt

ITEM = re.compile(r"- (?:`([a-z][a-z0-9_]*)`|([a-z][a-z0-9_]*)): \S.*")
COMMENT = re.compile(r"<!--.*?(?:-->|\Z)", re.S)
# One comment as HTML reads it. Left open it hides what follows; <!-->, <!---> and --!>
# end it early, so the rest stays live.
CLOSED_COMMENT = re.compile(r"<!--(?!-?>)(?:(?!--!?>).)*?-->", re.S)
# markdown-it drops what nests this deep without a token, and other renderers keep it.
MAX_LEVEL = 19


def expected_changes(text: str) -> frozenset[str]:
    """Read one Markdown section containing none or - name: reason lines."""
    # Some renderers skip a leading byte order mark and some do not,
    # so they read different blocks.
    if text.startswith("\ufeff"):
        raise ValueError("A pull request body cannot start with a byte order mark.")
    text = re.sub(r"\r\n?", "\n", text)
    tokens = MarkdownIt("commonmark").parse(text)
    headings = [
        (index, token)
        for index, token in enumerate(tokens)
        if token.type == "heading_open"
        and token.level == 0
        and token.tag in {"h1", "h2"}
    ]
    selected = [
        token
        for index, token in headings
        if token.tag == "h2"
        and COMMENT.sub("", tokens[index + 1].content).strip() == "expected_changes"
    ]
    lines = text.split("\n")
    start = (
        selected[0].map[1]
        if len(selected) == 1 and selected[0].map is not None
        else None
    )
    end = next(
        (
            token.map[0]
            for _, token in headings
            if start is not None and token.map is not None and token.map[0] >= start
        ),
        len(lines),
    )
    for token in tokens:
        if token.map is None or token.map[0] >= end:
            continue
        html = [token] if token.type == "html_block" else []
        opener = False
        if token.type == "inline":
            children = token.children or []
            html = [child for child in children if child.type == "html_inline"]
            # The section is read as text, so a literal opener joins lines
            # a reader sees apart.
            opener = (
                start is not None
                and token.map[0] >= start
                and any(c.type == "text" and "<!--" in c.content for c in children)
            )
        if (
            opener
            or token.level >= MAX_LEVEL
            or any(CLOSED_COMMENT.sub("", part.content).strip() for part in html)
        ):
            raise ValueError(
                "Raw HTML before or inside the expected_changes section "
                "cannot be read reliably."
            )
    if start is None:
        raise ValueError("expected_changes must appear exactly once")
    for token in tokens:
        if token.type in {"fence", "code_block"} and token.map is not None:
            for line in range(max(start, token.map[0]), min(end, token.map[1])):
                lines[line] = ""
    section = [
        line.rstrip()
        for line in COMMENT.sub("", "\n".join(lines[start:end])).split("\n")
        if line.strip()
    ]
    if len(section) == 1 and section[0].strip().lower() == "none":
        return frozenset()
    items = [ITEM.fullmatch(line) for line in section]
    if not items or None in items:
        raise ValueError("expected_changes must be none or - name: reason lines")
    return frozenset(item[1] or item[2] for item in items if item)
