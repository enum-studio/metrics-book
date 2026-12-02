"""Checkout-scoped ownership for disposable test Docker objects."""

import atexit
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from uuid import uuid4

import yaml

CHECKOUT = "org.metrics-book.test-checkout"
RUN = "org.metrics-book.test-run"
OWNER = "org.metrics-book.test-owner"
CHECK_RUN = "org.metrics-book.check-run"
# Longer than a healthy cleanup of one checkout, whose calls are capped at ten seconds.
LOCK_WAIT_SECONDS = 120.0
_ownership_files: set[tuple[Path, str, str]] = set()


def resource_labels() -> dict[str, str]:
    if not os.environ.get("MB_TEST_DOCKER_CHECKOUT"):
        return {}
    checkout = Path(os.environ["MB_TEST_DOCKER_CHECKOUT"])
    if (
        not checkout.is_absolute()
        or str(checkout.resolve()) != os.environ["MB_TEST_DOCKER_CHECKOUT"]
    ):
        raise ValueError("MB_TEST_DOCKER_CHECKOUT must be absolute and resolved")
    for name in ("MB_TEST_DOCKER_RUN_ID", "MB_TEST_DOCKER_OWNER"):
        if not os.environ.get(name):
            raise ValueError(f"MB_TEST_DOCKER_CHECKOUT requires {name}")
    labels = {
        CHECKOUT: os.environ["MB_TEST_DOCKER_CHECKOUT"],
        RUN: os.environ["MB_TEST_DOCKER_RUN_ID"],
        OWNER: os.environ["MB_TEST_DOCKER_OWNER"],
    }
    check_run = os.environ.get("MB_CHECK_DOCKER_RUN_ID")
    if check_run is not None:
        if re.fullmatch(r"[0-9a-f]{32}", check_run) is None:
            raise ValueError("MB_CHECK_DOCKER_RUN_ID must be 32 lowercase hex digits")
        labels[CHECK_RUN] = check_run
        marker = Path(labels[CHECKOUT]) / ".metrics_book/state/check-docker" / check_run
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
    return labels


def owned_arguments(arguments: tuple[str, ...]) -> tuple[str, ...]:
    if not arguments:
        return arguments
    labels = resource_labels()
    count = 1 if arguments[0] in {"run", "create", "build"} else 2
    if not labels or not (
        arguments[0] in {"run", "create", "build"}
        or arguments[:2] in {("network", "create"), ("volume", "create")}
    ):
        return arguments
    if arguments[0] == "build":
        labels = {CHECKOUT: labels[CHECKOUT]}
    options = tuple(f"--label={key}={value}" for key, value in labels.items())
    return (*arguments[:count], *options, *arguments[count:])


def compose_ownership(root: Path, prefix: tuple[str, ...]) -> tuple[str, ...]:
    labels = resource_labels()
    if not labels:
        return ()
    override: dict[str, dict[str, object]] = {}
    default_declared = False
    for index, argument in enumerate(prefix):
        if argument != "--file":
            continue
        document = yaml.safe_load(Path(prefix[index + 1]).read_text())
        default_declared |= "default" in (document.get("networks") or {})
        for kind in ("services", "networks", "volumes"):
            for name, definition in (document.get(kind) or {}).items():
                if not (definition or {}).get("external", False):
                    override.setdefault(kind, {})[name] = {"labels": labels}
                else:
                    override.get(kind, {}).pop(name, None)
    if override.get("services") and not default_declared:
        override.setdefault("networks", {}).setdefault("default", {"labels": labels})
    # Each process unlinks only its file, even with concurrent CLI invocations.
    path = (
        root / ".metrics_book/state" / f"test-ownership-{labels[RUN]}-{os.getpid()}.yml"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(f".{uuid4().hex}.tmp")
    temporary.write_text(yaml.safe_dump(override))
    temporary.replace(path)
    _ownership_files.add((path, labels[CHECKOUT], labels[RUN]))
    return ("--file", str(path))


def cleanup_ownership_files(
    checkout: Path | None = None, run_id: str | None = None
) -> None:
    for record in tuple(_ownership_files):
        path, owner_checkout, owner_run = record
        if checkout is not None and (
            owner_checkout != str(checkout.resolve()) or owner_run != run_id
        ):
            continue
        try:
            path.unlink(missing_ok=True)
            _ownership_files.remove(record)
        except OSError:
            print(f"Kept {path}: override removal failed", file=sys.stderr)


atexit.register(cleanup_ownership_files)


def _docker(*arguments: str) -> str:
    return subprocess.check_output(
        ["docker", *arguments],
        text=True,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=10,
    ).strip()


def cleanup_resources(
    checkout: Path, run_id: str | None = None, *, check_run_id: str | None = None
) -> tuple[str, ...]:
    """Remove labelled run objects, or stale objects whose owner is provably gone."""
    if run_id is not None:
        cleanup_ownership_files(checkout, run_id)
    if shutil.which("docker") is None:
        return ("Docker unavailable",)
    lock_path = checkout / ".metrics_book/state/docker-cleanup.lock"
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with lock_path.open("a") as lock:
            # A stopped session can hold the lock forever; wait a bounded time.
            deadline = time.monotonic() + LOCK_WAIT_SECONDS
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        print("Kept Docker objects: cleanup lock busy", file=sys.stderr)
                        return ("Docker objects: cleanup lock busy",)
                    time.sleep(0.1)
            return _remove_resources(checkout, run_id, check_run_id)
    except OSError:
        print("Kept Docker objects: cleanup lock failed", file=sys.stderr)
        return ("Docker objects: cleanup lock failed",)


def _listed(kind: str, *filters: str) -> list[str]:
    return _docker(
        kind,
        "ls",
        *(["--all"] if kind == "container" else []),
        "--quiet",
        *(["--no-trunc"] if kind != "volume" else []),
        *filters,
    ).splitlines()


def _listed_with_labels(kind: str, *filters: str) -> list[tuple[str, tuple[str, ...]]]:
    """List objects with their ownership labels, so most need no inspect.

    Each label is printed as a JSON string, so a tab or newline in a value
    cannot split or shift a row. A row whose labels do not decode keeps no
    labels, which makes it a candidate for the fresh inspect.
    """
    columns = "\t".join(
        ["{{.Name}}" if kind == "volume" else "{{.ID}}"]
        + [
            '{{json (.Label "' + name + '")}}'
            for name in (CHECKOUT, RUN, OWNER, CHECK_RUN)
        ]
    )
    lines = _docker(
        kind,
        "ls",
        *(["--all"] if kind == "container" else []),
        f"--format={columns}",
        *(["--no-trunc"] if kind != "volume" else []),
        *filters,
    )
    # Docker's JSON leaves U+0085 unescaped, which splitlines() would break on.
    return [_listed_row(line) for line in lines.split("\n") if line]


def _listed_row(line: str) -> tuple[str, tuple[str, ...]]:
    identifier, *columns = line.split("\t")
    try:
        labels = tuple(json.loads(column) for column in columns)
    except ValueError:
        return identifier, ()
    if not all(isinstance(label, str) for label in labels):
        return identifier, ()
    return identifier, labels


def owner_gone(owner: str) -> bool:
    try:
        pid = int(owner)
        if pid <= 0:
            return False
        os.kill(pid, 0)
    except (ValueError, OverflowError, PermissionError):
        return False
    except ProcessLookupError:
        return True
    return False


def _may_remove(
    checkout: Path,
    run_id: str | None,
    check_run_id: str | None,
    labels: tuple[str, ...],
) -> bool:
    """Whether the listed labels leave a candidate; only a fresh inspect removes."""
    if len(labels) != 4:
        return True
    listed_checkout, listed_run, owner, listed_check = labels
    if (
        listed_checkout != str(checkout.resolve())
        or not listed_run
        or not owner
        or (check_run_id is not None and listed_check != check_run_id)
    ):
        return False
    if run_id is not None:
        return listed_run == run_id
    return check_run_id is not None or owner_gone(owner)


def _remove_resources(
    checkout: Path, run_id: str | None, check_run_id: str | None = None
) -> tuple[str, ...]:
    kept: list[str] = []
    for kind in ("container", "network", "volume"):
        try:
            listed = _listed_with_labels(
                kind,
                f"--filter=label={CHECKOUT}={checkout.resolve()}",
                f"--filter=label={RUN}" + (f"={run_id}" if run_id else ""),
                f"--filter=label={OWNER}",
                *(
                    [f"--filter=label={CHECK_RUN}={check_run_id}"]
                    if check_run_id
                    else []
                ),
            )
        except (OSError, subprocess.SubprocessError):
            print(f"Kept {kind} objects: listing failed", file=sys.stderr)
            kept.append(f"{kind}: listing failed")
            continue
        for identifier, listed_labels in listed:
            try:
                if not _may_remove(checkout, run_id, check_run_id, listed_labels):
                    continue
                _remove_resource(checkout, run_id, kind, identifier, check_run_id)
            except (
                OSError,
                subprocess.SubprocessError,
                ValueError,
                KeyError,
                TypeError,
            ):
                # An object can go while it is inspected, or after a timeout
                # kills the CLI but not the daemon's removal. A container gone
                # that way may leave its unlabelled anonymous volumes, which no
                # cleanup here lists or reports.
                if _still_listed(kind, identifier):
                    print(f"Kept {kind} {identifier}: cleanup failed", file=sys.stderr)
                    kept.append(f"{kind} {identifier}")
    if check_run_id:
        for kind in ("container", "network", "volume"):
            try:
                kept.extend(
                    f"{kind} {identifier}"
                    for identifier in _listed(
                        kind, f"--filter=label={CHECK_RUN}={check_run_id}"
                    )
                )
            except (OSError, subprocess.SubprocessError):
                print(f"Kept {kind} objects: final listing failed", file=sys.stderr)
                kept.append(f"{kind}: final listing failed")
    return tuple(dict.fromkeys(kept))


def _remove_resource(
    checkout: Path,
    run_id: str | None,
    kind: str,
    identifier: str,
    check_run_id: str | None = None,
) -> None:
    labels = _labels(kind, identifier)
    if (
        labels.get(CHECKOUT) != str(checkout.resolve())
        or not labels.get(RUN)
        or not labels.get(OWNER)
        or (check_run_id is not None and labels.get(CHECK_RUN) != check_run_id)
    ):
        return
    if kind == "container":
        image = _docker("container", "inspect", "--format={{.Image}}", identifier)
        inherited = (
            json.loads(
                _docker("image", "inspect", "--format={{json .Config.Labels}}", image)
            )
            or {}
        )
        # Docker does not distinguish inherited labels from explicit overrides.
        if inherited.get(RUN) == labels[RUN] and inherited.get(OWNER) == labels.get(
            OWNER
        ):
            return
    if run_id is not None:
        if labels[RUN] != run_id:
            return
    elif check_run_id is None and not owner_gone(labels[OWNER]):
        return
    # Containers and networks use immutable IDs; volumes have names only. The
    # label read above is the last Docker call before rm, so a same-named volume
    # would have to be removed and made again inside that one gap. Docker has no
    # conditional remove to close it.
    _docker(
        kind,
        "rm",
        *(["--force", "--volumes"] if kind == "container" else []),
        identifier,
    )


def _still_listed(kind: str, identifier: str) -> bool:
    found = "name" if kind == "volume" else "id"
    try:
        # Filters match by prefix or substring, so compare whole lines.
        return identifier in _listed(kind, f"--filter={found}={identifier}")
    except (OSError, subprocess.SubprocessError):
        return True


def _labels(kind: str, identifier: str) -> dict[str, str]:
    field = ".Config.Labels" if kind == "container" else ".Labels"
    # Full inspect can expose credentials. Read only the labels.
    return (
        json.loads(
            _docker(kind, "inspect", "--format", "{{json " + field + "}}", identifier)
        )
        or {}
    )
