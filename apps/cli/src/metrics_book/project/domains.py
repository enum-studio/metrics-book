"""Domains: who answers for a part of the data and, once enforced, who may open it
(docs/decisions/access.md, docs/specs/2026-11-29-access-by-domain.md).

A project declares each domain once in `access/domains.yml`. Phase 1 declares and
checks domains; nothing reads them to decide access yet. A domain is not a label:
a label names a topic and never decides access.
"""

import difflib
import json
import os
import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml, validate

FILE = "access/domains.yml"
GROUPS_FILE = "_groups.yml"
DBT_PROJECT = "transform/dbt_project.yml"
PREFIX = "domain:"
NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")


@dataclass(frozen=True)
class Domain:
    name: str
    owner: str
    restricted: bool
    template: str | None


def load_domains(root: Path) -> dict[str, Domain]:
    """The domains `access/domains.yml` declares, by name; none without the file.

    A file that breaks the schema raises ProjectError naming the key."""
    path = root / FILE
    if not path.is_file():
        return {}
    document = parse_yaml(FILE, path.read_text(newline=""))
    validate(FILE, document, "domains")
    return {
        name: Domain(
            name,
            entry["owner"],
            entry.get("restricted", False),
            entry.get("template"),
        )
        for name, entry in document["domains"].items()
    }


def first_segment(domain: str) -> str:
    """The declared part of a metric's `domain:` value: `sales.orders` is `sales`."""
    return domain.split(".", 1)[0]


def tag_domains(tags: Iterable[str]) -> list[str]:
    """The values of the `domain:` tags among tags, in order."""
    return [tag.removeprefix(PREFIX) for tag in tags if tag.startswith(PREFIX)]


def term_domain(tags: Iterable[str]) -> str | None:
    """The catalog folder of a dimension tagged `term`: its one `domain:` tag, or
    None. It places the term beside the metrics and never decides access."""
    found = tag_domains(tags)
    return found[0] if len(found) == 1 else None


def model_path(root: Path) -> str:
    """The first of the dbt project's `model-paths`, relative to the project root
    (`transform/models` by default)."""
    path = root / DBT_PROJECT
    paths: object = None
    if path.is_file():
        try:
            document = parse_yaml(DBT_PROJECT, path.read_text(newline=""))
        except ProjectError:
            document = None
        if isinstance(document, dict):
            paths = document.get("model-paths")
    first = paths[0] if isinstance(paths, list) and paths else "models"
    return f"transform/{first}" if isinstance(first, str) else "transform/models"


def nearest_domain(name: str, declared: Iterable[str]) -> str | None:
    """The declared domain closest to name's first segment, or None."""
    near = difflib.get_close_matches(
        first_segment(name), sorted(declared), n=1, cutoff=0.6
    )
    return near[0] if near else None


def read_groups(root: Path) -> tuple[str, str | None, str | None]:
    """The `_groups.yml` path relative to root, its text (None when missing) and
    why it may be neither read nor written: `outside` when model-paths leaves
    transform/, `symlink` when it or a folder on the way is a link, `not a file`
    for anything but a plain file. Nothing is read when there is a reason."""
    relative = f"{model_path(root)}/{GROUPS_FILE}"
    base = Path(os.path.abspath(root / "transform"))
    target = Path(os.path.abspath(root / relative))
    if not target.is_relative_to(base):
        return relative, None, "outside"
    current = Path(os.path.abspath(root))
    for part in target.relative_to(current).parts:
        current = current / part
        if current.is_symlink():
            return relative, None, "symlink"
    if not target.exists():
        return relative, None, None
    if not target.is_file():
        return relative, None, "not a file"
    return relative, target.read_text(newline=""), None


def wanted_groups(domains: dict[str, "Domain"], found: str | None) -> str | None:
    """The `_groups.yml` text the project needs, or None when it needs none: no
    domain declared and no groups file, or an empty one. `mb check` and
    `mb domains sync` both decide by this, so neither asks for what the other
    leaves alone."""
    if not domains and not found:
        return None
    return groups_text(domains)


def groups_text(domains: dict[str, Domain]) -> str:
    """The `_groups.yml` that `mb domains sync` writes: one dbt group per domain,
    named for it, owned by its owner. Written by the CLI; edit access/domains.yml."""
    lines = [
        "# Written by mb domains sync from access/domains.yml. Edit that file,",
        "# then run mb domains sync; mb check refuses a copy that differs.",
    ]
    if not domains:
        return "\n".join([*lines, "groups: []", ""])
    lines.append("groups:")
    for name in sorted(domains):
        lines.append(f"  - name: {name}")
        lines.append("    owner:")
        owner = domains[name].owner
        lines.append(
            f"      {'email' if '@' in owner else 'name'}: {json.dumps(owner)}"
        )
    return "\n".join([*lines, ""])
