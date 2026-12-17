"""Source-addressed test images, shared by standalone tests and mb check."""

import fcntl
import hashlib
import io
import json
import os
import platform
import re
import stat
import subprocess
import sys
import tarfile
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
from functools import cache
from pathlib import Path
from tempfile import TemporaryFile
from uuid import uuid4

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

DOCKERFILES = {
    "jobs": "stack/runner/Dockerfile",
    "api": "apps/api/Dockerfile",
    "eval": "stack/agent_evals/Dockerfile",
}
SNAPSHOT_FORMAT = "pax-v1"
BUILD_TIMEOUT_SECONDS = 1800
LOCK_WAIT_SECONDS = 1900
BUILD_ARGS = {
    "jobs": ["GIT_SHA=0123456789abcdef0123456789abcdef01234567"],
    "api": ["GIT_SHA=" + "a" * 40],
    "eval": [],
}


def _jobs_variants(root: Path) -> dict[str, str]:
    from metrics_book.dev.images import runner_extras

    manifest = root / "stack/runner/pyproject.toml"
    if not manifest.is_file():
        return {}
    return {
        f"jobs-{extra}": extra
        for extra in runner_extras(manifest)
        if re.fullmatch(r"[a-z0-9]+(?:[._-][a-z0-9]+)*", extra)
    }


def _image_recipe(root: Path, kind: str) -> tuple[str, list[str]]:
    if kind in DOCKERFILES:
        return DOCKERFILES[kind], BUILD_ARGS[kind]
    if kind.startswith("jobs-") and (extra := _jobs_variants(root).get(kind)):
        return DOCKERFILES["jobs"], [*BUILD_ARGS["jobs"], f"WAREHOUSE_EXTRA={extra}"]
    raise KeyError(kind)


def _prefix(root: Path, kind: str) -> str:
    checkout = hashlib.sha256(os.fsencode(root.resolve())).hexdigest()[:12]
    return f"metrics-book-test-{checkout}-{kind}:"


def context_files(root: Path, kind: str) -> set[Path]:
    filename, _ = _image_recipe(root, kind)
    dockerfile = Path(filename)
    ignore = Path(str(dockerfile) + ".dockerignore")
    rules = [
        line.strip()
        for line in (root / ignore).read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]

    patterns = [rule.removeprefix("!").strip("/") for rule in rules]

    @cache
    def matches(part: Path) -> tuple[bool, ...]:
        # A folder is a parent of every path below it: match it once.
        return tuple(part.full_match(pattern) for pattern in patterns)

    def included(path: Path) -> bool:
        relatives = [matches(part) for part in (path, *path.parents[:-1])]
        return next(
            (
                rule.startswith("!")
                for index, rule in reversed(list(enumerate(rules)))
                if any(each[index] for each in relatives)
            ),
            True,
        )

    # These Dockerfiles whitelist their contexts. Walk only those roots, pruning
    # excluded outputs before opening files or following a local symlink.
    files = {dockerfile, ignore}
    for rule in rules:
        if not rule.startswith("!"):
            continue
        for start in root.glob(rule[1:]):
            files.add(start.relative_to(root))
            if start.is_dir() and not start.is_symlink():
                for directory, folders, names in os.walk(start):
                    relative = Path(directory).relative_to(root)
                    files.update(
                        relative / name
                        for name in (*folders, *names)
                        if included(relative / name)
                    )
                    folders[:] = [
                        name
                        for name in folders
                        if included(relative / name)
                        and not (Path(directory) / name).is_symlink()
                    ]
    return files


def _input_digest(root: Path, kind: str, archive: tarfile.TarFile | None = None) -> str:
    digest = hashlib.sha256(json.dumps(_recipe(root, kind)).encode())
    for relative in sorted(context_files(root, kind)):
        path = root / relative
        if any(
            part.startswith(".env") or part.endswith(".key") for part in relative.parts
        ):
            raise refuse(
                codes.TEST_IMAGE_REFUSED,
                "Secret-shaped path in test image context",
                field=str(relative),
                suggestion="Exclude this path in the Dockerfile's dockerignore",
            )
        metadata = path.lstat()
        data = (
            os.fsencode(path.readlink())
            if stat.S_ISLNK(metadata.st_mode)
            else path.read_bytes()
            if stat.S_ISREG(metadata.st_mode)
            else b""
        )
        digest.update(json.dumps([str(relative), metadata.st_mode, len(data)]).encode())
        digest.update(data)
        if archive is not None:
            member = tarfile.TarInfo(str(relative))
            member.mode = metadata.st_mode & 0o7777
            if stat.S_ISLNK(metadata.st_mode):
                member.type, member.linkname = tarfile.SYMTYPE, os.fsdecode(data)
            elif stat.S_ISDIR(metadata.st_mode):
                member.type = tarfile.DIRTYPE
            else:
                member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
    return digest.hexdigest()


def _architecture(machine: str) -> str:
    try:
        return {"arm64": "arm64", "aarch64": "arm64", "x86_64": "amd64"}[machine]
    except KeyError:
        raise _failure(
            "Unsupported test image architecture", "platform.machine", machine
        ) from None


def _recipe(root: Path, kind: str) -> list[str]:
    dockerfile, arguments = _image_recipe(root, kind)
    architecture = _architecture(platform.machine())
    return [
        "docker",
        "build",
        "--quiet",
        "--label",
        f"org.metrics-book.test-snapshot={SNAPSHOT_FORMAT}",
        "--platform",
        f"linux/{architecture}",
        "--file",
        dockerfile,
        *[part for arg in arguments for part in ("--build-arg", arg)],
    ]


def _build_argv(root: Path, kind: str, digest: str) -> list[str]:
    return [
        *_recipe(root, kind),
        "--label",
        f"org.metrics-book.test-input={digest}",
        "--label",
        f"org.metrics-book.test-checkout={root.resolve()}",
        "-",
    ]


def image_tag(root: Path, kind: str) -> str:
    return _tag(root, kind, _input_digest(root, kind))


def _tag(root: Path, kind: str, digest: str) -> str:
    return (
        _prefix(root, kind)
        + hashlib.sha256(
            json.dumps(_build_argv(root, kind, digest)).encode()
        ).hexdigest()[:24]
    )


def _image_digest(tag: str) -> str | None:
    result = subprocess.run(
        [
            "docker",
            "image",
            "inspect",
            "--format",
            '{{ index .Config.Labels "org.metrics-book.test-input" }}',
            tag,
        ],
        capture_output=True,
        check=False,
        text=True,
        stdin=subprocess.DEVNULL,
    )
    return result.stdout.strip() if result.returncode == 0 else None


def ensure_image(root: Path, kind: str) -> str:
    variable = f"MB_TEST_{kind.upper()}_IMAGE"
    pinned = os.environ.get(variable)
    if pinned:
        expected, actual = _input_digest(root, kind), _image_digest(pinned)
        if (
            not pinned.startswith(_prefix(root, kind))
            or pinned != image_tag(root, kind)
            or actual != expected
        ):
            raise _failure(
                f"Pinned test image expected digest {expected}; actual digest {actual}",
                variable,
                actual,
            )
        return pinned
    return _ensure_image(root, kind, image_tag(root, kind))


def _ensure_image(root: Path, kind: str, tag: str) -> str:
    started = time.time()
    if image_tag(root, kind) != tag:
        raise _failure("Test image source changed before the build", tag)
    with _locked(root, kind), _locked(root, tag):
        if image_tag(root, kind) != tag:
            raise _failure("Test image source changed before the build", tag)
        if _image_digest(tag) != _input_digest(root, kind):
            failed = (
                root
                / ".metrics_book/state/test-images"
                / (tag.replace(":", "_") + ".failed")
            )
            if failed.exists():
                if failed.stat().st_mtime > started:
                    raise _failure(
                        "Concurrent build failed: " + failed.read_text(), tag
                    )
                failed.unlink()
            temporary = tag + ".pending-" + uuid4().hex
            with TemporaryFile(dir=failed.parent) as context:
                with tarfile.open(
                    fileobj=context, mode="w", format=tarfile.PAX_FORMAT
                ) as archive:
                    digest = _input_digest(root, kind, archive)
                if _tag(root, kind, digest) != tag:
                    raise _failure("Test image source changed before the build", tag)
                context.seek(0)
                print(f"Building test image {tag}", file=sys.stderr, flush=True)
                try:
                    built = subprocess.run(
                        [
                            *_build_argv(root, kind, digest)[:-1],
                            "--tag",
                            temporary,
                            "-",
                        ],
                        cwd=root,
                        check=False,
                        capture_output=True,
                        text=True,
                        stdin=context,
                        timeout=BUILD_TIMEOUT_SECONDS,
                    )
                    print(built.stdout + built.stderr, file=sys.stderr, end="")
                    if built.returncode:
                        raise refuse(
                            codes.TEST_IMAGE_REFUSED,
                            "Test image build failed",
                            field=tag,
                            value=built.returncode,
                            suggestion="Check Docker daemon and Dockerfile; retry",
                        )
                    promoted = subprocess.run(
                        ["docker", "tag", temporary, tag],
                        check=False,
                        capture_output=True,
                        stdin=subprocess.DEVNULL,
                    )
                    if promoted.returncode:
                        raise _failure("Test image promotion failed", tag)
                except (subprocess.TimeoutExpired, RefusalError) as error:
                    failure = (
                        _failure(
                            "Test image build exceeded its 1800 second timeout", tag
                        )
                        if isinstance(error, subprocess.TimeoutExpired)
                        else error
                    )
                    failed.write_text(str(failure))
                    raise failure from error
                finally:
                    subprocess.run(
                        ["docker", "image", "rm", temporary],
                        check=False,
                        capture_output=True,
                        stdin=subprocess.DEVNULL,
                    )
            failed.unlink(missing_ok=True)
        _cleanup(root, {tag}, kind=kind)
    return tag


@contextmanager
def _locked(root: Path, name: str, *, wait: bool = True) -> Iterator[None]:
    state = root / ".metrics_book/state/test-images"
    state.mkdir(parents=True, exist_ok=True)
    path = state / (name.replace(":", "_") + ".lock")
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        with path.open("a") as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if not wait:
                        raise
                    if time.monotonic() >= deadline:
                        raise _failure(
                            "Timed out waiting for the test image lock", name
                        ) from None
                    time.sleep(0.1)
            # Cleanup may unlink a lock opened by a waiter. Rejoin its new inode.
            try:
                if path.stat().st_ino != os.fstat(lock.fileno()).st_ino:
                    continue
            except FileNotFoundError:
                continue
            yield
            return


def prepare_images(root: Path) -> dict[str, str]:
    with _locked(root, "stage"):
        with ThreadPoolExecutor(max_workers=3) as pool:
            builds = {
                kind: pool.submit(
                    _ensure_image,
                    root,
                    kind,
                    os.environ.get(f"MB_TEST_{kind.upper()}_IMAGE")
                    or image_tag(root, kind),
                )
                for kind in DOCKERFILES
            }
            tags: dict[str, str] = {}
            refusals = []
            for kind, build in builds.items():
                try:
                    tags[f"MB_TEST_{kind.upper()}_IMAGE"] = build.result()
                except RefusalError as error:
                    refusals.extend(error.refusals)
            if refusals:
                raise RefusalError(refusals)
        _cleanup(root, set(tags.values()))
        return tags


def _cleanup(root: Path, current: set[str], *, kind: str | None = None) -> None:
    old = subprocess.run(
        [
            "docker",
            "image",
            "ls",
            "--format",
            "{{.Repository}}:{{.Tag}}",
            "--filter",
            f"reference={_prefix(root, kind or '*')}*",
            "--filter",
            f"label=org.metrics-book.test-checkout={root.resolve()}",
        ],
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if old.returncode:
        print("Kept test images: image listing failed", file=sys.stderr)
    candidates = (kind,) if kind else (*DOCKERFILES, *_jobs_variants(root), "project")
    owned: list[tuple[str, int]] = []
    for tag in old.stdout.splitlines():
        if not tag.startswith("metrics-book-test-") or tag in current:
            continue
        # A cached build keeps an earlier build's Created time, so the newest
        # project image is the one tagged last, not the one created last.
        owner, _, tagged = (
            subprocess.run(
                [
                    "docker",
                    "image",
                    "inspect",
                    "--format",
                    '{{ index .Config.Labels "org.metrics-book.test-checkout" }}'
                    "\t{{ .Metadata.LastTagTime.UnixNano }}",
                    tag,
                ],
                capture_output=True,
                text=True,
                check=False,
                stdin=subprocess.DEVNULL,
            )
            .stdout.strip()
            .partition("\t")
        )
        if owner != str(root.resolve()) or not any(
            tag.startswith(_prefix(root, candidate)) for candidate in candidates
        ):
            continue
        owned.append((tag, int(tagged)))
    newest_projects: dict[str, tuple[int, str]] = {}
    for tag, tagged_at in owned:
        if "-project:" in tag:
            prefix = tag.split(":", 1)[0]
            newest_projects[prefix] = max(
                newest_projects.get(prefix, (tagged_at, tag)), (tagged_at, tag)
            )
    kept = {tag for _, tag in newest_projects.values()}
    for tag, _ in owned:
        if tag in kept:
            continue
        lock_name = tag.split(".pending-", 1)[0]
        try:
            lease = "project-use" if "-project:" in tag else lock_name
            with _locked(root, lease, wait=False):
                users = subprocess.run(
                    ["docker", "ps", "--all", "--filter", f"ancestor={tag}", "--quiet"],
                    capture_output=True,
                    text=True,
                    check=False,
                    stdin=subprocess.DEVNULL,
                )
                if users.returncode or users.stdout.strip():
                    print(
                        f"Kept {tag}: container reference or inspection failure",
                        file=sys.stderr,
                    )
                    continue
                removed = subprocess.run(
                    ["docker", "image", "rm", tag],
                    capture_output=True,
                    check=False,
                    stdin=subprocess.DEVNULL,
                )
                if removed.returncode:
                    print(f"Kept {tag}: image removal failed", file=sys.stderr)
                elif tag == lock_name:
                    state = root / ".metrics_book/state/test-images"
                    for suffix in (".failed", ".lock"):
                        (state / (tag.replace(":", "_") + suffix)).unlink(
                            missing_ok=True
                        )
        except (BlockingIOError, OSError) as error:
            print(f"Kept {tag}: cleanup unavailable: {error}", file=sys.stderr)


def _failure(rule: str, field: str, value: str | float | None = None) -> RefusalError:
    return refuse(
        codes.TEST_IMAGE_REFUSED,
        rule,
        field=field,
        value=value,
        suggestion="Restore stable inputs and rerun mb check --all",
    )


if __name__ == "__main__":
    root = Path.cwd()
    kind = sys.argv[1] if len(sys.argv) == 2 else ""
    if kind not in {*DOCKERFILES, "--all"} and not (
        kind.startswith("jobs-") and kind in _jobs_variants(root)
    ):
        print(
            "usage: python -m metrics_book.checks.test_images "
            "{jobs,jobs-<extra>,api,eval,--all}",
            file=sys.stderr,
        )
        sys.exit(2)
    try:
        print(
            json.dumps(prepare_images(root))
            if kind == "--all"
            else ensure_image(root, kind)
        )
    except (RefusalError, OSError) as error:
        if isinstance(error, OSError):
            error = refuse(
                codes.TEST_IMAGE_REFUSED,
                error.strerror or "Test image I/O failed",
                field=str(error.filename or "docker"),
                value=error.errno,
                suggestion="Check input paths and Docker availability; retry",
            )
        for refusal in error.refusals:
            print(
                json.dumps(
                    {
                        **asdict(refusal),
                        "file": refusal.field,
                        "line": 0,
                        "what": refusal.rule,
                    }
                ),
                file=sys.stderr,
            )
        sys.exit(error.exit_code)
