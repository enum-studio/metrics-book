"""mb dev clean: remove what test runs left in Docker and on disk.

A test object is a container, network, volume or image labelled with
`org.metrics-book.test-checkout` (the Python test layer and the api's test
setup) or `metrics-book.api-run` (the api's per-run fixtures). Nothing else
is ever listed for removal, except anonymous volumes no container uses on a
daemon labelled `org.metrics-book.test-host=true`, which serves tests only.
"""

import fcntl
import json
import os
import re
import shutil
import subprocess
from collections.abc import Iterable, Iterator
from contextlib import ExitStack
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from metrics_book.dev import DevError
from metrics_book.dev.test_resources import CHECKOUT, OWNER, owner_gone

API_RUN = "metrics-book.api-run"
KEEP = "docker-stack-reaper.keep"
TEST_HOST = "org.metrics-book.test-host"
ANONYMOUS = "com.docker.volume.anonymous"
OWNED = (CHECKOUT, API_RUN)
COMMIT = re.compile(r"[0-9a-f]{40}")
DOCKER_TIMEOUT_SECONDS = 600.0
BATCH = 200
GB = 1000**3
# Docker prints sizes in decimal units (go-units HumanSize).
UNITS = {"B": 1, "kB": 1000, "KB": 1000, "MB": 1000**2, "GB": GB, "TB": 1000**4}

Kind = Literal["container", "network", "volume", "image", "build_cache", "checkout"]
Reason = Literal[
    "stale",
    "owner_gone",
    "checkout_gone",
    "checkout_done",
    "checkout_abandoned",
    "anonymous",
    "over_cap",
]


@dataclass(frozen=True)
class Item:
    kind: Kind
    id: str
    name: str
    bytes: int
    age_hours: float | None
    reason: Reason


@dataclass(frozen=True)
class Kept:
    kind: Kind
    id: str
    name: str
    error: str


@dataclass(frozen=True)
class FreeDisk:
    path: str
    total_bytes: int
    free_bytes: int
    free_percent: float


@dataclass(frozen=True)
class Outcome:
    items: tuple[Item, ...]
    kept: tuple[Kept, ...]
    build_cache_bytes: int
    free_before: FreeDisk | None
    free_after: FreeDisk | None
    skipped: bool

    def document(self, *, dry_run: bool) -> dict[str, object]:
        by_kind: dict[str, dict[str, int]] = {}
        for item in self.items:
            total = by_kind.setdefault(item.kind, {"count": 0, "bytes": 0})
            total["count"] += 1
            total["bytes"] += item.bytes
        return {
            "dry_run": dry_run,
            "skipped": self.skipped,
            "would_remove" if dry_run else "removed": [
                asdict(item) for item in self.items
            ],
            "kept": [asdict(each) for each in self.kept],
            "totals": {
                "count": len(self.items),
                "bytes": sum(item.bytes for item in self.items),
                "by_kind": by_kind,
            },
            "build_cache_bytes": self.build_cache_bytes,
            "free_disk_before": asdict(self.free_before) if self.free_before else None,
            "free_disk_after": asdict(self.free_after) if self.free_after else None,
        }


@dataclass(frozen=True)
class Settings:
    older_than_hours: float
    build_cache_cap_bytes: int
    checkouts: Path | None = None
    if_free_below_percent: float | None = None


@dataclass(frozen=True)
class _Container:
    id: str
    name: str
    running: bool
    created: datetime
    image: str
    labels: dict[str, str]
    volumes: frozenset[str]
    networks: frozenset[str]
    binds: frozenset[str]


@dataclass(frozen=True)
class _Labelled:
    id: str
    name: str
    created: datetime
    labels: dict[str, str]


def _docker(*arguments: str) -> str:
    return subprocess.run(
        ["docker", *arguments],
        check=True,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        timeout=DOCKER_TIMEOUT_SECONDS,
    ).stdout


def _read(*arguments: str) -> str:
    """A Docker read the plan depends on: a failure stops the command."""
    try:
        return _docker(*arguments)
    except (OSError, subprocess.SubprocessError) as error:
        detail = getattr(error, "stderr", None) or str(error)
        raise DevError(
            f"docker {' '.join(arguments[:2])} failed: {str(detail).strip()}",
            field="docker",
            suggestion="Start Docker, check `docker info` works, then retry",
        ) from error


def _inspect(*arguments: str) -> str:
    """docker inspect of several objects. One that went since it was listed,
    such as a --rm container ending, is left out rather than failing the rest."""
    try:
        return _docker(*arguments)
    except (OSError, subprocess.SubprocessError) as error:
        stderr = getattr(error, "stderr", None)
        lines = [line for line in str(stderr or "").splitlines() if line]
        if isinstance(error, subprocess.CalledProcessError) and all(
            "No such" in line for line in lines or ["failed"]
        ):
            return str(error.stdout or "")
        raise DevError(
            f"docker {' '.join(arguments[:2])} failed: {str(stderr or error).strip()}",
            field="docker",
            suggestion="Start Docker, check `docker info` works, then retry",
        ) from error


def _rows(arguments: list[str], ids: Iterable[str]) -> Iterator[list[Any]]:
    """Inspect ids in batches; every column of the format is a JSON value,
    decoded as Docker wrote it."""
    listed = list(dict.fromkeys(ids))
    for start in range(0, len(listed), BATCH):
        output = _inspect(*arguments, *listed[start : start + BATCH])
        for line in output.split("\n"):
            if line.strip():
                yield [json.loads(column) for column in line.split("\t")]


def _time(text: object) -> datetime:
    if not isinstance(text, str):
        raise DevError(f"Docker reported a creation time that is not text: {text!r}")
    return datetime.fromisoformat(text)


def _size(text: str) -> int:
    """'1.71GB', '1e+03MB' or '0B' to bytes. Sizes only feed the report, so a
    size Docker did not measure (N/A, -1B) counts as 0 rather than stopping
    the clean."""
    match = re.fullmatch(r"(-?[0-9.]+(?:e[+-]?[0-9]+)?)([kKMGT]?B)", text.split(" ")[0])
    if match is None:
        return 0
    return max(0, round(float(match[1]) * UNITS[match[2]]))


def _labels(value: object) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    return {str(key): str(each) for key, each in value.items()}


def _hours(created: datetime, now: datetime) -> float:
    return round((now - created).total_seconds() / 3600, 2)


def _owned(labels: dict[str, str]) -> bool:
    return any(labels.get(key) for key in OWNED)


def _checkout_gone(labels: dict[str, str]) -> bool:
    """Only a path that provably does not exist: one the reaper may not read,
    such as another user's home, still counts as there."""
    checkout = Path(labels.get(CHECKOUT) or ".")
    if not checkout.is_absolute():
        return False
    try:
        os.stat(checkout)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        return False
    return False


def free_disk(path: Path) -> FreeDisk:
    usage = shutil.disk_usage(path)
    return FreeDisk(
        str(path),
        usage.total,
        usage.free,
        round(usage.free * 100 / usage.total, 1) if usage.total else 0.0,
    )


def _hold(lock: Path, stack: ExitStack) -> bool:
    """Take the clone's lock until the clean ends, so no run starts in a clone
    being removed; False when a run holds it. A clone from the older flow has
    no lock file yet: the reaper makes it, owned like the folder, since it
    may run as root and the run that next opens it does not."""
    descriptor = os.open(lock, os.O_RDONLY | os.O_CREAT, 0o644)
    folder = lock.parent.stat()
    if os.geteuid() == 0:
        os.fchown(descriptor, folder.st_uid, folder.st_gid)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(descriptor)
        return False
    stack.callback(os.close, descriptor)
    return True


def _older(path: Path, hours: float, now: datetime) -> bool:
    modified = datetime.fromtimestamp(path.stat().st_mtime, UTC)
    return _hours(modified, now) >= hours


def finished_checkouts(
    root: Path, older_than_hours: float, stack: ExitStack, now: datetime
) -> list[tuple[Path, Reason]]:
    """Per-commit clones under root whose run has ended, each locked on stack.

    Done: results/<sha>/<run>/summary.json is written, or the older flow's
    <sha>.check.json is older than older_than_hours. Abandoned: no results,
    untouched for older_than_hours, and no run holds <sha>.lock, as a run cut
    off by a reboot leaves it."""
    finished: list[tuple[Path, Reason]] = []
    for path in sorted(root.iterdir()):
        if not (COMMIT.fullmatch(path.name) and path.is_dir()):
            continue
        legacy = root / f"{path.name}.check.json"
        reason: Reason | None = None
        if any((root / "results" / path.name).glob("*/summary.json")) or (
            legacy.is_file() and _older(legacy, older_than_hours, now)
        ):
            reason = "checkout_done"
        elif not legacy.exists() and _older(path, older_than_hours, now):
            reason = "checkout_abandoned"
        if reason and _hold(root / f"{path.name}.lock", stack):
            finished.append((path, reason))
    return finished


def _tree_bytes(path: Path) -> int:
    """The bytes a clone holds on disk. An estimate for the report: a folder
    another uid made unreadable counts as empty rather than stopping the clean."""
    total = 0
    for directory, folders, files in os.walk(path):
        for name in (*folders, *files):
            try:
                total += os.lstat(os.path.join(directory, name)).st_blocks * 512
            except OSError:
                continue
    return total


def _containers() -> list[_Container]:
    ids = _read("container", "ls", "--all", "--quiet", "--no-trunc").split()
    columns = (
        "{{json .Id}}\t{{json .Name}}\t{{json .State.Running}}\t{{json .Created}}"
        "\t{{json .Image}}\t{{json .Config.Labels}}\t{{json .Mounts}}"
        "\t{{json .NetworkSettings.Networks}}"
    )
    found = []
    for row in _rows(["container", "inspect", f"--format={columns}"], ids):
        identifier, name, running, created, image, labels, mounts, networks = row
        found.append(
            _Container(
                str(identifier),
                str(name).lstrip("/"),
                running is True,
                _time(created),
                str(image),
                _labels(labels),
                frozenset(
                    str(mount["Name"])
                    for mount in mounts or []
                    if isinstance(mount, dict) and mount.get("Type") == "volume"
                ),
                frozenset(
                    str(network["NetworkID"])
                    for network in (networks or {}).values()
                    if isinstance(network, dict) and network.get("NetworkID")
                ),
                frozenset(
                    str(mount["Source"])
                    for mount in mounts or []
                    if isinstance(mount, dict) and mount.get("Type") == "bind"
                ),
            )
        )
    return found


def _mounted_elsewhere(clone: Path, containers: list[_Container]) -> bool:
    """Whether a container that is not the clone's own test object bind-mounts
    a path in it: a stack deployed from a clone, such as a demo, keeps it."""
    own = str(clone.resolve())
    return any(
        source == own or source.startswith(own + "/")
        for container in containers
        if container.labels.get(CHECKOUT) != own
        for source in container.binds
    )


def _listed(kind: str, *filters: str) -> list[str]:
    names = []
    for each in filters:
        names.extend(
            _read(
                kind,
                "ls",
                "--quiet",
                *(["--no-trunc"] if kind != "volume" else []),
                f"--filter={each}",
            ).split()
        )
    return list(dict.fromkeys(names))


def _networks() -> list[_Labelled]:
    ids = _listed("network", *(f"label={key}" for key in OWNED))
    columns = "{{json .Id}}\t{{json .Name}}\t{{json .Created}}\t{{json .Labels}}"
    return [
        _Labelled(str(i), str(n), _time(c), _labels(labels))
        for i, n, c, labels in _rows(["network", "inspect", f"--format={columns}"], ids)
    ]


def _volumes(test_host: bool) -> list[_Labelled]:
    filters = [f"label={key}" for key in OWNED]
    if test_host:
        filters.append(f"label={ANONYMOUS}")
    names = _listed("volume", *filters)
    columns = "{{json .Name}}\t{{json .CreatedAt}}\t{{json .Labels}}"
    return [
        _Labelled(str(n), str(n), _time(c), _labels(labels))
        for n, c, labels in _rows(["volume", "inspect", f"--format={columns}"], names)
    ]


def _images() -> list[tuple[_Labelled, list[str]]]:
    ids = _listed("image", f"label={CHECKOUT}")
    columns = (
        "{{json .Id}}\t{{json .RepoTags}}\t{{json .Created}}"
        "\t{{json .Metadata.LastTagTime}}\t{{json .Config.Labels}}"
    )
    found = []
    for identifier, tags, created, tagged, labels in _rows(
        ["image", "inspect", f"--format={columns}"], ids
    ):
        names = [str(tag) for tag in tags or []]
        # A cached build keeps an old Created time; the tag time is when this
        # host last made it. The zero time means the daemon never recorded one.
        times = [_time(created)]
        if isinstance(tagged, str) and not tagged.startswith("0001-"):
            times.append(_time(tagged))
        found.append(
            (
                _Labelled(
                    str(identifier),
                    names[0] if names else str(identifier),
                    max(times),
                    _labels(labels),
                ),
                names,
            )
        )
    return found


def _usage() -> tuple[dict[str, int], dict[str, int], list[dict[str, str]], int]:
    """Docker's own sizes: unique image bytes, volume bytes, the build cache
    records and its total."""
    verbose = json.loads(_read("system", "df", "--verbose", "--format={{json .}}"))
    images = {
        str(row["ID"]): _size(str(row.get("UniqueSize") or row.get("Size") or "0B"))
        for row in verbose.get("Images") or []
    }
    volumes = {
        str(row["Name"]): _size(str(row.get("Size") or "N/A"))
        for row in verbose.get("Volumes") or []
    }
    records = verbose.get("BuildCache") or []
    total = 0
    for line in _read("system", "df", "--format={{json .}}").split("\n"):
        if line.strip():
            row = json.loads(line)
            if row.get("Type") == "Build Cache":
                total = _size(str(row["Size"]))
    return images, volumes, records, total


def _daemon() -> tuple[Path, bool]:
    root, labels = (
        json.loads(column)
        for column in _read(
            "info", "--format={{json .DockerRootDir}}\t{{json .Labels}}"
        )
        .strip()
        .split("\t")
    )
    return Path(str(root)), f"{TEST_HOST}=true" in (labels or [])


def _measure(docker_root: Path, settings: Settings) -> FreeDisk | None:
    for path in (docker_root, settings.checkouts):
        if path is not None and path.is_dir():
            return free_disk(path)
    return None


def plan(
    settings: Settings, now: datetime | None = None, stack: ExitStack | None = None
) -> Outcome:
    """What a clean would remove now, without removing anything. Each finished
    clone stays locked on stack until it closes; without one, until plan ends."""
    if stack is None:
        with ExitStack() as own:
            return plan(settings, now, own)
    now = now or datetime.now(UTC)
    docker_root, test_host = _daemon()
    measured = _measure(docker_root, settings)
    threshold = settings.if_free_below_percent
    if threshold is not None and measured is None:
        raise DevError(
            "--if-free-below needs the free disk, and neither Docker's data "
            f"folder {docker_root} nor --checkouts is on this machine",
            field="if_free_below",
            suggestion="Pass --checkouts on the disk Docker uses, or leave out "
            "--if-free-below to clean whatever the free disk",
        )
    if (
        measured is not None
        and threshold is not None
        and measured.free_percent >= threshold
    ):
        return Outcome((), (), 0, measured, None, True)
    old = settings.older_than_hours
    containers = _containers()
    finished = [
        (path, why)
        for path, why in (
            finished_checkouts(settings.checkouts, old, stack, now)
            if settings.checkouts
            else []
        )
        if not _mounted_elsewhere(path, containers)
    ]
    done = {str(path.resolve()) for path, _ in finished}
    images_bytes, volumes_bytes, records, cache_total = _usage()
    items: list[Item] = []

    def reason(labels: dict[str, str], created: datetime) -> Reason | None:
        if KEEP in labels:
            return None
        if labels.get(CHECKOUT) in done:
            return "checkout_done"
        if not _owned(labels) or _hours(created, now) < old:
            return None
        return "checkout_gone" if _checkout_gone(labels) else "stale"

    removed_containers: set[str] = set()
    for container in containers:
        why = reason(container.labels, container.created)
        if why == "stale" and container.running:
            owner = container.labels.get(OWNER)
            why = "owner_gone" if owner and owner_gone(owner) else None
        if why is None:
            continue
        removed_containers.add(container.id)
        items.append(
            Item(
                "container",
                container.id,
                container.name,
                0,
                _hours(container.created, now),
                why,
            )
        )
    remaining = [c for c in containers if c.id not in removed_containers]
    # `rm --volumes` takes a removed container's anonymous volumes with it.
    taken = {
        volume for c in containers if c.id in removed_containers for volume in c.volumes
    }
    attached = {network for c in remaining for network in c.networks}
    for network in _networks():
        why = reason(network.labels, network.created)
        if why is not None and network.id not in attached:
            items.append(
                Item(
                    "network",
                    network.id,
                    network.name,
                    0,
                    _hours(network.created, now),
                    why,
                )
            )
    mounted = {volume for c in remaining for volume in c.volumes}
    for volume in _volumes(test_host):
        if volume.name in mounted or (
            volume.name in taken and ANONYMOUS in volume.labels
        ):
            continue
        why = reason(volume.labels, volume.created)
        if (
            why is None
            and test_host
            and ANONYMOUS in volume.labels
            and KEEP not in volume.labels
            and _hours(volume.created, now) >= old
        ):
            why = "anonymous"
        if why is not None:
            items.append(
                Item(
                    "volume",
                    volume.name,
                    volume.name,
                    volumes_bytes.get(volume.name, 0),
                    _hours(volume.created, now),
                    why,
                )
            )
    used_images = {c.image for c in remaining}
    for image, tags in _images():
        why = reason(image.labels, image.created)
        # An image whose checkout still exists belongs to that checkout's own
        # mb check, which keeps only the newest per kind.
        if why == "stale":
            why = None
        if why is not None and image.id not in used_images:
            items.append(
                Item(
                    "image",
                    image.id,
                    ",".join(tags) or image.id,
                    images_bytes.get(image.id, 0),
                    _hours(image.created, now),
                    why,
                )
            )
    if cache_total > settings.build_cache_cap_bytes:
        idle = [
            record
            for record in records
            # builder prune without --all leaves shared records alone.
            if str(record.get("InUse")) != "true"
            and str(record.get("Shared")) != "true"
            and _hours(_cache_time(record), now) >= old
        ]
        items.append(
            Item(
                "build_cache",
                f"until={_until(old)}",
                f"{len(idle)} cache records unused for {_until(old)}",
                sum(_size(str(record.get("Size") or "0B")) for record in idle),
                None,
                "over_cap",
            )
        )
    for path, why in finished:
        items.append(
            Item(
                "checkout",
                str(path),
                path.name,
                _tree_bytes(path),
                _hours(datetime.fromtimestamp(path.stat().st_mtime, UTC), now),
                why,
            )
        )
    return Outcome(tuple(items), (), cache_total, measured, None, False)


def _cache_time(record: dict[str, str]) -> datetime:
    text = record.get("LastUsedAt") or record.get("CreatedAt") or ""
    # The df listing prints Go's time format: 2026-12-01 20:50:01.45 +0000 UTC.
    date, clock, offset = text.split()[:3]
    return datetime.strptime(
        f"{date} {clock.split('.')[0]} {offset}", "%Y-%m-%d %H:%M:%S %z"
    )


def _until(hours: float) -> str:
    return f"{max(1, round(hours * 60))}m"


def _remove(item: Item) -> None:
    if item.kind == "container":
        _docker("container", "rm", "--force", "--volumes", item.id)
    elif item.kind == "network":
        _docker("network", "rm", item.id)
    elif item.kind == "volume":
        # Volumes have names, not ids: a same-named volume made since the
        # listing would go too. Docker has no conditional remove.
        _docker("volume", "rm", item.id)
    elif item.kind == "image":
        tags = [tag for tag in item.name.split(",") if tag and tag != item.id]
        _docker("image", "rm", *(tags or [item.id]))
    elif item.kind == "build_cache":
        _docker("builder", "prune", "--force", f"--filter={item.id}")
    else:
        shutil.rmtree(item.id)


def clean(settings: Settings, *, dry_run: bool) -> Outcome:
    """Remove what plan() lists, in dependency order, and report what stayed.

    A removal that fails stays in `kept` with Docker's or the file system's
    error; the rest go on."""
    with ExitStack() as stack:
        planned = plan(settings, stack=stack)
        if dry_run or planned.skipped:
            return planned
        return _apply(planned)


def _apply(planned: Outcome) -> Outcome:
    removed: list[Item] = []
    kept: list[Kept] = []
    for item in planned.items:
        try:
            _remove(item)
        except subprocess.CalledProcessError as error:
            message = str(error.stderr or error).strip()
            # Another cleanup, or the container's own --rm, got there first.
            if "No such" not in message:
                kept.append(Kept(item.kind, item.id, item.name, message))
                continue
        except (OSError, subprocess.SubprocessError) as error:
            kept.append(Kept(item.kind, item.id, item.name, str(error)))
            continue
        removed.append(item)
    before = planned.free_before
    return Outcome(
        tuple(removed),
        tuple(kept),
        planned.build_cache_bytes,
        before,
        free_disk(Path(before.path)) if before else None,
        False,
    )
