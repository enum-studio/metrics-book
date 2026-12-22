"""mb dev clean removes only test objects, finished clones and idle build cache.

A test host's daemon may serve a public demo beside the tests, and a
developer's Docker serves every project on the machine, so what the reaper
must never touch is proved here: unlabelled objects, kept objects, pulled
base images, young objects and running stacks. Docker is a fake that answers
the reaper's exact commands, so this runs without an engine."""

import fcntl
import json
import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev import clean
from metrics_book.dev.images import BUILT_IMAGE, CoreImages, core_build_commands
from metrics_book.dev.test_resources import CHECKOUT, OWNER, RUN

NOW = datetime.now(UTC)
OLD = (NOW - timedelta(hours=30)).isoformat()
YOUNG = (NOW - timedelta(hours=1)).isoformat()
ANFRA_PIN = "ghcr.io/example/anfra@sha256:" + "a" * 64


def labels(checkout: Path, **extra: str) -> dict[str, str]:
    return {CHECKOUT: str(checkout), RUN: "run", OWNER: "1"} | extra


class FakeDocker:
    """The daemon's objects as dicts; removals delete from them."""

    def __init__(self, root: Path, *, test_host: bool = False) -> None:
        self.root = root
        self.test_host = test_host
        self.containers: dict[str, dict[str, Any]] = {}
        self.networks: dict[str, dict[str, Any]] = {}
        self.volumes: dict[str, dict[str, Any]] = {}
        self.images: dict[str, dict[str, Any]] = {}
        self.cache = "10GB"
        self.cache_records: list[dict[str, str]] = []
        self.calls: list[tuple[str, ...]] = []
        self.refuse: set[str] = set()
        # Cache records' names: those a prune leaves although they are idle,
        # and those an image's removal hands from the image to the cache.
        self.stuck: set[str] = set()
        self.layers: dict[str, set[str]] = {}
        # Listed by ls, gone by the time inspect asks, as a --rm container.
        self.vanished: set[str] = set()

    def container(self, name: str, image: str, created: str, **fields: object) -> None:
        self.containers[name] = {
            "Id": name,
            "Name": "/" + name,
            "Running": False,
            "Created": created,
            "Image": image,
            "Labels": {},
            "Mounts": [],
            "Networks": {},
        } | fields

    def __call__(self, *arguments: str) -> str:
        self.calls.append(arguments)
        kind, verb, *rest = arguments
        if kind == "info":
            host = [f"{clean.TEST_HOST}=true"] if self.test_host else []
            return f"{json.dumps(str(self.root))}\t{json.dumps(host)}\n"
        if kind == "system":
            return self.df(verbose="--verbose" in rest)
        if verb == "rm" or (kind == "builder" and verb == "prune"):
            return self.remove(kind, rest)
        store = {
            "container": self.containers,
            "network": self.networks,
            "volume": self.volumes,
            "image": self.images,
        }[kind]
        if verb == "ls" and "--filter=dangling=true" in rest:
            # As the classic image store: an image pulled by digest alone has
            # no tag and is listed too.
            return "\n".join(
                key for key, value in store.items() if not value["RepoTags"]
            )
        if verb == "ls":
            wanted = [a.removeprefix("--filter=label=") for a in rest if "label=" in a]
            if not wanted:
                return "\n".join([*store, *self.vanished]) + "\n"
            return "\n".join(
                key
                for key, value in store.items()
                if any(label in value["Labels"] for label in wanted)
            )
        assert verb == "inspect"
        names = [self.named(name) if kind == "image" else name for name in rest[1:]]
        found = "".join(
            self.inspect(kind, store[name])
            for name in names
            if name not in self.vanished
        )
        gone = [name for name in names if name in self.vanished]
        if gone:
            raise subprocess.CalledProcessError(
                1,
                ["docker", kind, "inspect"],
                output=found,
                stderr="".join(f"Error: No such object: {name}\n" for name in gone),
            )
        return found

    def named(self, name: str) -> str:
        """The id of the image a tag points to, as docker resolves it."""
        for key, value in self.images.items():
            if name in value["RepoTags"]:
                return key
        if name not in self.images:
            self.vanished.add(name)
        return name

    def inspect(self, kind: str, value: dict[str, Any]) -> str:
        columns = {
            "container": [
                "Id",
                "Name",
                "Running",
                "Created",
                "Image",
                "Labels",
                "Mounts",
                "Networks",
            ],
            "network": ["Id", "Name", "Created", "Labels"],
            "volume": ["Name", "Created", "Labels"],
            "image": [
                "Id",
                "RepoTags",
                "Created",
                "LastTagTime",
                "Labels",
                "RepoDigests",
            ],
        }[kind]
        return "\t".join(json.dumps(value.get(column)) for column in columns) + "\n"

    def df(self, *, verbose: bool) -> str:
        if not verbose:
            return json.dumps({"Type": "Build Cache", "Size": self.cache}) + "\n"
        return json.dumps(
            {
                "Images": [{"ID": key, "UniqueSize": "2GB"} for key in self.images],
                "Volumes": [{"Name": key, "Size": "1.5MB"} for key in self.volumes],
                "BuildCache": self.cache_records,
            }
        )

    def remove(self, kind: str, rest: list[str]) -> str:
        target = rest[-1]
        if target in self.refuse:
            raise subprocess.CalledProcessError(
                1, ["docker", kind, "rm"], stderr=f"{target} is in use"
            )
        if kind == "image":
            for key, value in list(self.images.items()):
                if key == target or target in value["RepoTags"]:
                    del self.images[key]
                    for record in self.cache_records:
                        if record.get("ID") in self.layers.get(key, set()):
                            record["Shared"] = "false"
        elif kind == "builder":
            self.prune(float(target.removeprefix("--filter=until=").rstrip("m")))
        else:
            del {
                "container": self.containers,
                "network": self.networks,
                "volume": self.volumes,
            }[kind][target]
        return ""

    def prune(self, minutes: float) -> None:
        """As builder prune without --all: in-use, shared and stuck stay."""
        gone = [
            record
            for record in self.cache_records
            if record["InUse"] == "false"
            and record.get("Shared") != "true"
            and record.get("ID") not in self.stuck
            and clean._hours(clean._cache_time(record), NOW) * 60 >= minutes - 1
        ]
        self.cache_records = [r for r in self.cache_records if r not in gone]
        left = clean._size(self.cache) - sum(clean._size(r["Size"]) for r in gone)
        self.cache = f"{left / clean.GB:g}GB"

    def built(self, tag: str, created: str = OLD, **label: str) -> None:
        self.images[tag] = {
            "Id": tag,
            "RepoTags": [tag],
            "RepoDigests": [tag.split(":")[0] + "@sha256:" + "b" * 64],
            "Created": created,
            "LastTagTime": created,
            "Labels": {BUILT_IMAGE: tag.rpartition(":")[0]} | label,
        }


@pytest.fixture
def docker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FakeDocker:
    fake = FakeDocker(tmp_path / "docker-root")
    fake.root.mkdir()
    monkeypatch.setattr(clean, "_docker", fake)
    monkeypatch.setattr(clean, "owner_gone", lambda owner: owner == "gone")
    return fake


def settings(**overrides: Any) -> clean.Settings:
    return clean.Settings(
        **({"older_than_hours": 6, "build_cache_cap_bytes": 50 * clean.GB} | overrides)
    )


def planned(docker: FakeDocker, **overrides: Any) -> dict[str, str]:
    return {item.id: item.reason for item in clean.plan(settings(**overrides)).items}


def test_only_old_labelled_objects_nothing_uses_are_listed(
    docker: FakeDocker, tmp_path: Path
) -> None:
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    gone = tmp_path / "deleted-clone"
    docker.container("stopped", "img-old", OLD, Labels=labels(checkout))
    docker.container("young", "img-old", YOUNG, Labels=labels(checkout))
    docker.container("demo", "demo-api", OLD, Running=True, Labels={})
    docker.container(
        "kept", "img-old", OLD, Labels=labels(checkout, **{clean.KEEP: "true"})
    )
    docker.container("live-run", "img-old", OLD, Running=True, Labels=labels(checkout))
    docker.networks["net-old"] = {
        "Id": "net-old",
        "Name": "mb_runner_test_net",
        "Created": OLD,
        "Labels": labels(checkout),
    }
    docker.networks["demo-net"] = {
        "Id": "demo-net",
        "Name": "demo_default",
        "Created": OLD,
        "Labels": {},
    }
    docker.volumes["vol-old"] = {
        "Name": "vol-old",
        "Created": OLD,
        "Labels": {clean.API_RUN: "run"},
    }
    docker.volumes["demo-data"] = {"Name": "demo-data", "Created": OLD, "Labels": {}}
    docker.images["img-orphan"] = {
        "Id": "img-orphan",
        "RepoTags": ["metrics-book-test-x-api:1"],
        "Created": OLD,
        "LastTagTime": OLD,
        "Labels": {CHECKOUT: str(gone)},
    }
    docker.images["img-old"] = {
        "Id": "img-old",
        "RepoTags": ["metrics-book-test-y-api:1"],
        "Created": OLD,
        "LastTagTime": OLD,
        "Labels": {CHECKOUT: str(checkout)},
    }
    # Pulled by digest alone, as compose pulls a name:tag@sha256 pin.
    docker.images[ANFRA_PIN] = {
        "Id": ANFRA_PIN,
        "RepoTags": [],
        "RepoDigests": [ANFRA_PIN],
        "Created": OLD,
        "LastTagTime": OLD,
        "Labels": {},
    }

    assert planned(docker) == {
        "stopped": "stale",
        "net-old": "stale",
        "vol-old": "stale",
        "img-orphan": "checkout_gone",
    }


def test_a_running_container_goes_only_when_its_owner_is_gone(
    docker: FakeDocker, tmp_path: Path
) -> None:
    checkout = tmp_path / "checkout"
    checkout.mkdir()
    docker.container(
        "owner-gone",
        "image",
        OLD,
        Running=True,
        Labels=labels(checkout) | {OWNER: "gone"},
    )
    # A path missing here may be another machine's, as a devcontainer's is.
    docker.container(
        "checkout-gone",
        "image",
        OLD,
        Running=True,
        Labels={CHECKOUT: str(tmp_path / "deleted")},
    )
    docker.container(
        "checkout-and-owner-gone",
        "image",
        OLD,
        Running=True,
        Labels={CHECKOUT: str(tmp_path / "deleted"), OWNER: "gone"},
    )
    docker.container(
        "api-stack", "image", OLD, Running=True, Labels={CHECKOUT: str(checkout)}
    )

    assert planned(docker) == {
        "owner-gone": "owner_gone",
        "checkout-and-owner-gone": "owner_gone",
    }


def test_a_volume_or_network_a_remaining_container_uses_stays(
    docker: FakeDocker, tmp_path: Path
) -> None:
    owned = labels(tmp_path)
    docker.container(
        "user",
        "image",
        YOUNG,
        Labels=owned,
        Mounts=[{"Type": "volume", "Name": "data"}],
        Networks={"n": {"NetworkID": "net"}},
    )
    docker.volumes["data"] = {"Name": "data", "Created": OLD, "Labels": owned}
    docker.networks["net"] = {
        "Id": "net",
        "Name": "n",
        "Created": OLD,
        "Labels": owned,
    }

    assert planned(docker) == {}


def test_anonymous_volumes_go_only_on_a_daemon_labelled_as_a_test_host(
    docker: FakeDocker,
) -> None:
    anonymous = {clean.ANONYMOUS: ""}
    docker.volumes["abc123"] = {"Name": "abc123", "Created": OLD, "Labels": anonymous}
    docker.volumes["fresh"] = {"Name": "fresh", "Created": YOUNG, "Labels": anonymous}

    assert planned(docker) == {}
    docker.test_host = True
    assert planned(docker) == {"abc123": "anonymous"}


def test_build_cache_over_the_cap_prunes_only_what_has_been_idle(
    docker: FakeDocker,
) -> None:
    docker.cache = "116GB"
    docker.cache_records = [
        {
            "InUse": "false",
            "Size": "61GB",
            "LastUsedAt": "2026-11-01 10:00:00 +0000 UTC",
        },
        {"InUse": "true", "Size": "40GB", "LastUsedAt": ""},
        # builder prune without --all leaves a shared record, so it is not counted.
        {
            "InUse": "false",
            "Shared": "true",
            "Size": "9GB",
            "LastUsedAt": "2026-11-01 10:00:00 +0000 UTC",
        },
    ]

    outcome = clean.plan(settings())

    assert [(i.kind, i.id, i.bytes) for i in outcome.items] == [
        ("build_cache", "until=360m", 61 * clean.GB)
    ]
    assert outcome.build_cache_bytes == 116 * clean.GB
    assert clean.plan(settings(build_cache_cap_bytes=200 * clean.GB)).items == ()


def idle_for(hours: float) -> str:
    """A cache record's LastUsedAt, in the Go format docker system df prints."""
    return (NOW - timedelta(hours=hours)).strftime("%Y-%m-%d %H:%M:%S +0000 UTC")


@pytest.mark.parametrize(
    ("disk", "test_host", "cap"),
    [
        (1000 * clean.GB, True, 50 * clean.GB),
        (300 * clean.GB, True, 30 * clean.GB),
        (50 * clean.GB, True, 10 * clean.GB),
        (None, True, 50 * clean.GB),
        # A developer's own Docker keeps the fixed cap whatever its disk.
        (50 * clean.GB, False, 50 * clean.GB),
    ],
)
def test_the_build_cache_cap_is_a_share_of_a_test_hosts_disk(
    docker: FakeDocker,
    monkeypatch: pytest.MonkeyPatch,
    disk: int | None,
    test_host: bool,
    cap: int,
) -> None:
    docker.test_host = test_host
    if disk is None:
        docker.root.rmdir()
    else:
        monkeypatch.setattr(
            clean,
            "free_disk",
            lambda path: clean.FreeDisk(str(path), disk, disk, 100.0),
        )

    outcome = clean.plan(settings(build_cache_cap_bytes=None))

    assert outcome.build_cache_cap_bytes == cap
    assert outcome.document(dry_run=True)["build_cache_cap_bytes"] == cap


def test_build_cache_over_the_cap_prunes_younger_idle_cache_until_it_fits(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.cache = "146GB"
    docker.cache_records = [
        {"InUse": "false", "Size": "61GB", "LastUsedAt": idle_for(30)},
        {"InUse": "false", "Size": "20GB", "LastUsedAt": idle_for(3.5)},
        {"InUse": "false", "Size": "15GB", "LastUsedAt": idle_for(2.5)},
        {"InUse": "false", "Size": "10GB", "LastUsedAt": idle_for(0.5)},
        {"InUse": "true", "Size": "40GB", "LastUsedAt": ""},
    ]

    outcome = clean.plan(settings(), now=NOW)

    # 146 - 61 - 20 - 15 = 50: the record idle for 2.5 hours is the last to go.
    assert [(i.kind, i.id, i.bytes) for i in outcome.items] == [
        ("build_cache", "until=150m", 96 * clean.GB)
    ]
    # A developer's own Docker prunes only cache idle --older-than hours.
    docker.test_host = False
    assert [(i.id, i.bytes) for i in clean.plan(settings(), now=NOW).items] == [
        ("until=360m", 61 * clean.GB)
    ]


def test_build_cache_records_idle_equally_long_go_together(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.cache = "100GB"
    docker.cache_records = [
        {"InUse": "false", "Size": "40GB", "LastUsedAt": idle_for(3)},
        {"InUse": "false", "Size": "40GB", "LastUsedAt": idle_for(3)},
        {"InUse": "false", "Size": "10GB", "LastUsedAt": idle_for(2)},
    ]

    outcome = clean.plan(settings(), now=NOW)

    assert [(i.id, i.bytes) for i in outcome.items] == [("until=180m", 80 * clean.GB)]


def test_build_cache_used_within_the_hour_stays_over_the_cap(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.cache = "30GB"
    docker.cache_records = [
        {"InUse": "false", "Size": "10GB", "LastUsedAt": idle_for(1.5)},
        {"InUse": "false", "Size": "20GB", "LastUsedAt": idle_for(0.5)},
    ]

    outcome = clean.plan(settings(build_cache_cap_bytes=5 * clean.GB), now=NOW)

    # Still 20 GB over: the record used half an hour ago stays.
    assert [(i.kind, i.id, i.bytes) for i in outcome.items] == [
        ("build_cache", "until=90m", 10 * clean.GB)
    ]


def test_over_the_cap_images_checkouts_built_go_only_on_a_test_host(
    docker: FakeDocker,
) -> None:
    commit = "c" * 40
    built = {f"shop-jobs:{commit}", "metrics-book-api:mb_1a2b3c4d-duckdb"}
    for tag in built:
        docker.built(tag)
    docker.built(f"kept-api:{commit}", **{clean.KEEP: "true"})
    docker.built(f"used-api:{commit}")
    docker.container("stack", f"used-api:{commit}", OLD)
    docker.built(f"young-api:{commit}", YOUNG)
    # Pulled, or tagged by hand: never a checkout's build.
    docker.built(f"ghcr.io/example/shop-api:{commit}")
    docker.built("ghcr.io/example/metrics-book-jobs:0.5.15")
    docker.built("shop-api:latest")
    docker.built("node:24")
    # One tag a build gives and one it does not.
    docker.built(f"two-api:{commit}")
    docker.images[f"two-api:{commit}"]["RepoTags"].append("mine:1")
    # Another tool's image with such a tag, one built on an image mb built, whose
    # label it inherits, and one tagged again under another name.
    docker.built(f"foreign-api:{commit}")
    docker.images[f"foreign-api:{commit}"]["Labels"] = {}
    docker.built(f"child-api:{commit}", **{BUILT_IMAGE: "shop-api"})
    docker.built(f"again-api:{commit}")
    docker.images[f"again-api:{commit}"]["RepoTags"].append(f"site-api:{commit}")
    docker.cache = "60GB"

    assert planned(docker) == {}
    docker.test_host = True
    assert planned(docker) == dict.fromkeys(built, "over_cap")
    assert planned(docker, build_cache_cap_bytes=60 * clean.GB) == {}


def test_every_core_image_a_checkout_builds_carries_the_label(tmp_path: Path) -> None:
    images = CoreImages("metrics-book-api:mb_1", "metrics-book-jobs:mb_1")
    commands = core_build_commands(tmp_path, "c" * 40, images)

    for argv, name in zip(
        commands, ("metrics-book-api", "metrics-book-jobs"), strict=True
    ):
        assert argv[argv.index("--label") + 1] == f"{BUILT_IMAGE}={name}"


def test_an_image_whose_tag_moved_since_the_listing_stays(docker: FakeDocker) -> None:
    docker.test_host = True
    docker.cache = "60GB"
    tag = "shop-api:" + "c" * 40
    docker.built(tag)
    docker.images["listed"] = docker.images.pop(tag) | {"Id": "listed"}
    listed = clean.plan(settings())
    assert [item.id for item in listed.items] == ["listed"]
    # A build ran in between: the tag names its image now.
    docker.images["listed"]["RepoTags"] = []
    docker.built(tag)

    outcome = clean._apply(listed, settings())

    assert set(docker.images) == {"listed", tag}
    assert not outcome.kept
    assert not [item for item in outcome.items if item.kind == "image"]


def test_an_untagged_image_that_got_a_tag_since_the_listing_stays(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.built("listed")
    docker.images["listed"] |= {"RepoTags": [], "RepoDigests": [], "Labels": {}}
    listed = clean.plan(settings())
    assert [item.reason for item in listed.items] == ["dangling"]
    docker.images["listed"]["RepoTags"] = ["mine:1"]

    clean._apply(listed, settings())

    assert set(docker.images) == {"listed"}


def test_a_container_with_a_kept_volume_goes_without_its_volumes(
    docker: FakeDocker, tmp_path: Path
) -> None:
    for name, extra in (("plain", {}), ("kept", {clean.KEEP: "true"})):
        docker.volumes[f"{name}-volume"] = {
            "Name": f"{name}-volume",
            "Created": OLD,
            "Labels": {clean.ANONYMOUS: "", **extra},
        }
        docker.container(
            name,
            "image",
            OLD,
            Labels=labels(tmp_path),
            Mounts=[{"Type": "volume", "Name": f"{name}-volume"}],
        )

    clean.clean(settings(), dry_run=False)

    assert not docker.containers
    removals = {call[-1]: call for call in docker.calls if call[1] == "rm"}
    assert "--volumes" in removals["plain"]
    assert "--volumes" not in removals["kept"]


def test_a_clean_prunes_the_layers_of_the_images_it_removed(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    tag = "shop-jobs:" + "c" * 40
    docker.built(tag)
    # A real image's id is never its tag.
    docker.images["image-id"] = docker.images.pop(tag) | {"Id": "image-id"}
    docker.layers["image-id"] = {"old-layer"}
    docker.cache = "80GB"
    docker.cache_records = [
        {
            "ID": "old-layer",
            "InUse": "false",
            "Shared": "true",
            "Size": "45GB",
            "LastUsedAt": idle_for(48),
        },
        {"InUse": "false", "Size": "35GB", "LastUsedAt": idle_for(2)},
    ]

    outcome = clean.clean(settings(), dry_run=False)

    assert [(i.kind, i.bytes) for i in outcome.items] == [
        ("image", 2 * clean.GB),
        ("build_cache", 45 * clean.GB),
    ]
    assert outcome.build_cache_left is not None
    assert outcome.build_cache_left.bytes == 35 * clean.GB
    assert outcome.over_cap_bytes == 0


def test_a_clean_reports_the_cache_that_went_and_prunes_on_until_it_fits(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.cache = "90GB"
    docker.stuck = {"parent"}
    docker.cache_records = [
        # Idle by its own time, but Docker keeps it for a record built on it.
        {
            "ID": "parent",
            "InUse": "false",
            "Size": "30GB",
            "LastUsedAt": idle_for(30),
        },
        {"InUse": "false", "Size": "10GB", "LastUsedAt": idle_for(20)},
        {"InUse": "false", "Size": "30GB", "LastUsedAt": idle_for(4)},
        {"InUse": "false", "Size": "20GB", "LastUsedAt": idle_for(2)},
    ]

    outcome = clean.clean(settings(), dry_run=False)

    # The first prune frees 10 of the 40 GB it aimed at, so a second one goes on.
    assert [i.bytes // clean.GB for i in outcome.items] == [10, 30]
    assert docker.cache == "50GB"
    assert outcome.over_cap_bytes == 0


def test_a_cache_that_stays_over_its_cap_is_said_with_what_holds_it(
    docker: FakeDocker,
) -> None:
    docker.test_host = True
    docker.cache = "100GB"
    docker.stuck = {"parent"}
    docker.cache_records = [
        {
            "InUse": "false",
            "Shared": "true",
            "Size": "60GB",
            "LastUsedAt": idle_for(90),
        },
        {"InUse": "true", "Size": "5GB", "LastUsedAt": ""},
        {"InUse": "false", "Size": "15GB", "LastUsedAt": idle_for(0.2)},
        {
            "ID": "parent",
            "InUse": "false",
            "Size": "20GB",
            "LastUsedAt": idle_for(30),
        },
    ]

    result = CliRunner().invoke(
        app, ["dev", "clean", "--build-cache-cap", "50", "--json"]
    )
    document = json.loads(result.stdout)
    # Nothing went, so nothing is listed as removed.
    assert result.exit_code == 0, result.output
    assert document["removed"] == []
    assert document["build_cache_over_cap_bytes"] == 50 * clean.GB
    assert document["build_cache_left"] == {
        "bytes": 100 * clean.GB,
        "held_by_images": 60 * clean.GB,
        "in_use": 5 * clean.GB,
        "recent": 15 * clean.GB,
        "idle": 20 * clean.GB,
    }

    text = CliRunner().invoke(app, ["dev", "clean", "--build-cache-cap", "50"]).output
    assert "still holds 100.0 GB, over its cap of 50.0 GB" in " ".join(text.split())
    assert "60.0 GB in layers of images that stay" in " ".join(text.split())


def test_untagged_images_go_only_on_a_test_host_and_never_kept_or_used(
    docker: FakeDocker,
) -> None:
    # The clean reads the real clock, and NOW is from when this file was
    # imported: late in a long run it is over an hour old.
    just_untagged = (datetime.now(UTC) - timedelta(minutes=10)).isoformat()
    for name, extra, created in [
        ("left", {}, OLD),
        ("kept", {clean.KEEP: ""}, OLD),
        ("used", {}, OLD),
        # Its tag went to a rebuild minutes ago; a run may still start it by id.
        ("fresh", {}, just_untagged),
    ]:
        docker.images[name] = {
            "Id": name,
            "RepoTags": [],
            "Created": created,
            "Labels": extra,
        }
    docker.images["tagged"] = {
        "Id": "tagged",
        "RepoTags": ["example/base:1"],
        "Created": OLD,
        "Labels": {},
    }
    docker.container("runs", "used", OLD, Running=True)
    # The classic store lists an image pulled by digest alone as dangling.
    docker.images[ANFRA_PIN] = {
        "Id": ANFRA_PIN,
        "RepoTags": [],
        "RepoDigests": [ANFRA_PIN],
        "Created": OLD,
        "Labels": {},
    }

    assert planned(docker) == {}
    docker.test_host = True
    assert planned(docker) == {"left": "dangling"}
    clean.clean(settings(), dry_run=False)
    assert set(docker.images) == {"kept", "used", "fresh", "tagged", ANFRA_PIN}


def test_finished_clones_go_with_every_object_labelled_with_them(
    docker: FakeDocker, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "checkouts"
    done, running, unproved = ("a" * 40, "b" * 40, "c" * 40)
    for name in (done, running, unproved, "main"):
        (root / name).mkdir(parents=True)
    # Both have results, so only the lock its run holds keeps `running`.
    for name in (done, running):
        (root / "results" / name / "proof-1").mkdir(parents=True)
        (root / "results" / name / "proof-1" / "summary.json").write_text("{}")
    docker.container(
        "stack",
        "image",
        YOUNG,
        Running=True,
        Labels={CHECKOUT: str((root / done).resolve())},
    )
    held_while_removed: list[bool] = []
    remove = clean._remove

    def remove_checking_the_lock(item: clean.Item) -> bool:
        if item.kind == "checkout":
            with (root / f"{done}.lock").open() as probe:
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    held_while_removed.append(True)
                else:
                    held_while_removed.append(False)
        return remove(item)

    monkeypatch.setattr(clean, "_remove", remove_checking_the_lock)
    lock = (root / f"{running}.lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        outcome = clean.clean(settings(checkouts=root.resolve()), dry_run=False)
    finally:
        lock.close()

    assert [(item.kind, item.reason) for item in outcome.items] == [
        ("container", "checkout_done"),
        ("checkout", "checkout_done"),
    ]
    assert held_while_removed == [True]
    assert {path.name for path in root.iterdir()} == {
        running,
        unproved,
        "main",
        "results",
        f"{running}.lock",
    }
    assert docker.containers == {}


def test_free_disk_above_the_threshold_does_nothing(
    docker: FakeDocker, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    docker.container("stopped", "image", OLD, Labels=labels(tmp_path))
    monkeypatch.setattr(
        clean,
        "free_disk",
        lambda path: clean.FreeDisk(str(path), 100, 40, 40.0),
    )

    outcome = clean.clean(settings(if_free_below_percent=20), dry_run=False)

    assert outcome.skipped and outcome.items == ()
    assert not any(call[1] == "rm" for call in docker.calls)
    assert clean.plan(settings(if_free_below_percent=50)).items != ()


def test_the_command_reports_bytes_and_exits_1_with_what_docker_refused(
    docker: FakeDocker, tmp_path: Path
) -> None:
    docker.container("stopped", "image", OLD, Labels=labels(tmp_path))
    docker.container("stuck", "image", OLD, Labels=labels(tmp_path))
    docker.volumes["data"] = {
        "Name": "data",
        "Created": OLD,
        "Labels": labels(tmp_path),
    }
    docker.refuse.add("stuck")

    dry = CliRunner().invoke(app, ["dev", "clean", "--dry-run", "--json"])
    document = json.loads(dry.stdout)
    assert dry.exit_code == 0, dry.output
    assert document["totals"]["by_kind"] == {
        "container": {"count": 2, "bytes": 0},
        "volume": {"count": 1, "bytes": 1_500_000},
    }
    assert document["free_disk_before"]["path"] == str(docker.root)
    assert not any(call[1] == "rm" for call in docker.calls)

    real = CliRunner().invoke(app, ["dev", "clean", "--json"])
    document = json.loads(real.stdout)
    assert real.exit_code == 1, real.output
    assert [each["id"] for each in document["removed"]] == ["stopped", "data"]
    assert document["refusals"] == [
        {
            "code": "dev.refused",
            "field": "kept.container",
            "value": "stuck",
            "rule": "Docker or the file system refused the removal: stuck is in use",
            "suggestion": (
                "Read the error, stop what still uses it, then run mb dev clean again"
            ),
        }
    ]
    assert document["changed"] == ["container:stopped", "volume:data"]


def test_without_docker_the_command_refuses_with_a_suggestion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unreachable(*arguments: str) -> str:
        raise FileNotFoundError(2, "No such file or directory", "docker")

    monkeypatch.setattr(clean, "_docker", unreachable)
    monkeypatch.setenv("PATH", os.environ.get("PATH", ""))

    result = CliRunner().invoke(app, ["dev", "clean", "--json"])

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert (refusal["code"], refusal["field"]) == ("dev.refused", "docker")
    assert "docker info" in refusal["suggestion"]


def test_the_test_image_labels_its_daemon_as_a_test_host(repo_root: Path) -> None:
    daemon = json.loads((repo_root / "stack/dev/test-daemon.json").read_text())
    assert f"{clean.TEST_HOST}=true" in daemon["labels"]


def test_an_object_gone_between_listing_and_inspecting_is_left_out(
    docker: FakeDocker, tmp_path: Path
) -> None:
    docker.container("stopped", "image", OLD, Labels=labels(tmp_path))
    docker.vanished.add("ended-with-rm")

    assert planned(docker) == {"stopped": "stale"}


def test_kept_volumes_and_images_stay_whatever_their_age(
    docker: FakeDocker, tmp_path: Path
) -> None:
    keep = labels(tmp_path / "deleted", **{clean.KEEP: "true"})
    docker.volumes["kept"] = {"Name": "kept", "Created": OLD, "Labels": keep}
    docker.images["kept-image"] = {
        "Id": "kept-image",
        "RepoTags": ["kept:1"],
        "Created": OLD,
        "LastTagTime": OLD,
        "Labels": keep,
    }
    docker.test_host = True
    docker.volumes["anonymous-kept"] = {
        "Name": "anonymous-kept",
        "Created": OLD,
        "Labels": {clean.ANONYMOUS: "", clean.KEEP: "true"},
    }

    assert planned(docker) == {}


def test_a_checkout_the_reaper_may_not_read_counts_as_there(
    docker: FakeDocker, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    private = tmp_path / "someone-else"
    docker.container(
        "theirs", "image", OLD, Running=True, Labels={CHECKOUT: str(private)}
    )
    real_stat = os.stat

    def refused(path: Any, *arguments: Any, **options: Any) -> os.stat_result:
        if str(path) == str(private):
            raise PermissionError(13, "Permission denied", str(path))
        return real_stat(path, *arguments, **options)

    monkeypatch.setattr(os, "stat", refused)
    assert planned(docker) == {}


@pytest.mark.parametrize(
    ("text", "size"),
    [
        ("1.71GB", 1_710_000_000),
        ("1e+03MB", 1_000_000_000),
        ("69.6kB", 69_600),
        ("-1B", 0),
        ("N/A", 0),
        ("4.1kB (virtual 1.2GB)", 4_100),
    ],
)
def test_sizes_are_read_as_docker_prints_them(text: str, size: int) -> None:
    assert clean._size(text) == size


def test_a_free_disk_threshold_it_cannot_measure_is_refused(
    docker: FakeDocker, tmp_path: Path
) -> None:
    docker.root = tmp_path / "inside-docker-desktop"

    result = CliRunner().invoke(
        app, ["dev", "clean", "--if-free-below", "20", "--json"]
    )

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert (refusal["code"], refusal["field"]) == ("dev.refused", "if_free_below")


def test_abandoned_and_older_flow_clones_go_only_once_old_enough(
    docker: FakeDocker, tmp_path: Path
) -> None:
    root = tmp_path / "checkouts"
    abandoned, fresh, legacy_old, legacy_new = ("d" * 40, "e" * 40, "f" * 40, "0" * 40)
    for name in (abandoned, fresh, legacy_old, legacy_new):
        (root / name).mkdir(parents=True)
    for name in (legacy_old, legacy_new):
        (root / f"{name}.check.json").write_text("{}")
    long_ago = (NOW - timedelta(hours=30)).timestamp()
    for path in (
        root / abandoned,
        root / legacy_old,
        root / f"{legacy_old}.check.json",
    ):
        os.utime(path, (long_ago, long_ago))

    reasons = {
        Path(item.id).name: item.reason
        for item in clean.plan(settings(checkouts=root.resolve())).items
    }

    assert reasons == {abandoned: "checkout_abandoned", legacy_old: "checkout_done"}


def test_a_clone_another_stack_mounts_stays_with_its_objects(
    docker: FakeDocker, tmp_path: Path
) -> None:
    """The demo runs on the test host's daemon; were it deployed from a clone,
    removing that clone would pull the files out from under it."""
    root = tmp_path / "checkouts"
    sha = "a" * 40
    clone = root / sha
    (root / "results" / sha / "proof-1").mkdir(parents=True)
    (root / "results" / sha / "proof-1" / "summary.json").write_text("{}")
    clone.mkdir()
    docker.container(
        "demo-api",
        "demo-api",
        OLD,
        Running=True,
        Labels={},
        Mounts=[{"Type": "bind", "Source": str(clone.resolve() / "secrets")}],
    )
    docker.container(
        "its-test",
        "image",
        YOUNG,
        Labels={CHECKOUT: str(clone.resolve())},
        Mounts=[{"Type": "bind", "Source": str(clone.resolve())}],
    )

    assert planned(docker, checkouts=root.resolve()) == {}
    del docker.containers["demo-api"]
    assert planned(docker, checkouts=root.resolve()) == {
        "its-test": "checkout_done",
        str(clone.resolve()): "checkout_done",
    }


def make_clone(root: Path, sha: str, *, results: bool, hours: float) -> Path:
    clone = root / sha
    (clone / ".metrics_book/state").mkdir(parents=True)
    if results:
        (root / "results" / sha / "proof-1").mkdir(parents=True)
        (root / "results" / sha / "proof-1" / "summary.json").write_text("{}")
    when = (NOW - timedelta(hours=hours)).timestamp()
    for path in (clone / ".metrics_book/state", clone / ".metrics_book", clone):
        os.utime(path, (when, when))
    return clone


def test_a_clone_still_worked_in_or_used_is_not_abandoned(
    docker: FakeDocker, tmp_path: Path
) -> None:
    """A run started by hand, with no lock, writes below the clone's top
    folder and leaves containers carrying its label."""
    root = tmp_path / "checkouts"
    idle = make_clone(root, "1" * 40, results=False, hours=30)
    busy = make_clone(root, "2" * 40, results=False, hours=30)
    (busy / ".metrics_book/state/docker-runs").mkdir()
    labelled = make_clone(root, "3" * 40, results=False, hours=30)
    docker.container(
        "stopped-test", "image", OLD, Labels={CHECKOUT: str(labelled.resolve())}
    )
    owned = make_clone(root, "4" * 40, results=True, hours=30)
    docker.container(
        "live-run",
        "image",
        OLD,
        Running=True,
        Labels={CHECKOUT: str(owned.resolve()), OWNER: "1"},
    )

    # The old stopped test container goes now; its clone waits a round.
    assert planned(docker, checkouts=root.resolve()) == {
        "stopped-test": "stale",
        str(idle.resolve()): "checkout_abandoned",
    }


def test_a_dry_run_makes_no_lock_file_and_a_linked_lock_is_refused(
    docker: FakeDocker, tmp_path: Path
) -> None:
    root = tmp_path / "checkouts"
    plain = make_clone(root, "5" * 40, results=True, hours=30)
    linked = make_clone(root, "6" * 40, results=True, hours=30)
    (root / f"{linked.name}.lock").symlink_to(tmp_path / "elsewhere")

    # Through clean(), as mb dev clean --dry-run calls it.
    outcome = clean.clean(settings(checkouts=root.resolve()), dry_run=True)

    assert {item.id: item.reason for item in outcome.items} == {
        str(plain.resolve()): "checkout_done"
    }
    assert not (root / f"{plain.name}.lock").exists()
    assert not (tmp_path / "elsewhere").exists()
    assert plain.exists()


def test_times_docker_leaves_out_count_as_now() -> None:
    assert clean._hours(clean._time(""), NOW) < 1
    assert clean._hours(clean._cache_time({"LastUsedAt": "soon"}), NOW) < 1


def test_an_api_fixture_goes_once_its_vitest_run_is_gone(
    docker: FakeDocker, tmp_path: Path
) -> None:
    """The api fixtures carry the checkout, the run and the Vitest process
    as owner. A leaked one goes once that process has; then nothing holds
    its clone, which goes on the next clean."""
    root = tmp_path / "checkouts"
    clone = make_clone(root, "7" * 40, results=False, hours=30)
    fixture = {CHECKOUT: str(clone.resolve()), clean.API_RUN: "run-1"}
    docker.container(
        "live-anfra", "anfra", OLD, Running=True, Labels=fixture | {OWNER: "1"}
    )

    assert planned(docker, checkouts=root.resolve()) == {}

    docker.container(
        "leaked-anfra", "anfra", OLD, Running=True, Labels=fixture | {OWNER: "gone"}
    )
    del docker.containers["live-anfra"]

    assert planned(docker, checkouts=root.resolve()) == {"leaked-anfra": "owner_gone"}

    del docker.containers["leaked-anfra"]

    assert planned(docker, checkouts=root.resolve()) == {
        str(clone.resolve()): "checkout_abandoned"
    }
