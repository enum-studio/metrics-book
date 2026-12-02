"""Help topics, as in `gh help <topic>`: guidance that is not a command.

A topic is one Markdown file in this folder, named for the topic. Its first line
is `# Title`; the rest is the body. Every `[label](https://...)` in the body is a
link in the JSON, so the links are written once, in the text.
"""

import re
from dataclasses import dataclass
from pathlib import Path

FOLDER = Path(__file__).parent
LINK = re.compile(r"\[([^\]]+)\]\((https://[^)\s]+)\)")


@dataclass(frozen=True)
class Link:
    label: str
    url: str


@dataclass(frozen=True)
class Topic:
    name: str
    title: str
    body: str

    @property
    def links(self) -> tuple[Link, ...]:
        found = dict.fromkeys(LINK.findall(self.body))
        return tuple(Link(label, url) for label, url in found)


def names() -> tuple[str, ...]:
    return tuple(sorted(path.stem for path in FOLDER.glob("*.md")))


def read(name: str) -> Topic:
    heading, _, body = (FOLDER / f"{name}.md").read_text().partition("\n")
    return Topic(name, heading.removeprefix("# "), body.strip())


def all_topics() -> tuple[Topic, ...]:
    return tuple(read(name) for name in names())
