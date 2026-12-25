"""Offline GitHub ownership from immutable commits, never host approval evidence.

Identities are case-insensitive user/team names. Host verification must establish
existence and write access. Unsupported patterns refuse; globs allow one star
per component and one internal globstar to bound regex backtracking.
"""

import hashlib
import os
import re
import subprocess
from dataclasses import dataclass, field, replace
from pathlib import Path

from metrics_book import definition_digest
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

CODEOWNERS_PATHS = (".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS")
REVIEW_PATHS = (
    *definition_digest.FILES,
    *(f"{name}/" for name in definition_digest.DIRECTORIES),
    *CODEOWNERS_PATHS,
)
# Owned only by a commit that holds them. A project older than these folders
# keeps the CODEOWNERS its activation recorded; every other path is unconditional.
WHEN_PRESENT = tuple(
    name if name in definition_digest.FILES else f"{name}/"
    for name in definition_digest.PATHS["owners_when_present"]
)
ORIGIN = "refs/remotes/origin/"
MAX_BYTES = 3_000_000
IDENTITY = re.compile(
    r"@[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:/[A-Za-z0-9_][A-Za-z0-9_-]*)?"
)
PROBLEMS = {
    codes.CODEOWNERS_HOST: ("GitHub host required", "Use host='github'"),
    codes.CODEOWNERS_GIT: ("local commit required", "Use a full checkout and SHA"),
    codes.CODEOWNERS_ENCODING: ("UTF-8 without BOM required", "Save UTF-8 without BOM"),
    codes.CODEOWNERS_SYNTAX: ("valid comments and controls", "Use spaced # and LF"),
    codes.CODEOWNERS_OWNER: (
        "user or team required",
        "Use <your-github-handle>, a real GitHub user or org/team",
    ),
    codes.CODEOWNERS_PATTERN: ("supported GitHub glob required", "Use /jobs/"),
    codes.CODEOWNERS_PATH: ("canonical relative path <=4096 chars", "Use jobs/x.py"),
    codes.CODEOWNERS_UNSAFE: ("regular files required", "Replace links and submodules"),
    codes.CODEOWNERS_SIZE: ("file size <3000000 bytes", "Reduce CODEOWNERS"),
    codes.CODEOWNERS_MISSING: ("CODEOWNERS required", "Establish reviewed CODEOWNERS"),
    codes.CODEOWNERS_COVERAGE: (
        "trusted owners required",
        "Add /path <your-github-handle> last, a real GitHub user or org/team",
    ),
}


def _error(
    code: str,
    value: str | float | None,
    location: str = "CODEOWNERS:0",
    suggestion: str | None = None,
) -> RefusalError:
    rule, default_suggestion = PROBLEMS[code]
    return refuse(
        code,
        rule,
        field=location,
        value=value,
        suggestion=suggestion or default_suggestion,
    )


def codeowners_files(root: Path) -> tuple[str, ...]:
    """The CODEOWNERS files of the working tree, links included, in the order
    GitHub reads them: it reads the first and none of the others."""
    return tuple(
        each
        for each in CODEOWNERS_PATHS
        if (root / each).is_file() or (root / each).is_symlink()
    )


def move_first(root: Path) -> str:
    """What a check that reads .github/CODEOWNERS only says first to a project
    that keeps the file elsewhere, so no second one is started that hides it."""
    found = codeowners_files(root)
    if not found or found[0] == CODEOWNERS_PATHS[0]:
        return ""
    return (
        f"Move {found[0]} to {CODEOWNERS_PATHS[0]} first: this check reads only that "
        f"file, and a second one would hide {found[0]} from GitHub. "
    )


@dataclass(frozen=True)
class OwnershipRule:
    pattern: str
    owners: tuple[str, ...]
    line: int
    expression: re.Pattern[str] = field(repr=False)


@dataclass(frozen=True)
class Ownership:
    effective_file: str
    ownership_digest: str
    revision: str
    rules: tuple[OwnershipRule, ...]
    unsafe_paths: tuple[str, ...] = field(repr=False)
    # Of WHEN_PRESENT, those this commit's own tree lacks. Empty without a commit,
    # so ownership read from a working file is held to every path.
    absent_paths: tuple[str, ...] = ()

    def owners_for(self, path: str) -> tuple[str, ...]:
        """Resolve an existing or future relative path with last-match exclusions."""
        name = self._safe(path)
        return next(
            (
                rule.owners
                for rule in reversed(self.rules)
                if rule.expression.fullmatch(name)
            ),
            (),
        )

    def _safe(self, path: str) -> str:
        name = path.removesuffix("/")
        if (
            not name
            or len(name) > 4096
            or name.startswith("/")
            or "\\" in name
            or any(ord(char) < 32 or ord(char) == 127 for char in name)
            or any(part in ("", ".", "..") for part in name.split("/"))
        ):
            raise _error(codes.CODEOWNERS_PATH, path, f"{self.effective_file}:0")
        if any(
            name == item
            or name.startswith(item + "/")
            or (path.endswith("/") and item.startswith(path))
            for item in self.unsafe_paths
        ):
            raise _error(codes.CODEOWNERS_UNSAFE, path, f"{self.effective_file}:0")
        return name

    def require_data_owners(
        self, data_owners: frozenset[str], paths: tuple[str, ...] | None = None
    ) -> None:
        """Prove blanket future coverage; ambiguous override intersections refuse.

        Without paths: every review path, less the ones this commit lacks. A path
        named by the caller is always required.
        """
        if paths is None:
            paths = tuple(
                each for each in REVIEW_PATHS if each not in self.absent_paths
            )
        trusted = {owner.lower() for owner in data_owners}
        for path in paths:
            name = self._safe(path)
            candidates = tuple(
                rule for rule in self.rules if rule.expression.fullmatch(name)
            )[-1:]
            if path.endswith("/"):
                blanket = next(
                    (
                        i
                        for i in range(len(self.rules) - 1, -1, -1)
                        if self.rules[i].pattern in ("*", "**")
                        or self.rules[i].expression.fullmatch(name + "/")
                    ),
                    None,
                )
                candidates = (
                    ()
                    if blanket is None
                    else tuple(
                        rule
                        for rule in self.rules[blanket:]
                        if _may_intersect(rule.pattern, name)
                    )
                )
            if not candidates:
                raise _error(
                    codes.CODEOWNERS_COVERAGE,
                    path,
                    f"{self.effective_file}:0",
                    f"Add /{path} @<owner> as the last line",
                )
            for rule in candidates:
                if not rule.owners or not set(rule.owners) <= trusted:
                    raise _error(
                        codes.CODEOWNERS_COVERAGE,
                        f"{path}: {' '.join(rule.owners)}",
                        f"{self.effective_file}:{rule.line}",
                        f"Add /{path} @<owner> as the last line",
                    )


def base_unverified(problem: str) -> RefusalError:
    return refuse(
        codes.SYNC_REVIEW_UNVERIFIED,
        "A full checkout and protected ancestor branch are required",
        field="protected_base",
        value=problem,
        suggestion="Fetch full history; use origin's distinct ancestor branch.",
    )


def protected_commit(root: Path, name: str | None = None) -> str:
    """The fetched commit of the branch reviews merge into: origin's `name`, or
    origin's default. Refuses a branch that could be the change's own."""
    problem = "shallow repository"
    try:
        if git(root, "rev-parse", "--is-shallow-repository").strip() != b"false":
            raise ValueError(problem)
        problem = "invalid or self-referencing branch"
        current = git(root, "branch", "--show-current").decode().strip()
        if name is None:
            reference = git(root, "symbolic-ref", ORIGIN + "HEAD").decode().strip()
            name = reference.removeprefix(ORIGIN)
        else:
            reference = ORIGIN + name
            upstream = (
                git(
                    root,
                    "for-each-ref",
                    "--format=%(upstream)",
                    "refs/heads/" + current,
                )
                .decode()
                .strip()
            )
            if not name or reference == upstream or upstream == "refs/heads/" + name:
                raise ValueError(problem)
        if git(root, "check-ref-format", "--branch", name).decode().strip() != name:
            raise ValueError(problem)
        if not reference.startswith(ORIGIN) or name == current:
            raise ValueError(problem)
        if git(root, "for-each-ref", "--format=%(symref)", reference).strip():
            raise ValueError(problem)
        return git(root, "show-ref", "--verify", "--hash", reference).decode().strip()
    except (RefusalError, ValueError):
        raise base_unverified(problem) from None


def compare_ownership(
    root: Path,
    protected_base: str,
    proposed: str,
    data_owners: frozenset[str],
    *,
    host: str = "github",
) -> tuple[Ownership, Ownership]:
    """Check both commits without ref writes; a proposed gate cannot bootstrap itself.

    The caller supplies trusted identities independently of proposed ownership.
    """
    base = read_ownership(root, revision=protected_base, host=host)
    base.require_data_owners(data_owners)
    candidate = read_ownership(root, revision=proposed, host=host)
    candidate.require_data_owners(data_owners)
    return base, candidate


def read_ownership(
    root: Path, *, revision: str = "HEAD", host: str = "github"
) -> Ownership:
    """Read Git's exact-name first-existing ownership file at a local commit.

    Invalid higher-priority files refuse without fallback. Uncommitted and staged
    edits are ignored. No fetch, credential or project-code execution is needed.
    """
    if host != "github":
        raise _error(codes.CODEOWNERS_HOST, host, "host")
    if git(root, "rev-parse", "--show-prefix").strip():
        raise _error(codes.CODEOWNERS_GIT, "not a repository root", "revision")
    revision = (
        git(root, "rev-parse", "--verify", "--end-of-options", revision + "^{commit}")
        .decode()
        .strip()
    )
    entries = {}
    for entry in _decode(
        git(root, "ls-tree", "-r", "-t", "-z", revision), "tree:0"
    ).split("\0"):
        if entry:
            header, name = entry.split("\t", 1)
            mode, _, identifier = header.split()
            entries[name] = (mode, identifier)
    unsafe = tuple(
        name for name, (mode, _) in entries.items() if mode in ("120000", "160000")
    )
    for location in CODEOWNERS_PATHS:
        if any(location == name or location.startswith(name + "/") for name in unsafe):
            raise _error(codes.CODEOWNERS_UNSAFE, location, f"{location}:0")
        if location not in entries:
            continue
        mode, identifier = entries[location]
        if mode not in ("100644", "100755"):
            raise _error(codes.CODEOWNERS_UNSAFE, mode, f"{location}:0")
        size = int(git(root, "cat-file", "-s", identifier))
        if size >= MAX_BYTES:
            raise _error(codes.CODEOWNERS_SIZE, size, f"{location}:0")
        content = git(root, "cat-file", "blob", identifier)
        # A file, link or submodule of the folder's own name counts as the folder.
        absent = tuple(
            folder
            for folder in WHEN_PRESENT
            if not any(
                f"{name}/".startswith(f"{folder.rstrip('/')}/") for name in entries
            )
        )
        return replace(
            parse_ownership(content, location, revision=revision, unsafe_paths=unsafe),
            absent_paths=absent,
        )
    raise _error(codes.CODEOWNERS_MISSING, "absent")


def parse_ownership(
    content: bytes,
    location: str,
    *,
    revision: str = "",
    unsafe_paths: tuple[str, ...] = (),
) -> Ownership:
    """Parse the same supported ownership rules for commits and working files."""
    if len(content) >= MAX_BYTES:
        raise _error(codes.CODEOWNERS_SIZE, len(content), f"{location}:0")
    text = _decode(content, f"{location}:1")
    rules = []
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        position = f"{location}:{number}"
        if any(
            (char.isspace() and char not in " \t") or (ord(char) < 32 and char != "\t")
            for char in line
        ):
            raise _error(codes.CODEOWNERS_SYNTAX, line, position)
        fields = re.split(r"(^|\s)#", line, maxsplit=1)[0].split()
        if not fields:
            continue
        if any("#" in token for token in fields):
            raise _error(codes.CODEOWNERS_SYNTAX, " ".join(fields), position)
        pattern, *owners = fields
        if any(not IDENTITY.fullmatch(owner) for owner in owners):
            raise _error(codes.CODEOWNERS_OWNER, " ".join(owners), position)
        rules.append(
            OwnershipRule(
                pattern,
                tuple(owner.lower() for owner in owners),
                number,
                _expression(pattern, position),
            )
        )
    return Ownership(
        location,
        hashlib.sha256(content).hexdigest(),
        revision,
        tuple(rules),
        unsafe_paths,
    )


def _decode(content: bytes, location: str) -> str:
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError as error:
        value = "invalid UTF-8"
        if location == "tree:0":
            record = next(
                (
                    item
                    for item in content.split(b"\0")
                    if b"\t" in item and _has_invalid_utf8(item.split(b"\t", 1)[1])
                ),
                b"",
            )
            value = record.split(b"\t", 1)[-1].decode("utf-8", errors="replace")
        if location.endswith(":1"):
            location = location[:-1] + str(content[: error.start].count(b"\n") + 1)
        raise _error(codes.CODEOWNERS_ENCODING, value, location) from error
    if text.startswith("\ufeff"):
        raise _error(codes.CODEOWNERS_ENCODING, "UTF-8 BOM", location)
    return text


def _has_invalid_utf8(content: bytes) -> bool:
    try:
        content.decode("utf-8")
    except UnicodeDecodeError:
        return True
    return False


def git(root: Path, *arguments: str) -> bytes:
    settings = os.environ.copy()
    for name in tuple(settings):
        if name.startswith("GIT_"):
            del settings[name]
    try:
        result = subprocess.run(
            ["git", "--no-lazy-fetch", "--no-replace-objects", *arguments],
            cwd=root,
            stdin=subprocess.DEVNULL,
            env=settings,
            capture_output=True,
            check=False,
        )
    except OSError as error:
        raise _error(codes.CODEOWNERS_GIT, error.errno, "revision") from error
    if result.returncode:
        first_line = (
            result.stderr.splitlines()[0] if result.stderr else b"Git command failed"
        )
        message = first_line.decode("utf-8", errors="replace")
        message = message.replace(str(root), "<checkout>")
        for argument in arguments:
            if argument and argument in message:
                message = message.replace(argument, "<argument>")
        message = "".join(char for char in message if char.isprintable())[:160]
        raise _error(codes.CODEOWNERS_GIT, message, "revision")
    return result.stdout


def _expression(pattern: str, location: str) -> re.Pattern[str]:
    parts = pattern.removeprefix("/").split("/")
    if parts[-1] == "":
        parts[-1] = "**"
    if (
        pattern == "/"
        or any(char in pattern for char in "![]\\")
        or len(pattern) > 512
        or parts[:-1].count("**") > 1
        or any(
            not part or part in (".", "..") or (part != "**" and part.count("*") > 1)
            for part in parts
        )
    ):
        raise _error(codes.CODEOWNERS_PATTERN, pattern, location)
    expression = "" if pattern.startswith("/") or len(parts) > 1 else "(?:[^/]+/)*"
    if not pattern.startswith("/") and pattern.endswith("/") and len(parts) == 2:
        expression = "(?:[^/]+/)*"
    for index, part in enumerate(parts):
        last = index == len(parts) - 1
        if part == "**":
            expression += ".*" if last else "(?:[^/]+/)*"
        else:
            expression += (
                "[^/]+"
                if part == "*"
                else re.escape(part).replace(r"\*", "[^/]*").replace(r"\?", "[^/]")
            )
            if not last:
                expression += "/"
            elif part != "*":
                expression += "(?:/.*)?"
    return re.compile(expression)


def _may_intersect(pattern: str, directory: str) -> bool:
    parts = pattern.lstrip("/").rstrip("/").split("/")
    if not pattern.startswith("/") and len(parts) == 1:
        return True
    literal = []
    for part in parts:
        if "*" in part or "?" in part:
            break
        literal.append(part)
    prefix = "/".join(literal)
    return (
        not prefix
        or prefix == directory
        or prefix.startswith(directory + "/")
        or directory.startswith(prefix + "/")
    )
