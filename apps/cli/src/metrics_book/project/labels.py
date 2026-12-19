"""Labels: the names a project organizes its resources by (docs/decisions/labels.md).

A project declares each label once in `labels.yml` and puts it on a resource in
that resource's own file. A label never opens or closes a dataset and never
decides masking: no `label:` tag reaches Cerbos, through the api or through the
dataset catalog `mb check` and `mb verify` read. A restricted domain closes a
dataset (docs/specs/2026-11-29-access-by-domain.md, decision 4).
"""

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.text import UNSTORABLE, cut

FILE = "labels.yml"
PREFIX = "label:"
LIMIT = 200
# The characters of a label's description and applies_when the catalog shows,
# which catalog_label's checks hold. A longer one is cut, never refused.
TEXT_MAX = 500
TEXTS = ("description", "applies_when")
NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
TAG = re.compile(r"label:[a-z][a-z0-9_]{0,62}")


@dataclass(frozen=True)
class Label:
    name: str
    description: str
    applies_when: str
    color: str | None
    template: str | None


def is_label_tag(tag: object) -> bool:
    """Whether tag is a label, `label:<name>` with the name spelt as declared."""
    return isinstance(tag, str) and TAG.fullmatch(tag) is not None


def access_tags(tags: Iterable[str]) -> list[str]:
    """The tags the access policies read: every tag but a label, in order, as
    the api's `withoutLabelTags` filters them. A malformed `label:` spelling
    stays, for a project's own rules. The reader rules decide on the declared
    domain and read no tag, so dropping a label changes no decision."""
    return [tag for tag in tags if not is_label_tag(tag)]


def tag_labels(tags: Iterable[str]) -> list[str]:
    """The label names among an AML node's tags, in order and once each."""
    return list(
        dict.fromkeys(tag.removeprefix(PREFIX) for tag in tags if is_label_tag(tag))
    )


def names(value: object) -> list[str]:
    """The well-formed label names in a `labels` value, in order and once each.
    Anything else is left out: mb check refuses it, and the catalog never
    publishes it."""
    if not isinstance(value, list):
        return []
    return list(
        dict.fromkeys(
            each for each in value if isinstance(each, str) and NAME.fullmatch(each)
        )
    )


def meta_labels(node: Mapping[str, object]) -> list[str]:
    """A dbt manifest node's labels: from its config.meta, its meta and, for a
    source table, its source's meta (`source_meta`)."""
    found: list[str] = []
    config = node.get("config")
    for meta in (
        config.get("meta") if isinstance(config, Mapping) else None,
        node.get("meta"),
        node.get("source_meta"),
    ):
        if isinstance(meta, Mapping):
            found.extend(names(meta.get("labels")))
    return list(dict.fromkeys(found))


def shortened(labels: Mapping[str, Label]) -> list[tuple[str, str, int, int]]:
    """Every text the catalog shows shortened: the label's name, the field, the
    characters shown and the characters written."""
    return [
        (name, field, len(cut(text, TEXT_MAX)), len(text))
        for name, label in labels.items()
        for field in TEXTS
        if len(text := getattr(label, field)) > TEXT_MAX
    ]


def load_labels(root: Path) -> dict[str, Label]:
    """The labels `labels.yml` declares, by name; none without the file.

    A file that breaks the schema, or a text with a character the database
    cannot store, raises ProjectError naming the key."""
    path = root / FILE
    if not path.is_file():
        return {}
    document = parse_yaml(FILE, path.read_text(newline=""))
    validate(FILE, document, "labels")
    for name, entry in document["labels"].items():
        for text in TEXTS:
            if UNSTORABLE.search(entry[text]):
                raise ProjectError(
                    f"{FILE}: labels.{name}.{text} holds no NUL or unpaired surrogate",
                    field=f"{FILE}:labels.{name}.{text}",
                    value="a character the database cannot store",
                    suggestion=f"Retype labels.{name}.{text}.",
                )
    return {
        name: Label(
            name,
            entry["description"],
            entry["applies_when"],
            entry.get("color"),
            entry.get("template"),
        )
        for name, entry in document["labels"].items()
    }
