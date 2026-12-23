"""Check the optional, hash-locked packages added to the load child."""

import argparse
import json
import os
import re
import stat
import sys
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from packaging.utils import canonicalize_name
from packaging.version import InvalidVersion, Version

from metrics_book.assets import ASSETS
from metrics_book.checks.planning import holds_entry
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words

LOCK = "pipelines/requirements.lock"
CONSTRAINTS = ASSETS / "jobs_constraints.txt"
PYTHON_VERSION = ASSETS / "jobs_python_version.txt"
HASH = r"--hash=sha256:[0-9a-f]{64}"
ENTRY = re.compile(rf"([A-Za-z0-9][A-Za-z0-9._-]*)==([^ ]+)((?: +{HASH})*)")
HASH_LINE = re.compile(rf" +{HASH}(?: +{HASH})*")


@dataclass(frozen=True)
class ParsedLock:
    requirements: tuple[str, ...]
    findings: list[dict[str, object]]


def compile_command() -> str:
    return "mb python-packages-lock --json"


def parse_lock(root: Path) -> ParsedLock:
    path = root / LOCK
    findings: list[dict[str, object]] = []
    requirements: list[str] = []

    def refuse(code: str, number: int, value: str, rule: str) -> None:
        rule += f"; core pins: {CONSTRAINTS.resolve()}"
        # Refused text may contain credentials without recognizable delimiters.
        findings.append(
            dict(
                file=str(path),
                line=number,
                what=rule,
                code=f"python_packages.{code}",
                field=LOCK,
                value="",
                form=code,
                rule=rule,
                suggestion=compile_command(),
            )
        )

    try:
        if path.parent.is_symlink():
            raise OSError("linked pipelines directory")
        with open(
            path,
            "rb",
            opener=lambda name, flags: os.open(
                name, flags | os.O_NOFOLLOW | os.O_NONBLOCK
            ),
        ) as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise OSError("regular file required")
            data = stream.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            raise OSError("lock exceeds 1 MiB")
        text = data.decode("ascii")
    except FileNotFoundError:
        return ParsedLock((), [])
    except IsADirectoryError:
        refuse("unreadable", 0, "directory", "Use a regular ASCII lock")
        findings[-1]["suggestion"] = (
            "mkdir -p .metrics_book/state && mv pipelines/requirements.lock "
            f".metrics_book/state/refused_lock_{uuid4().hex} && {compile_command()}"
        )
        return ParsedLock((), findings)
    except (OSError, UnicodeError):
        refuse(
            "unreadable", 0, "unreadable", "Use a regular ASCII lock, never a symlink"
        )
        return ParsedLock((), findings)

    core = dict(line.split("==") for line in CONSTRAINTS.read_text().splitlines())
    pending = ""
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), 1):
        rule = "Use ASCII name==version with lowercase SHA-256 hashes only"
        if not re.fullmatch(r"[ -~]*", line):
            refuse("invalid_requirement", number, "non-printable byte", rule)
            pending = ""
            continue
        if not pending and (not line or line.lstrip(" ").startswith("#")):
            coding = re.search(r"coding[:=] *([-\w]+)", line)
            if coding and coding[1].lower() not in {"ascii", "utf-8", "utf8"}:
                refuse(
                    "invalid_requirement",
                    number,
                    "non-ASCII encoding declaration",
                    rule,
                )
            continue
        continued = line.endswith(" \\")
        piece = line[:-2] if continued else line
        if pending and not HASH_LINE.fullmatch(piece):
            refuse("invalid_requirement", number, line, rule)
            pending = ""
            continue
        logical = pending + piece.lstrip(" ")
        if continued:
            pending = logical + " "
            continue
        pending = ""
        match = ENTRY.fullmatch(logical)
        if match is None:
            refuse("invalid_requirement", number, line, rule)
            continue
        name, version, hashes = match.groups()
        try:
            parsed_version = Version(version)
        except InvalidVersion:
            refuse("invalid_requirement", number, line, rule)
            continue
        if parsed_version.local is not None:
            refuse(
                "local_version", number, "local version", "Use a public version only"
            )
            continue
        name = canonicalize_name(name)
        if not hashes:
            refuse("hash_required", number, line, rule)
        elif name in core and parsed_version != Version(core[name]):
            refuse(
                "core_version",
                number,
                line,
                f"The jobs image requires {name}=={core[name]}",
            )
        else:
            requirements.append(f"{name}=={version} {' '.join(hashes.split())}")
    if pending:
        refuse(
            "invalid_requirement",
            number,
            pending.strip(),
            "Finish the continued requirement",
        )
    return ParsedLock(tuple(requirements), findings)


def check_root(root: Path) -> list[dict[str, object]]:
    return parse_lock(root).findings


def project_of(path: Path) -> Path | None:
    path = path.absolute()
    if path.name == "requirements.lock" and path.parent.name == "pipelines":
        return path.parent.parent
    return next(
        (
            parent
            for parent in (path, *path.parents)
            # Anything at LOCK, a link that points nowhere included.
            if holds_entry(parent, LOCK)
        ),
        None,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--canonical", type=Path)
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()
    roots = {root for path in args.paths if (root := project_of(path))}
    parsed = [parse_lock(root) for root in sorted(roots)]
    findings = [finding for lock in parsed for finding in lock.findings]
    for finding in findings:
        print(json.dumps(finding))
    if findings:
        return 1
    if args.canonical:
        if len(parsed) != 1:
            parser.error("canonical output requires one lock")
        args.canonical.write_text(
            "".join(line + "\n" for line in parsed[0].requirements), encoding="ascii"
        )
    return 0


register(
    Check(
        "python_packages",
        "pipelines",
        words("{python} -m metrics_book.checks.python_packages {files}"),
        lambda path: project_of(path) is not None,
        required=True,
    )
)
SOURCE_ROOT = Path(__file__).resolve().parents[5]
SYNC_ASSETS = SOURCE_ROOT / "apps/cli/scripts/sync_assets.py"
register(
    Check(
        "python_package_assets",
        "pipelines",
        (sys.executable, "-I", str(SYNC_ASSETS), "--check"),
        lambda path: (
            Path.cwd().resolve() == SOURCE_ROOT
            and SYNC_ASSETS.is_file()
            and path.as_posix()
            in {
                "uv.lock",
                "stack/runner/Dockerfile",
                "apps/cli/scripts/sync_assets.py",
                "apps/cli/src/metrics_book/assets/jobs_constraints.txt",
                "apps/cli/src/metrics_book/assets/jobs_python_version.txt",
                # The design kit, whose copies mb fmt writes into reports.
                "packages/kit/kit.css",
                "packages/kit/components.yml",
                "apps/cli/src/metrics_book/assets/kit/kit.css",
                "apps/cli/src/metrics_book/assets/kit/components.yml",
                # The navigation's settings and rules.
                "packages/parts/nav.yml",
                "apps/cli/src/metrics_book/assets/parts/nav.yml",
                "packages/parts/nav.schema.json",
                "apps/cli/src/metrics_book/assets/parts/nav.schema.json",
                # The core's page layouts, which mb build resolves.
                "packages/layouts/standard.yml",
                "packages/layouts/fill.yml",
                "apps/cli/src/metrics_book/assets/layouts/standard.yml",
                "apps/cli/src/metrics_book/assets/layouts/fill.yml",
                # Both resolved, which the TypeScript tests read, and the resolver.
                "packages/layouts/resolved.json",
                "apps/cli/src/metrics_book/layouts.py",
            }
        ),
    )
)


if __name__ == "__main__":
    sys.exit(main())
