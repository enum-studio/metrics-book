"""A project's AGENTS.md: the organisation's own part, then one block mb manages.

The own part comes first because Codex reads only the first 32 KiB of the
combined agent files. `with_managed_block` keeps whatever stands outside the
markers, so a project whose own part is below the block keeps it there.

The block, in assets/project/agents_managed_block.md, holds the rules that
always apply and points to the standards in `.metrics_book/standards/` and to
one topic file per kind of work in `.metrics_book/agents/` (assets/agents/),
which it does not repeat. mb writes those folders in full, as it writes the block.
"""

from metrics_book.assets import ASSETS

BEGIN = "<!-- metrics-book:begin -->"
END = "<!-- metrics-book:end -->"

PROJECT_PART = """\
## This project

What an agent needs to know about this organisation's data goes here: its
sources, the words it uses, who owns what. mb never changes this part.
"""


class ManagedBlockError(Exception):
    pass


def managed_block() -> str:
    return (ASSETS / "project" / "agents_managed_block.md").read_text()


def topic_files() -> dict[str, str]:
    """The topic files the block points to, by file name."""
    return {
        source.name: source.read_text()
        for source in sorted((ASSETS / "agents").glob("*.md"))
    }


def all_guidance() -> str:
    """The block and every topic file: all the text an agent can be sent to read."""
    return managed_block() + "".join(topic_files().values())


def agents_md(name: str) -> str:
    return f"# {name}\n\n{PROJECT_PART}\n{managed_block()}"


def with_managed_block(text: str) -> str:
    """text with its managed block replaced by this mb's, the rest as it was."""
    if (
        text.count(BEGIN) != 1
        or text.count(END) != 1
        or text.index(BEGIN) > text.index(END)
    ):
        raise ManagedBlockError(
            f"AGENTS.md has no block from {BEGIN} to {END} that is unique and in order"
        )
    start, end = text.index(BEGIN), text.index(END) + len(END)
    newline = "\r\n" if text[end:].startswith("\r\n") else "\n"
    if text[end:].startswith(newline):
        end += len(newline)
    return text[:start] + managed_block().replace("\n", newline) + text[end:]
