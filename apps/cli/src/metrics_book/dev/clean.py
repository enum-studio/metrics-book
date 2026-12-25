"""mb dev clean: remove what test runs left in Docker and on disk.

A test object is a container, network, volume or image labelled with
`org.metrics-book.test-checkout` (the Python test layer and the api's test
setup) or `metrics-book.api-run` (the api's per-run fixtures). Nothing else
is ever listed for removal, except on a daemon labelled
`org.metrics-book.test-host=true`, which serves tests only: there anonymous
volumes and untagged images without a digest that no container uses go too,
and over the build cache's cap so do the images `mb build` and `mb dev up`
made and labelled there, whose layers the cap cannot reach while they stand.
An object labelled `docker-stack-reaper.keep` always stays. Build cache
carries no label; it goes only over its cap, and younger than `--older-than`
hours only on such a daemon. The cache is measured again after each prune: a
clean reports the bytes that went, not the bytes it meant to remove.
"""

import fcntl
import json
import os
import re
import shutil
import subprocess
from collections.abc import Iterable, Iterator
from contextlib import ExitStack
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from metrics_book.dev import DevError
from metrics_book.dev.images import BUILT_IMAGE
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
# The build cache may hold this share of the disk Docker keeps its data on,
# between the floor and the ceiling. The ceiling is the test daemon's own
# BuildKit limit (stack/dev/test-daemon.json), which keeps two or three
# branches' base layers warm; a smaller disk gets less. Where that disk is not
# on this machine, as on Docker Desktop, the ceiling.
CACHE_SHARE_OF_DISK = 0.10
CACHE_CAP_FLOOR_BYTES = 10 * GB
CACHE_CAP_CEILING_BYTES = 50 * GB
# On a test host, cache used within the last hour stays even over the cap: a
# run between two builds is still using it. An untagged image made or last
# tagged that recently stays too. Docker keeps no time of an image losing its
# tag, so this bounds the wait for a run that starts a rebuilt image by id only
# as far as the image's own times go; Docker refuses to remove an image any
# container uses.
CACHE_MIN_IDLE_HOURS = 1.0
# A prune can free less than its records add up to: Docker keeps a record that
# another one builds on. Each round measures, then prunes younger cache.
CACHE_ROUNDS = 5
# The tags core_images and image_tag (dev/images.py) give what a checkout
# builds: metrics-book-api:mb_1a2b3c4d and shop-api:<commit>. A pulled image's
# name has a registry or no such tag.
BUILT_TAG = re.compile(
    r"metrics-book-(api|jobs):mb_[0-9a-f]{8}(-[a-z0-9_-]+)?"
    r"|[a-z0-9][a-z0-9_-]*-(api|jobs|anfra|cerbos):[0-9a-f]{40}"
)

Kind = Literal["container", "network", "volume", "image", "build_cache", "checkout"]
Reason = Literal[
    "stale",
    "owner_gone",
    "checkout_gone",
    "checkout_done",
    "checkout_abandoned",
    "anonymous",
    "dangling",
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
class CacheLeft:
    """The build cache after a clean, and what holds it, in bytes."""

    bytes: int
    # Layers an image still uses, records a build is using, records used too
    # recently to go, and idle records Docker kept.
    held_by_images: int
    in_use: int
    recent: int
    idle: int


@dataclass(frozen=True)
class Outcome:
    items: tuple[Item, ...]
    kept: tuple[Kept, ...]
    build_cache_bytes: int
    free_before: FreeDisk | None
    free_after: FreeDisk | None
    skipped: bool
    build_cache_cap_bytes: int = 0
    # None: the cache was not over its cap, or this was a dry run.
    build_cache_left: CacheLeft | None = None

    @property
    def over_cap_bytes(self) -> int:
        """What the build cache still holds over its cap after a clean."""
        left = self.build_cache_left
        return max(0, left.bytes - self.build_cache_cap_bytes) if left else 0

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
            "build_cache_cap_bytes": self.build_cache_cap_bytes,
            "build_cache_left": (
                asdict(self.build_cache_left) if self.build_cache_left else None
            ),
            "build_cache_over_cap_bytes": self.over_cap_bytes,
            "free_disk_before": asdict(self.free_before) if self.free_before else None,
            "free_disk_after": asdict(self.free_after) if self.free_after else None,
        }


@dataclass(frozen=True)
class Settings:
    older_than_hours: float
    # None: sized from the disk Docker keeps its data on (cache_cap).
    build_cache_cap_bytes: int | None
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
    """A creation time Docker reported. One it left empty or wrote in a form
    mb cannot read counts as now, so that object is too young to remove."""
    try:
        return datetime.fromisoformat(str(text))
    except ValueError:
        return datetime.now(UTC)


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


def _hold(lock: Path, stack: ExitStack | None) -> bool:
    """Whether no run holds the clone's lock. With stack, the lock is taken
    until the clean ends, so no run starts in a clone being removed, and a
    clone from the older flow, which has no lock file, gets one owned like
    the folder, since the reaper may run as root and the next run does not.
    Without stack, a dry run, the lock is only tried and nothing is made.
    O_NOFOLLOW: a link planted at the lock's path is refused, not followed."""
    flags = os.O_RDONLY | os.O_NOFOLLOW | (os.O_CREAT if stack is not None else 0)
    try:
        descriptor = os.open(lock, flags, 0o644)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if stack is not None and os.geteuid() == 0:
        folder = lock.parent.stat()
        os.fchown(descriptor, folder.st_uid, folder.st_gid)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(descriptor)
        return False
    if stack is None:
        os.close(descriptor)
    else:
        stack.callback(os.close, descriptor)
    return True


def _modified(path: Path) -> datetime | None:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime, UTC)
    except OSError:
        return None


def _older(path: Path, hours: float, now: datetime) -> bool:
    modified = _modified(path)
    return modified is not None and _hours(modified, now) >= hours


def last_activity(clone: Path) -> datetime:
    """When anything last happened in a clone. Its own folder's time changes
    only when a top-level entry does, so this also reads where git, uv and a
    test run write: .git, its index and HEAD log, .venv, and
    .metrics_book/state with each folder in it."""
    state = clone / ".metrics_book/state"
    try:
        inside = [Path(entry.path) for entry in os.scandir(state)]
    except OSError:
        inside = []
    candidates = [
        clone,
        clone / ".git",
        clone / ".git/index",
        clone / ".git/logs/HEAD",
        clone / ".venv",
        clone / ".metrics_book",
        state,
        *inside,
    ]
    return max(
        (found for path in candidates if (found := _modified(path)) is not None),
        default=datetime.now(UTC),
    )


def finished_checkouts(
    root: Path, older_than_hours: float, stack: ExitStack | None, now: datetime
) -> list[tuple[Path, Reason]]:
    """Per-commit clones under root whose run has ended, each locked on stack.

    Done: results/<sha>/<run>/summary.json is written, or the older flow's
    <sha>.check.json is older than older_than_hours. Abandoned: no results,
    nothing done in it (last_activity) for older_than_hours, and no run holds
    <sha>.lock, as a run cut off by a reboot leaves it. plan() then keeps any
    clone a container still uses."""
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
        elif (
            not legacy.exists() and _hours(last_activity(path), now) >= older_than_hours
        ):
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
    return _inspect_containers(
        _read("container", "ls", "--all", "--quiet", "--no-trunc").split()
    )


def _inspect_containers(ids: list[str]) -> list[_Container]:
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


def _in_use(clone: Path, reason: Reason, containers: list[_Container]) -> bool:
    """Whether a container still uses a clone, which then stays.

    Any clone stays while a container that is not its own test object
    bind-mounts a path in it, as a stack deployed from a clone does, or while
    one of its own running containers has an owner process that is alive. An
    abandoned clone stays while any container at all carries its label."""
    own = str(clone.resolve())
    mine = [c for c in containers if c.labels.get(CHECKOUT) == own]
    if reason == "checkout_abandoned" and mine:
        return True
    if any(
        c.running and (owner := c.labels.get(OWNER)) and not owner_gone(owner)
        for c in mine
    ):
        return True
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


def _built_images() -> list[tuple[_Labelled, list[str]]]:
    """Images mb build or mb dev up made: labelled with their own repository, and
    every tag is one a checkout's build gives. Another tool's image can have such
    a tag, and an image built on one of these inherits its label."""
    return [
        (image, tags)
        for image, tags, _ in _inspect_images(_listed("image", f"label={BUILT_IMAGE}"))
        if tags
        and all(
            BUILT_TAG.fullmatch(tag)
            and tag.rpartition(":")[0] == image.labels[BUILT_IMAGE]
            for tag in tags
        )
    ]


def _images() -> list[tuple[_Labelled, list[str]]]:
    return [
        (image, tags)
        for image, tags, _ in _inspect_images(_listed("image", f"label={CHECKOUT}"))
    ]


def _untagged_images() -> list[_Labelled]:
    """Images with neither a tag nor a digest. The classic image store lists an
    image pulled by digest alone, such as a pinned base image, as dangling, so
    the digest is checked here and such an image always stays."""
    return [
        image
        for image, tags, digests in _inspect_images(_listed("image", "dangling=true"))
        if not tags and not digests
    ]


def _inspect_images(
    ids: list[str],
) -> list[tuple[_Labelled, list[str], list[str]]]:
    # .ID, not .Id: a name Docker's own type lacks makes it read the raw JSON,
    # where an image without labels fails the whole inspect. An image without a
    # config does the same, so its labels are asked for only when it has one.
    # Its creation time is then empty, which _time reads as too young to remove.
    columns = (
        "{{json .ID}}\t{{json .RepoTags}}\t{{json .Created}}"
        "\t{{json .Metadata.LastTagTime}}"
        "\t{{with .Config}}{{json .Labels}}{{else}}null{{end}}"
        "\t{{json .RepoDigests}}"
    )
    found = []
    for identifier, tags, created, tagged, labels, digests in _rows(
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
                [str(digest) for digest in digests or []],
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


def cache_cap(settings: Settings, docker_root: Path, test_host: bool) -> int:
    """The build cache's cap: the one asked for, else on a test host a share of
    Docker's disk, else the ceiling."""
    if settings.build_cache_cap_bytes is not None:
        return settings.build_cache_cap_bytes
    if not test_host or not docker_root.is_dir():
        return CACHE_CAP_CEILING_BYTES
    share = int(free_disk(docker_root).total_bytes * CACHE_SHARE_OF_DISK)
    return min(CACHE_CAP_CEILING_BYTES, max(CACHE_CAP_FLOOR_BYTES, share))


def _over_cap(
    records: list[dict[str, str]],
    total: int,
    cap: int,
    old: float,
    floor: float,
    now: datetime,
    tried: float | None = None,
) -> tuple[float, list[dict[str, str]]]:
    """The idle time to prune from and the records that go: every record idle
    for old hours, then younger ones, longest idle first, until the cache fits
    the cap, but none idle less than floor hours. builder prune without --all
    leaves records in use or shared, so they never count, and neither do those
    idle for tried hours, which an earlier prune already left."""
    idle = sorted(
        (
            (_hours(_cache_time(record), now), record)
            for record in records
            if str(record.get("InUse")) != "true"
            and str(record.get("Shared")) != "true"
            and (tried is None or _hours(_cache_time(record), now) < tried)
        ),
        key=lambda pair: pair[0],
        reverse=True,
    )

    def left(hours: float) -> int:
        return total - sum(
            _size(str(record.get("Size") or "0B"))
            for age, record in idle
            if age >= hours
        )

    hours = old
    # Records idle equally long, as from one build, go together.
    for age in sorted({age for age, _ in idle if floor <= age < old}, reverse=True):
        if left(hours) <= cap:
            break
        hours = age
    # until= counts whole minutes: round down so the last record goes too.
    hours = max(floor, int(hours * 60) / 60)
    return hours, [record for age, record in idle if age >= hours]


def _measure(docker_root: Path, settings: Settings) -> FreeDisk | None:
    for path in (docker_root, settings.checkouts):
        if path is not None and path.is_dir():
            return free_disk(path)
    return None


def plan(
    settings: Settings, now: datetime | None = None, stack: ExitStack | None = None
) -> Outcome:
    """What a clean would remove now, without removing anything. With stack,
    each finished clone stays locked on it until it closes. Without one, as
    in a dry run, the locks are only tried and no lock file is made."""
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
        return Outcome(
            (), (), 0, measured, None, True, cache_cap(settings, docker_root, test_host)
        )
    cap = cache_cap(settings, docker_root, test_host)
    old = settings.older_than_hours
    containers = _containers()
    finished = [
        (path, why)
        for path, why in (
            finished_checkouts(settings.checkouts, old, stack, now)
            if settings.checkouts
            else []
        )
        if not _in_use(path, why, containers)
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
        # A path missing here may exist where the container was started, such
        # as a devcontainer's, so a running one goes only once its owner has.
        if why in ("stale", "checkout_gone") and container.running:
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
    # `rm --volumes` takes a removed container's anonymous volumes with it, unless
    # one of its volumes is kept (_remove).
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
    # On a test host, untagged images no container uses: what rebuilds left. An
    # untagged image is never the newest of its kind, which a live checkout's
    # own mb check keeps, so its checkout label does not keep it.
    if test_host:
        listed = {item.id for item in items if item.kind == "image"}
        for image in _untagged_images():
            if (
                KEEP in image.labels
                or image.id in used_images | listed
                or _hours(image.created, now) < CACHE_MIN_IDLE_HOURS
            ):
                continue
            items.append(
                Item(
                    "image",
                    image.id,
                    image.id,
                    images_bytes.get(image.id, 0),
                    _hours(image.created, now),
                    "dangling",
                )
            )
    # An image's layers are cache no prune can take, so over the cap on a test
    # host the images checkouts built go first. Their layers stay as cache, and
    # the longest unused of it goes next; a later build makes the image again.
    if test_host and cache_total > cap:
        listed = {item.id for item in items if item.kind == "image"}
        for image, tags in _built_images():
            if (
                KEEP in image.labels
                or image.id in used_images | listed
                or _hours(image.created, now) < old
            ):
                continue
            items.append(
                Item(
                    "image",
                    image.id,
                    ",".join(tags),
                    images_bytes.get(image.id, 0),
                    _hours(image.created, now),
                    "over_cap",
                )
            )
    if cache_total > cap:
        floor = _cache_floor(settings, test_host)
        hours, idle = _over_cap(records, cache_total, cap, old, floor, now)
        if idle:
            items.append(
                Item(
                    "build_cache",
                    f"until={_until(hours)}",
                    f"{len(idle)} cache records unused for {_until(hours)}",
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
                _hours(last_activity(path), now),
                why,
            )
        )
    return Outcome(tuple(items), (), cache_total, measured, None, False, cap)


def _cache_floor(settings: Settings, test_host: bool) -> float:
    """The idle hours below which build cache stays even over the cap."""
    old = settings.older_than_hours
    return min(old, CACHE_MIN_IDLE_HOURS) if test_host else old


def _cache_time(record: dict[str, str]) -> datetime:
    """When a build cache record was last used. The df listing prints Go's
    time format, 2026-12-01 20:50:01.45 +0000 UTC; a time it leaves out or
    writes otherwise counts as now, so that record counts as busy."""
    text = record.get("LastUsedAt") or record.get("CreatedAt") or ""
    try:
        date, clock, offset = text.split()[:3]
        return datetime.strptime(
            f"{date} {clock.split('.')[0]} {offset}", "%Y-%m-%d %H:%M:%S %z"
        )
    except ValueError:
        return datetime.now(UTC)


def _until(hours: float) -> str:
    return f"{max(1, round(hours * 60))}m"


def _keeps_a_volume(container: str) -> bool:
    kept = set(_listed("volume", f"label={KEEP}"))
    return any(each.volumes & kept for each in _inspect_containers([container]))


def _remove_image(item: Item) -> bool:
    """Remove the image by the names it was listed with, unless a build has given
    a name to another image, or this image a name, since the listing."""
    tags = [tag for tag in item.name.split(",") if tag and tag != item.id]
    if not tags:
        if any(found for _, found, _ in _inspect_images([item.id])):
            return False
        _docker("image", "rm", item.id)
        return True
    same = [
        tag
        for tag in tags
        if any(image.id == item.id for image, _, _ in _inspect_images([tag]))
    ]
    if same:
        _docker("image", "rm", *same)
    return bool(same)


def _remove(item: Item) -> bool:
    """Whether the item went; False when it is no longer what was listed."""
    if item.kind == "container":
        # --volumes asks no label, so a kept volume keeps the others with it.
        volumes = [] if _keeps_a_volume(item.id) else ["--volumes"]
        _docker("container", "rm", "--force", *volumes, item.id)
    elif item.kind == "network":
        _docker("network", "rm", item.id)
    elif item.kind == "volume":
        # Volumes have names, not ids: a same-named volume made since the
        # listing would go too. Docker has no conditional remove.
        _docker("volume", "rm", item.id)
    elif item.kind == "image":
        return _remove_image(item)
    elif item.kind == "build_cache":
        _docker("builder", "prune", "--force", f"--filter={item.id}")
    else:
        clone = Path(item.id)
        shutil.rmtree(clone)
        # Its lock file goes too; the clean still holds the lock it opened.
        (clone.parent / f"{clone.name}.lock").unlink(missing_ok=True)
    return True


def clean(settings: Settings, *, dry_run: bool) -> Outcome:
    """Remove what plan() lists, in dependency order, and report what stayed.

    A removal that fails stays in `kept` with Docker's or the file system's
    error; the rest go on. A dry run makes no lock file and holds no lock:
    it only tries each clone's existing lock for an instant."""
    if dry_run:
        return plan(settings)
    with ExitStack() as stack:
        planned = plan(settings, stack=stack)
        if planned.skipped:
            return planned
        return _apply(planned, settings)


def _left(
    records: list[dict[str, str]], total: int, floor: float, now: datetime
) -> CacheLeft:
    held = {"images": 0, "in_use": 0, "recent": 0, "idle": 0}
    for record in records:
        if str(record.get("InUse")) == "true":
            why = "in_use"
        elif str(record.get("Shared")) == "true":
            why = "images"
        elif _hours(_cache_time(record), now) < floor:
            why = "recent"
        else:
            why = "idle"
        held[why] += _size(str(record.get("Size") or "0B"))
    return CacheLeft(
        total, held["images"], held["in_use"], held["recent"], held["idle"]
    )


def _trim_cache(
    settings: Settings, cap: int
) -> tuple[list[Item], list[Kept], CacheLeft]:
    """Prune the build cache until it measures at most cap, and say what is
    left. Removed images have just handed their layers to the cache, so what
    may go is read again here, and again after every prune."""
    _, test_host = _daemon()
    old, floor = settings.older_than_hours, _cache_floor(settings, test_host)
    removed: list[Item] = []
    kept: list[Kept] = []
    tried: float | None = None
    now = datetime.now(UTC)
    _, _, records, total = _usage()
    for _ in range(CACHE_ROUNDS):
        if total <= cap:
            break
        hours, idle = _over_cap(records, total, cap, old, floor, now, tried)
        if not idle:
            break
        tried = hours
        name = f"{len(idle)} cache records unused for {_until(hours)}"
        item = Item("build_cache", f"until={_until(hours)}", name, 0, None, "over_cap")
        before = total
        try:
            _remove(item)
        except (OSError, subprocess.SubprocessError) as error:
            message = str(getattr(error, "stderr", None) or error).strip()
            kept.append(Kept(item.kind, item.id, item.name, message))
        now = datetime.now(UTC)
        _, _, records, total = _usage()
        if total < before:
            removed.append(replace(item, bytes=before - total))
        if kept:
            break
    return removed, kept, _left(records, total, floor, now)


def _apply(planned: Outcome, settings: Settings) -> Outcome:
    removed: list[Item] = []
    kept: list[Kept] = []
    for item in planned.items:
        if item.kind == "build_cache":
            continue
        try:
            if not _remove(item):
                continue
        except subprocess.CalledProcessError as error:
            message = str(error.stderr or error).strip()
            # Another cleanup, or the container's own --rm, got there first.
            if "No such" not in message:
                kept.append(Kept(item.kind, item.id, item.name, message))
                continue
        except (DevError, OSError, subprocess.SubprocessError) as error:
            kept.append(Kept(item.kind, item.id, item.name, str(error)))
            continue
        removed.append(item)
    left = None
    if planned.build_cache_bytes > planned.build_cache_cap_bytes:
        pruned, refused, left = _trim_cache(settings, planned.build_cache_cap_bytes)
        removed.extend(pruned)
        kept.extend(refused)
    before = planned.free_before
    return Outcome(
        tuple(removed),
        tuple(kept),
        planned.build_cache_bytes,
        before,
        free_disk(Path(before.path)) if before else None,
        False,
        planned.build_cache_cap_bytes,
        left,
    )
