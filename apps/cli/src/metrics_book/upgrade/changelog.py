import re
from dataclasses import dataclass


@dataclass(frozen=True)
class ChangelogEntry:
    version: str
    text: str


def version_tuple(version: str) -> tuple[int, ...]:
    return tuple(map(int, version.split(".")))


def entries_between(text: str, current: str, target: str) -> tuple[ChangelogEntry, ...]:
    entries = []
    for block in re.split(r"(?=^## )", text, flags=re.MULTILINE):
        if match := re.match(r"## (\d+\.\d+\.\d+) \([^\n)]+\)\s*\n", block):
            version = match[1]
            if version_tuple(current) < version_tuple(version) <= version_tuple(target):
                entries.append(ChangelogEntry(version, block))
    return tuple(
        sorted(entries, key=lambda entry: version_tuple(entry.version), reverse=True)
    )
