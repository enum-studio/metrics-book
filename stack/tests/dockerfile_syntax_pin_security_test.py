"""Every tracked Dockerfile pins its BuildKit frontend by digest, to one shared pin."""

import re
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
PIN = re.compile(r"# syntax=docker/dockerfile:1\.\d+\.\d+@sha256:[0-9a-f]{64}")
# BuildKit's own directive rule: `#` or `//`, any spacing, any case.
SYNTAX_DIRECTIVE = re.compile(r"\s*(#|//)\s*syntax\s*=", re.IGNORECASE)
DOCKERFILE_NAME = re.compile(
    r"(Dockerfile|Containerfile)(\..+)?|.+\.(Dockerfile|Containerfile)", re.IGNORECASE
)


def is_dockerfile(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return bool(DOCKERFILE_NAME.fullmatch(name)) and not name.endswith(".dockerignore")


DOCKERFILES = [
    path
    for path in subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=ROOT, text=True
    ).split("\0")
    if is_dockerfile(path)
]


def syntax_lines(path: str) -> list[str]:
    lines = (ROOT / path).read_text().splitlines()
    return [line for line in lines if SYNTAX_DIRECTIVE.match(line)]


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("stack/runner/Dockerfile", True),
        ("stack/project/jobs.Dockerfile", True),
        ("apps/api/Dockerfile.prod", True),
        ("tools/Containerfile", True),
        ("apps/api/Dockerfile.dockerignore", False),
        ("docs/dockerfile_notes.md", False),
    ],
)
def test_the_walk_knows_every_dockerfile_name(path: str, expected: bool) -> None:
    assert is_dockerfile(path) is expected


@pytest.mark.parametrize(
    "line", ["#syntax=x", "# SYNTAX = x", "#\tsyntax=x", "// syntax=x"]
)
def test_every_form_buildkit_reads_counts_as_a_syntax_line(line: str) -> None:
    assert SYNTAX_DIRECTIVE.match(line)


def test_the_walk_finds_the_dockerfiles() -> None:
    assert len(DOCKERFILES) >= 13


@pytest.mark.parametrize("path", DOCKERFILES)
def test_dockerfile_has_one_digest_pinned_syntax_line_first(path: str) -> None:
    first = (ROOT / path).read_text().splitlines()[0]
    assert PIN.fullmatch(first), f"{path}: first line is {first!r}"
    assert syntax_lines(path) == [first], path


def test_all_dockerfiles_share_one_pin() -> None:
    pins = {(ROOT / path).read_text().splitlines()[0] for path in DOCKERFILES}
    assert len(pins) == 1, sorted(pins)


@pytest.mark.parametrize(
    "line",
    [
        "# syntax=docker/dockerfile:1.20.0",
        "# syntax=docker/dockerfile:1",
        "# syntax=docker/dockerfile@sha256:" + "a" * 64,
        "# syntax=docker/dockerfile:1.20.0@sha256:" + "a" * 63,
        "# syntax=docker/dockerfile:1.20@sha256:" + "a" * 64,
    ],
)
def test_pin_pattern_refuses_unpinned_forms(line: str) -> None:
    assert not PIN.fullmatch(line)
