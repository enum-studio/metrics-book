"""Where the tools `mb check` runs come from.

Scanners always run from pinned images. Each digest fixes the version the
project has vetted, regardless of the binaries installed on the host.

The Python tools (ruff, sqlfmt, sqlfluff, yamllint) run from the environment mb
runs in, with the configs mb ships, so a project made by `mb init`, which has no
uv workspace, checks the same as the core.
"""

import json
import os
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from re import escape
from tempfile import TemporaryDirectory

from metrics_book.assets import ASSETS
from metrics_book.checks.changes import (
    ChangesError,
    git_common_directory,
    ignored_build_paths,
    ignored_paths,
)
from metrics_book.dev.workspace import is_trusted_core
from metrics_book.monitoring_paths import BINDS
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote.private_dir import open_private_dir


class ToolUnavailableError(Exception):
    pass


@dataclass(frozen=True)
class Tool:
    binary: str
    image: str
    # Words to put before the arguments when the image sets no entrypoint.
    image_command: tuple[str, ...] = ()


TOOLS: Mapping[str, Tool] = {
    tool.binary: tool
    for tool in (
        Tool(
            "gitleaks",
            "ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f",
        ),
        Tool(
            "osv-scanner",
            "ghcr.io/google/osv-scanner:v2.7.1@sha256:a70ffffc2bfd33482953e5d6b64c6fcdb30239717a07b0f0d3ab2859ce3e4cde",
        ),
        Tool(
            "trivy",
            "ghcr.io/aquasecurity/trivy:0.76.1@sha256:790fd66d1697395d8693d1acaa1ea702406a20f109b6fc7bac8db623eca6c06c",
        ),
        Tool(
            "semgrep",
            "semgrep/semgrep:1.182.0@sha256:4a34048c04fef049f71665047f074cffb00cc3d89482f965a5cd151d589237af",
            image_command=("semgrep",),
        ),
        Tool(
            "zizmor",
            "ghcr.io/zizmorcore/zizmor:1.31.1@sha256:42d409dbb851d4c5d35a058cf042b828bea1e3f2884378c526eb0974780e18d9",
        ),
        Tool(
            "hadolint",
            "hadolint/hadolint:v2.15.1@sha256:32dac94127fd60b7b7e3fbfc65e1383b9b5e25c9bfd7b8536de7a539fe68a12d",
            image_command=("/bin/hadolint",),
        ),
        Tool(
            "shellcheck",
            "koalaman/shellcheck:v0.11.0@sha256:61862eba1fcf09a484ebcc6feea46f1782532571a34ed51fedf90dd25f925a8d",
        ),
        Tool(
            "shfmt",
            "mvdan/shfmt:v3.14.1@sha256:8c06884a35683d8763fba6c0d9484d11a61a96da65f8d497d6f625825a6043f2",
        ),
    )
}

# The interpreter mb runs in, where mb's pinned Python tools are installed.
PYTHON = sys.executable
# The configs those tools read, copies of the core's own (see sync_assets.py).
CONFIG = ASSETS / "config"
GITLEAKS_HISTORY_RULES = ASSETS / "gitleaks_history_rules.toml"
TRIVY_CANARY = ASSETS / "trivy_canary"

# How the formatters start. mb check runs each with `--check` and mb fmt without,
# so the two cannot format differently. Ruff keeps a cache in `.ruff_cache/` in the
# folder it runs in, which is the repository root (not beside the config it is
# given), and a check does not leave a folder behind in the repository it reads, as
# a scanner gets the repository read-only. So ruff keeps none.
RUFF_FORMAT = "{python} -m ruff format --no-cache --config {config}/ruff_config.toml"
# sqlfmt 0.32 has no cache-disable switch. Reset skips its non-atomic cache
# reader, whose EOFError Click reports as "Aborted!" during concurrent writes.
SQLFMT = "{python} -m sqlfmt --reset-cache --config {config}/sqlfmt.toml"
# Writes a project's brand SVGs as the checked trees `mb check` expects.
BRAND_FORMAT = "{python} -m metrics_book.brand.format"
# Writes the font block of a project's reports.
BRAND_FONTS = "{python} -m metrics_book.brand.stamp_fonts"
# Prettier needs the node_modules of a root package.json, so it runs from there.
PRETTIER = "pnpm exec prettier"
# The shell scripts in the repository indent by two spaces.
SHFMT = "shfmt -i 2 -ci -sr"


def words(command: str) -> tuple[str, ...]:
    """The words of command, with mb's interpreter and configs filled in.

    Split first: paths may hold spaces. Isolated Python excludes project modules
    that could shadow tools or the standard library on the host.
    """
    return tuple(
        part.replace("{config}", str(CONFIG))
        for word in command.split()
        for part in ((PYTHON, "-I") if word == "{python}" else (word,))
    )


# The repository is mounted read-only: a scanner reads it and never writes to it.
MOUNT = "/src"
# A file mb ships that a scanner is named, like the core's semgrep rules a
# project is scanned with, is mounted read-only under this folder too.
ASSETS_MOUNT = "/mb"

SUPPRESSION_CONTROLS: Mapping[
    str, tuple[str | None, tuple[str, ...], tuple[str, ...]]
] = {
    "trivy": (
        r"(trivy|tfsec):",
        (".",),
        (),
    ),
    "gitleaks": (r"gitleaks[:]allow", (".",), ("--ignore-gitleaks-allow",)),
    "semgrep": (
        None,
        (),
        # The native CLI supports an empty ignore policy in every directory.
        ("--disable-nosem", "--x-ignore-semgrepignore-files"),
    ),
    "zizmor": (
        r"#[[:space:]]*zizmor:[[:space:]]*ignore\[",
        (".",),
        (),
    ),
}


# Where `trivy config` scans a still copy of the checkout, out of its own walk.
CONFIG_SNAPSHOTS = Path(".metrics_book/state/trivy_config")


STALE_SNAPSHOT_SECONDS = 1800


def _remove_stale_snapshots(parent: Path) -> None:
    """Remove snapshots a killed run left, which hold links to ignored files."""
    now = time.time()
    with suppress(OSError):
        for entry in os.scandir(parent):
            if not entry.name.startswith("tmp"):
                continue
            with suppress(OSError):
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode) and (
                    now - info.st_mtime > STALE_SNAPSHOT_SECONDS
                ):
                    shutil.rmtree(entry.path)


def _in_a_bind(relative: Path) -> bool:
    # A project sits at the checkout root or below it (examples/ecommerce in
    # the core), and cerbos_compile refuses a bind entry with a second link.
    return any(
        relative.parts[len(relative.parts) - len(bind.parts) :] == bind.parts
        for bind in BINDS
    )


@contextmanager
def config_snapshot(root: Path) -> Iterator[Path]:
    """A still copy of the files `trivy config .` reads in the checkout.

    Trivy stops its whole scan, with no report, when a file it listed is gone
    before it reads the file's metadata. In `mb check --all` other checks write
    and delete files in the checkout while it scans, such as Python's bytecode
    temp files, so it scans this copy instead. The copy holds every regular file
    the live scan reads: everything but `.git`, symlinks, which Trivy skips, and
    Git's ignored build paths, which mb skips. Files are hard links where the
    file system allows, else copies. Files in the monitoring binds are always
    copies: cerbos_compile refuses a bind entry with a second link, and it
    reads them while this copy exists. A file deleted while the copy is taken is
    left out, as it would be from a scan that started a moment later. The copy
    is private to the caller and removed afterwards.
    """
    skipped = {path.rstrip("/") for path in ignored_build_paths(root)}
    skipped.add(CONFIG_SNAPSHOTS.as_posix())
    parent = root / CONFIG_SNAPSHOTS
    try:
        with open_private_dir(
            parent / "_", create=True, refuse_projects=False, root=root
        ):
            pass
    except RefusalError as error:
        parts = CONFIG_SNAPSHOTS.parts
        link = next(
            (
                Path(*parts[: index + 1])
                for index in range(len(parts))
                if (root / Path(*parts[: index + 1])).is_symlink()
            ),
            CONFIG_SNAPSHOTS,
        )
        raise refuse(
            "trivy_snapshot_unsafe",
            f"{link.as_posix()} cannot hold the scan's copy of the checkout",
            field=link.as_posix(),
            suggestion=f"Remove the symlink or folder at {link.as_posix()}",
        ) from error
    _remove_stale_snapshots(parent)
    with TemporaryDirectory(dir=parent) as temporary:
        snapshot = Path(temporary)
        for directory, folders, files in os.walk(root):
            relative = Path(directory).relative_to(root)
            folders[:] = [
                name
                for name in folders
                if name != ".git" and (relative / name).as_posix() not in skipped
            ]
            for name in files:
                path = relative / name
                if name == ".git" or path.as_posix() in skipped:
                    continue
                source, target = root / path, snapshot / path
                try:
                    if not stat.S_ISREG(source.lstat().st_mode):
                        continue
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if _in_a_bind(relative):
                        shutil.copyfile(source, target, follow_symlinks=False)
                        continue
                    os.link(source, target, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                except OSError:
                    # Another file system, or a file Linux will not link for us.
                    with suppress(FileNotFoundError):
                        shutil.copyfile(source, target, follow_symlinks=False)
        yield snapshot


def resolve(
    argv: Sequence[str],
    root: Path,
    *,
    which: Callable[[str], str | None] = shutil.which,
    common_dir: Callable[[Path], Path] = git_common_directory,
    source: Path | None = None,
) -> list[str]:
    """Run every scanner in its pinned image.

    In the image, an argument naming a file mb ships names its mount instead.
    The checkout is mounted from `source` when given, a copy of root taken by
    `config_snapshot`; Git still reads root.
    """
    tool = TOOLS.get(argv[0])
    if tool is None:
        return list(argv)
    if not which("docker"):
        raise ToolUnavailableError(
            f"{tool.binary} requires docker to run {tool.image}; install docker"
        )
    overlays: list[str] = []
    image_scan = tuple(argv[:2]) == ("trivy", "image")
    image_fetch = image_scan and tuple(argv[2:]) == ("--download-db-only",)
    if image_scan:
        from metrics_book.checks.image_scan import trivy_cache, validate_image_ignores
        from metrics_book.checks.verdict import trivy_refusal

        validate_image_ignores(CONFIG / "trivyignore.yaml")
        cache = trivy_cache()

        def cache_refusal(value: str) -> ToolUnavailableError:
            return ToolUnavailableError(
                trivy_refusal(
                    "trivy_cache_invalid",
                    "cache",
                    value,
                    "Require a writable resolved cache outside git and project trees",
                    "If home is a git repository, "
                    "set RUNNER_TEMP to a caller-owned directory outside "
                    "git/project trees",
                    "",
                ).output
            )

        if cache.is_relative_to(root.resolve()):
            raise cache_refusal(str(cache))
        try:
            with open_private_dir(cache / "_", create=True):
                pass
        except RefusalError as error:
            raise cache_refusal(str(error)) from error
        mode = "rw" if image_fetch else "ro"
        overlays = ["--volume", f"{cache}:/trivy-cache:{mode}"]
        if image_fetch:
            fetch = (
                "trivy image --config /dev/null --cache-dir /trivy-cache "
                "--cache-backend memory "
                "--db-repository mirror.gcr.io/aquasec/trivy-db:2,"
                "ghcr.io/aquasecurity/trivy-db:2 "
                "--java-db-repository mirror.gcr.io/aquasec/trivy-java-db:1,"
                "ghcr.io/aquasecurity/trivy-java-db:1 "
                "--skip-version-check --disable-telemetry"
            )
            argv = [
                "trivy",
                "-c",
                f"{fetch} --download-db-only && {fetch} --download-java-db-only",
            ]
        else:
            if "--input" not in argv or list(argv).index("--input") == len(argv) - 1:
                raise ToolUnavailableError(
                    "trivy_image_input_required: Save an image; pass --input <archive>"
                )
            position = list(argv).index("--input") + 1
            archive = (root / argv[position]).resolve()
            state = root.resolve() / ".metrics_book/state"
            if (
                archive.parent == state
                or not archive.parent.is_relative_to(state)
                or ".git" in archive.parts
            ):
                raise ToolUnavailableError(
                    "trivy_image_input_required: "
                    "Put the archive under .metrics_book/state/"
                )
            overlays += ["--volume", f"{archive.parent}:/image:ro"]
            argv = [*argv[:position], f"/image/{archive.name}", *argv[position + 1 :]]
            argv = [
                *argv,
                *words(
                    "--config /dev/null --ignorefile {config}/trivyignore.yaml "
                    "--scanners vuln --severity HIGH,CRITICAL --exit-code 0 "
                    "--format json --show-suppressed "
                    "--cache-dir /trivy-cache --cache-backend memory "
                    "--db-repository mirror.gcr.io/aquasec/trivy-db:2,"
                    "ghcr.io/aquasecurity/trivy-db:2 "
                    "--java-db-repository mirror.gcr.io/aquasec/trivy-java-db:1,"
                    "ghcr.io/aquasecurity/trivy-java-db:1 "
                    "--skip-version-check --disable-telemetry --offline-scan "
                    "--skip-db-update --skip-java-db-update"
                ),
            ]
    canary = tool.binary == "trivy" and str(TRIVY_CANARY) in argv
    if canary:
        argv = [argument for argument in argv if argument != str(TRIVY_CANARY)]
    control = (
        SUPPRESSION_CONTROLS.get(tool.binary)
        if "--help" not in argv and not image_scan
        else None
    )
    if control is not None:
        pattern, paths, flags = control
        argv = (
            [argv[0], *flags, *argv[1:]]
            if tool.binary == "gitleaks"
            else [*argv, *flags]
        )
    else:
        pattern, paths = None, ()
    if pattern is not None:
        suppressions = subprocess.run(
            [
                "git",
                "grep",
                "--no-color",
                "--no-column",
                "-n",
                "-a",
                *(("-o",) if tool.binary != "trivy" else ("--null",)),
                "-E",
                pattern,
                "--",
                *paths,
            ],
            cwd=root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="surrogateescape",
            check=False,
        )
        if suppressions.returncode not in (0, 1):
            raise ChangesError(suppressions.stderr.strip())
        matches = suppressions.stdout.strip()
        if tool.binary == "trivy":
            directives: list[str] = []
            remaining = suppressions.stdout
            while remaining:
                file, number, content = remaining.split("\0", 2)
                line, _, remaining = content.partition("\n")
                directives.extend(
                    f"{file}:{number}:{token}"
                    for word in line.strip().split(" ")
                    if (token := word.strip().lstrip("#/*")).startswith(
                        ("trivy:", "tfsec:")
                    )
                )
            matches = "\n".join(directives)
        if matches:
            raise ToolUnavailableError(
                "scanner_inline_suppression: "
                f"Remove forbidden {tool.binary} inline suppressions "
                "from tracked files:\n" + matches
            )
    if tool.binary == "gitleaks" and "--help" not in argv:
        # The pinned image cannot follow LFS pointers to the content in history.
        lfs = subprocess.run(
            words(
                "git grep --no-color -n -a -o -e filter=lfs -- "
                ".gitattributes **/.gitattributes"
            ),
            cwd=root,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )
        if lfs.returncode not in (0, 1):
            raise ChangesError(lfs.stderr.strip())
        if lfs.stdout:
            raise ToolUnavailableError(
                "scanner_lfs_filter: Remove filter=lfs from tracked .gitattributes "
                "and commit the content directly so Gitleaks can scan it:\n"
                + lfs.stdout
            )
        core = is_trusted_core(root)
        ignore = f"{MOUNT}/.gitleaksignore" if core else str(CONFIG / "scanner_ignore")
        project_ignore = root / ".gitleaksignore"
        if project_ignore.is_symlink():
            raise ToolUnavailableError("Remove the .gitleaksignore symlink")
        if not core and project_ignore.is_file():
            # Gitleaks also loads this file independently of the explicit flag.
            overlays = [
                "--volume",
                f"{CONFIG / 'scanner_ignore'}:{MOUNT}/.gitleaksignore:ro",
            ]
        argv = [argv[0], "--gitleaks-ignore-path", ignore, *argv[1:]]
    if tuple(argv[:2]) == ("trivy", "config"):
        # Trivy parses these options as CSV before matching doublestar patterns.
        argv = [
            *argv,
            # Embedded checks are fixed by the image digest, with no cache mount.
            "--skip-check-update",
            "--skip-version-check",
            "--disable-telemetry",
            # Project-controlled ignore files must not suppress this check.
            "--ignorefile",
            "/dev/null",
            *(
                part
                for path in ignored_build_paths(root)
                for part in (
                    "--skip-dirs" if path.endswith("/") else "--skip-files",
                    '"' + escape(path).replace('"', '""') + '"',
                )
            ),
        ]
    assets = {
        argument: f"{ASSETS_MOUNT}/{Path(argument).relative_to(ASSETS).as_posix()}"
        for argument in argv[1:]
        if Path(argument).is_absolute() and Path(argument).is_relative_to(ASSETS)
    }
    if canary:
        assets[str(TRIVY_CANARY)] = "/mb/canary/Dockerfile"
        assets[str(ASSETS / "trivy_scan.sh")] = "/mb/trivy_scan.sh"
    if tool.binary == "semgrep":
        from metrics_book.checks.semgrep_rules import PIN, prepare_rules

        if str(PIN) in assets:
            del assets[str(PIN)]
            rules = prepare_rules(
                core=ASSETS / "semgrep", in_core=is_trusted_core(root)
            )
            argv = [
                str(rules) if argument == str(PIN) else argument for argument in argv
            ]
            # The bundle carries canonical IDs independently of its mount path.
            argv = [*argv, "--no-rewrite-rule-ids"]
            assets[str(rules)] = f"{ASSETS_MOUNT}/semgrep.yml"
    if str(CONFIG / "gitleaks_history.toml") in assets:
        assets[str(GITLEAKS_HISTORY_RULES)] = (
            f"{ASSETS_MOUNT}/{GITLEAKS_HISTORY_RULES.name}"
        )
    if tool.binary == "gitleaks" and "dir" in argv and "--help" not in argv:
        ignored = ignored_paths(root)
        if ignored:
            # Immutable process configuration extends mb's shipped tree policy.
            config = str(CONFIG / "gitleaks_config.toml")
            assets[config] = f"{ASSETS_MOUNT}/config/gitleaks_config.toml"
            policy = f'[extend]\npath = "{assets[config]}"\n[[allowlists]]\npaths = '
            policy += json.dumps(
                [
                    "^"
                    + escape(path.rstrip("/"))
                    + ("/" if path.endswith("/") else "$")
                    for path in ignored
                ]
            )
            overlays += ["--env", "GITLEAKS_CONFIG_TOML=" + policy]
            if "--config" in argv:
                index = list(argv).index("--config")
                argv = [*argv[:index], *argv[index + 2 :]]
    writes = tool.binary == "shfmt" and "-w" in argv
    # osv-scanner keeps its network to query OSV, so it sees only its lockfiles.
    lockfiles = _lockfile_mounts(argv, root) if tool.binary == "osv-scanner" else None
    checkout = not image_scan and lockfiles is None
    shell_tool = tool.binary in {"hadolint", "shellcheck", "shfmt"}
    return [
        "docker",
        "run",
        "--rm",
        *(("--init",) if shell_tool or image_scan else ()),
        "--memory",
        "3g",
        "--memory-swap",
        "3g",
        "--pids-limit",
        "512",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        *(
            ("--network", "none")
            if not image_fetch
            and tool.binary
            in {
                "gitleaks",
                "zizmor",
                "semgrep",
                "trivy",
                "hadolint",
                "shellcheck",
                "shfmt",
            }
            else ()
        ),
        *(
            ("--env", "SEMGREP_ENABLE_VERSION_CHECK=0")
            if tool.binary == "semgrep"
            else ()
        ),
        *(_GITLEAKS_GIT if tool.binary == "gitleaks" else ()),
        # Every tool runs as the caller. As root with no capabilities it would
        # read a caller-private file only through its other-read bit, so on a
        # Linux engine it could not read a 0700 checkout or the 0600 rule
        # bundle; Docker Desktop maps ownership and hid it. Formatter output
        # and scanner caches belong to the caller too. HOME is a private tmpfs:
        # a uid the image does not know has / as its home.
        *("--user", f"{os.getuid()}:{os.getgid()}"),
        *("--tmpfs", f"/home/mb:rw,nosuid,nodev,size=64m,mode=0700,uid={os.getuid()}"),
        *("--env", "HOME=/home/mb"),
        *(
            ("--volume", f"{source or root}:{MOUNT}:{'rw' if writes else 'ro'}")
            if checkout
            else ()
        ),
        *(lockfiles or ()),
        # A formatter may edit scripts, never install hooks in the checkout.
        *(
            ("--volume", f"{root / '.git'}:{MOUNT}/.git:ro")
            if writes and (root / ".git").exists()
            else ()
        ),
        *(_history_mount(root, common_dir(root)) if checkout else ()),
        *overlays,
        *(
            flag
            for host, inside in assets.items()
            for flag in ("--volume", f"{host}:{inside}:ro")
        ),
        "--workdir",
        "/tmp" if image_scan else MOUNT,
        *(("--entrypoint", "/bin/sh") if image_fetch else ()),
        *(("--init", "--entrypoint", "/bin/sh") if canary else ()),
        tool.image,
        *(("/mb/trivy_scan.sh",) if canary else ()),
        *tool.image_command,
        *(assets.get(argument, argument) for argument in argv[1:]),
    ]


# The gitleaks image trusts every repository through /root/.gitconfig, which a
# caller with a tmpfs HOME no longer reads, and Docker Desktop shows the
# checkout as another user's, so git would refuse its history. Environment
# config is command scope: safe.directory honours it, and it outranks the
# scanned repository's own config, which could otherwise run gpg.program for
# signed commits, colour or re-prefix the diff gitleaks parses, or fetch.
_GIT_SETTINGS = (
    ("safe.directory", "*"),
    ("log.showSignature", "false"),
    ("color.ui", "never"),
    ("diff.noprefix", "false"),
    ("diff.mnemonicPrefix", "false"),
    ("diff.srcPrefix", "a/"),
    ("diff.dstPrefix", "b/"),
    ("protocol.allow", "never"),
)
_GITLEAKS_GIT = (
    *("--env", f"GIT_CONFIG_COUNT={len(_GIT_SETTINGS)}"),
    *(
        flag
        for index, (key, value) in enumerate(_GIT_SETTINGS)
        for flag in (
            *("--env", f"GIT_CONFIG_KEY_{index}={key}"),
            *("--env", f"GIT_CONFIG_VALUE_{index}={value}"),
        )
    ),
    # Replacement refs could swap commits out of the history it scans.
    *("--env", "GIT_NO_REPLACE_OBJECTS=1"),
    *("--env", "GIT_NO_LAZY_FETCH=1"),
)


def _lockfile_mounts(argv: Sequence[str], root: Path) -> list[str]:
    """A read-only mount of each lockfile osv-scanner is named, at its path in MOUNT.

    It runs as the caller with network access, so the rest of the checkout,
    caller-private state included, stays out of the container. A lockfile that
    is missing is left for osv-scanner to report.
    """
    end = argv.index("--") if "--" in argv else len(argv)
    named = list(argv[end + 1 :])
    for part in argv[:end]:
        if part.startswith("--lockfile="):
            _, colon, name = part.removeprefix("--lockfile=").partition(":")
            if not colon:
                raise ToolUnavailableError(
                    f"osv-scanner was given {part}; write --lockfile=<format>:<path>"
                )
            named.append(name)
    inside = root.resolve()
    mounts = []
    for name in named:
        path = root / name
        # docker reads --mount as CSV, which turns a quoted CR LF into LF.
        control = any(ord(character) < 0x20 for character in name)
        if control or path.is_symlink() or not path.resolve().is_relative_to(inside):
            raise ToolUnavailableError(
                f"Replace {name!r} with the lockfile itself: osv-scanner reads only "
                "regular files inside the checkout, named without control characters"
            )
        if not path.exists():
            continue
        source = str(path.resolve()).replace('"', '""')
        target = f"{MOUNT}/{Path(name).as_posix()}".replace('"', '""')
        mounts += ["--mount", f'type=bind,"source={source}","target={target}",readonly']
    return mounts


def _history_mount(root: Path, common: Path) -> list[str]:
    """What a worktree needs for the container to read its history.

    A worktree's `.git` is a file pointing at a path under the main checkout's
    `.git`, outside the root. Without that directory at the same path inside
    the container, a history scan reads nothing.
    """
    if common.resolve().is_relative_to(root.resolve()):
        return []
    return ["--volume", f"{common}:{common}:ro"]
