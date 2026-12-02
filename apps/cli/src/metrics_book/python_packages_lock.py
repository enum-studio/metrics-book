"""Compile one marker-free lock for both jobs image architectures."""

import difflib
import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import NotRequired, TypedDict

from metrics_book.checks.python_packages import (
    CONSTRAINTS,
    LOCK,
    PYTHON_VERSION,
    parse_lock,
)

PLATFORMS = ("x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu")
MINIMUM_RELEASE_AGE = "24 hours"


class CompileResult(TypedDict):
    refusals: list[dict[str, object]]
    changed: NotRequired[bool]
    packages: NotRequired[int]
    diff: NotRequired[str]
    python_version: NotRequired[str]
    platforms: NotRequired[list[str]]


def compile_lock(root: Path, *, dry_run: bool) -> CompileResult:
    source = root / "pipelines/requirements.in"
    if not source.is_file():
        return refusal(
            "input_missing",
            "missing input",
            "Create pipelines/requirements.in first",
            suggestion="Create pipelines/requirements.in with reviewed requirements; "
            "then run mb python-packages-lock --json",
        )
    uv = shutil.which("uv")
    if uv is None:
        return refusal(
            "uv_missing",
            "uv",
            "The package compiler requires uv on PATH",
            suggestion="Install uv from "
            "https://docs.astral.sh/uv/getting-started/installation/; "
            "then run mb python-packages-lock --json",
        )
    state = root / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    version = PYTHON_VERSION.read_text().strip()
    previous_lock = parse_lock(root)
    with tempfile.TemporaryDirectory(dir=state, prefix="python_packages_") as directory:
        work = Path(directory)
        locks: list[tuple[str, ...]] = []
        for platform in PLATFORMS:
            project = work / platform
            output = project / LOCK
            output.parent.mkdir(parents=True)
            if not previous_lock.findings:
                output.write_text(
                    "".join(line + "\n" for line in previous_lock.requirements),
                    encoding="ascii",
                )
            argv = [
                uv,
                "--no-config",
                "pip",
                "compile",
                "--exclude-newer",
                MINIMUM_RELEASE_AGE,
                str(source.resolve()),
                "--generate-hashes",
                "--no-header",
                "--no-annotate",
                "--python-version",
                version,
                "--python-platform",
                platform,
                "--only-binary",
                ":all:",
                "--index-url",
                "https://pypi.org/simple",
                "--constraint",
                str(CONSTRAINTS.resolve()),
            ]
            result = subprocess.run(
                [*argv, "-o", str(output)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                check=False,
            )
            if result.returncode:
                return refusal(
                    "compile_failed",
                    f"uv exited with code {result.returncode}",
                    "uv could not resolve pipelines/requirements.in "
                    f"with the core's constraints at {CONSTRAINTS.resolve()}; "
                    f"a package released in the last {MINIMUM_RELEASE_AGE} or "
                    "uv older than 0.12.8 may also cause this refusal. "
                    "--no-config skips required-version; "
                    "run the suggestion to see why",
                    suggestion=shlex.join(argv),
                )
            parsed = parse_lock(project)
            if parsed.findings:
                return {"refusals": parsed.findings}
            locks.append(parsed.requirements)
        pins = [{line.split(" ", 1)[0] for line in lock} for lock in locks]
        if pins[0] != pins[1]:
            return refusal(
                "architecture_differs",
                [sorted(pin) for pin in pins],
                "Both jobs architectures must resolve the same package versions",
            )
        hashes: dict[str, set[str]] = {pin: set() for pin in pins[0]}
        for lock in locks:
            for line in lock:
                pin, *values = line.split()
                hashes[pin].update(values)
        canonical = "".join(
            f"{pin} {' '.join(sorted(values))}\n"
            for pin, values in sorted(hashes.items())
        )
        destination = root / LOCK
        previous = ""
        invalid_previous = destination.is_symlink() or not destination.is_file()
        if not destination.is_symlink() and destination.is_file():
            previous_lock = parse_lock(root)
            invalid_previous = bool(previous_lock.findings)
            if not previous_lock.findings:
                previous = destination.read_text(encoding="ascii")
        diff = "".join(
            difflib.unified_diff(
                previous.splitlines(keepends=True),
                canonical.splitlines(keepends=True),
                fromfile=LOCK,
                tofile=LOCK,
            )
        )
        if not dry_run:
            destination.parent.mkdir(parents=True, exist_ok=True)
            descriptor, temporary = tempfile.mkstemp(dir=destination.parent)
            try:
                with os.fdopen(descriptor, "w", encoding="ascii") as stream:
                    stream.write(canonical)
                    os.fchmod(stream.fileno(), 0o644)
                Path(temporary).replace(destination)
            finally:
                Path(temporary).unlink(missing_ok=True)
        return {
            "changed": bool(diff) or invalid_previous,
            "packages": len(hashes),
            "diff": diff,
            "python_version": version,
            "platforms": list(PLATFORMS),
            "refusals": [],
        }


def refusal(
    code: str,
    value: object,
    rule: str,
    *,
    suggestion: str = "mb python-packages-lock --help",
) -> CompileResult:
    return {
        "refusals": [
            dict(
                code=f"python_packages.{code}",
                field="pipelines/requirements.in",
                value=value,
                rule=rule,
                suggestion=suggestion,
            )
        ]
    }
