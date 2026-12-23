"""The project files that decide what mb build's images hold, compared with a commit.

The images are stamped with the commit, and the worker takes two images with one
stamp for the same code. A build from other files would make that untrue.
"""

import os
import re
import tempfile
from collections.abc import Iterable, Iterator
from pathlib import Path
from posixpath import normpath

from metrics_book.dev.process import Executor
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

GO_SPACE = (
    " \t\n\v\f\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)
# Read by mb build itself and put into an image, in no image's Docker context: the
# pinned base images, the anonymous roles and what the brand is drawn from.
READ_BY_MB = ("access/anonymous.yml", "brand", "compose.yml", "palettes")
NAMED = 10


def glob_regex(pattern: str) -> re.Pattern[str]:
    """A .dockerignore pattern as Docker reads it: ** crosses folders, * does not."""
    if pattern.endswith("**") and not re.search(r"[*?[\\]", pattern[:-2]):
        return re.compile(re.escape(pattern[:-2]) + r"[\s\S]*")
    if pattern.startswith("**") and not re.search(r"[*?[\\]", pattern[2:]):
        suffix = pattern[2:]
        regex = r"[\s\S]*" + re.escape(suffix)
        if suffix.startswith("/"):
            regex += "|" + re.escape(suffix[1:])
        return re.compile(regex)
    regex = ""
    position = 0
    while position < len(pattern):
        if pattern.startswith("**/", position):
            regex += "(?:.*/)?"
            position += 3
        elif pattern.startswith("**", position):
            regex += ".*"
            position += 2
        elif pattern[position] == "*":
            regex += "[^/]*"
            position += 1
        elif pattern[position] == "?":
            regex += "[^/]"
            position += 1
        elif pattern[position] == "[":
            end = pattern.index("]", position)
            regex += pattern[position : end + 1]
            position = end + 1
        else:
            regex += re.escape(pattern[position])
            position += 1
    return re.compile(regex)


def ignore_lines(text: str) -> list[str]:
    return [line.removesuffix("\r") for line in text.split("\n")]


def context_rules(dockerignore: list[str]) -> list[tuple[bool, str]]:
    """Each rule: whether it lets files in (`!`), and its pattern."""
    rules = []
    for index, raw_line in enumerate(dockerignore):
        line = raw_line.removeprefix("\ufeff") if index == 0 else raw_line
        if line.startswith("#"):
            continue
        line = line.strip(GO_SPACE)
        if line:
            pattern = normpath(line.removeprefix("!").strip(GO_SPACE)).strip("/")
            rules.append((line.startswith("!"), pattern))
    return rules


class BuildContext:
    """The files a .dockerignore lets into a build.

    It carries Docker's own state (MatchesUsingParentResults): a rule that matched
    a folder matches everything below it.
    """

    def __init__(self, dockerignore: list[str]) -> None:
        self.rules = [
            (negated, pattern, glob_regex(pattern))
            for negated, pattern in context_rules(dockerignore)
        ]
        self._seen: dict[str, tuple[bool, list[bool]]] = {
            "": (False, [False] * len(self.rules))
        }

    def holds(self, path: str) -> bool:
        return not self._match(path)[0]

    def _match(self, path: str) -> tuple[bool, list[bool]]:
        seen = self._seen.get(path)
        if seen is not None:
            return seen
        parent = self._match(path.rpartition("/")[0])[1]
        excluded = False
        current = [False] * len(self.rules)
        for index, (negated, _, regex) in enumerate(self.rules):
            match = parent[index]
            if not match:
                if negated != excluded:
                    continue
                match = bool(regex.fullmatch(path))
            current[index] = match
            if match:
                excluded = not negated
        self._seen[path] = (excluded, current)
        return excluded, current

    def roots(self) -> set[str]:
        """The paths outside which the context holds nothing, or "." for all."""
        if not self.rules or self.rules[0][:2] != (False, "*"):
            return {"."}
        roots = set()
        for negated, pattern, _ in self.rules:
            if negated:
                parts = pattern.split("/")
                globs = [
                    i for i, part in enumerate(parts) if re.search(r"[*?[\\]", part)
                ]
                roots.add("/".join(parts[: globs[0]] if globs else parts) or ".")
        return roots


def _files(root: Path, listed: str) -> Iterator[str]:
    """The files of a listing with NUL ends. Git names a repository inside the
    project as one folder, and Docker copies what is in it."""
    for name in filter(None, listed.split("\0")):
        path = root / name
        if path.is_symlink() or not path.is_dir():
            yield name
            continue
        for folder, _, files in os.walk(path):
            for file in files:
                yield (Path(folder) / file).relative_to(root).as_posix()


def uncommitted_inputs(
    executor: Executor, root: Path, commit: str, dockerignores: Iterable[Path]
) -> list[str]:
    """The project files the images are made from that are not as commit has them:
    changed, deleted or not in it, the ones git ignores included."""
    # Without a .dockerignore, Docker takes every file.
    contexts = [
        BuildContext(ignore_lines(each.read_text(newline="")) if each.is_file() else [])
        for each in dockerignores
    ]
    roots = sorted({*READ_BY_MB}.union(*(each.roots() for each in contexts)))
    with tempfile.TemporaryDirectory(prefix="mb-build-") as folder:
        # An index of its own, made from the commit: the checkout's can hold staged
        # files, and marks that hide a changed file (skip-worktree).
        index = {"GIT_INDEX_FILE": str(Path(folder) / "index")}

        # A new index holds no file times, so git must compare the contents: with
        # this setting off, diff names every file of a clean checkout.
        refresh = ("-c", "diff.autoRefreshIndex=true")

        def git(*arguments: str) -> str:
            return executor.capture(
                ["git", "--literal-pathspecs", *refresh, *arguments], root, index
            )

        git("read-tree", commit)
        listed = git(
            *("diff", "--name-only", "--no-renames", "--ignore-submodules=none"),
            *("--relative", "-z", commit, "--", *roots),
        ) + git("ls-files", "--others", "-z", "--", *roots)
    return sorted(
        {
            name
            for name in _files(root, listed)
            if _read_by_mb(name) or any(context.holds(name) for context in contexts)
        }
    )


def _read_by_mb(name: str) -> bool:
    return not name.endswith(".DS_Store") and any(
        name == own or name.startswith(own + "/") for own in READ_BY_MB
    )


def _printable(name: str) -> str:
    return "".join(c if c.isprintable() else ascii(c)[1:-1] for c in name)


def refuse_uncommitted(names: list[str], commit: str) -> RefusalError:
    names = [_printable(name) for name in names]
    shown = ", ".join(names[:NAMED])
    if len(names) > NAMED:
        shown += f" and {len(names) - NAMED} more"
    error = refuse(
        codes.BUILD_UNCOMMITTED_FILES,
        f"the images are stamped with commit {commit[:12]}, which does not hold "
        f"these files as they are here: {shown}",
        field=names[0],
        value=len(names),
        suggestion="Commit them, or restore or remove them, then run mb build again. "
        "A file git ignores is copied too: remove it, or commit it with git add "
        "--force unless it holds a secret. mb dev up builds without a commit",
    )
    error.details["details"] = {"files": names}
    return error
