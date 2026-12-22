"""mb dev clean brings a real build cache to its cap, and says when it cannot.

dev_clean_security_test.py proves what the clean may touch with a stand-in for
Docker that removes whatever it is told to. What a prune really frees is
Docker's own rule, so this asks a daemon of the test's own: on a test server
the clean reported the same records as removed again and again while the cache
stayed far over its cap, because images still held its layers.
"""

import os
import subprocess
import time
from pathlib import Path

import pytest
from dind_support import Docker, own_daemon

from metrics_book.dev import clean
from metrics_book.dev.images import BUILT_IMAGE
from metrics_book.dev.test_resources import CHECKOUT

MB = 1000**2
LAYER_BYTES = 20 * MB
COMMIT = "c" * 40
BUILT = f"shop-jobs:{COMMIT}"
STAYS = "base:1"


def test_a_clean_brings_a_real_cache_under_its_cap_and_says_when_it_cannot(
    docker: Docker, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    with own_daemon(docker, f"--label={clean.TEST_HOST}=true") as daemon:

        def build(tag: str, layers: int) -> None:
            folder = tmp_path / tag.split(":")[0]
            folder.mkdir()
            for index in range(layers):
                (folder / f"layer{index}").write_bytes(os.urandom(LAYER_BYTES))
            copies = "".join(f"COPY layer{i} /layer{i}\n" for i in range(layers))
            (folder / "Dockerfile").write_text(f"FROM scratch\n{copies}")
            docker("cp", str(folder), f"{daemon.name}:/{folder.name}")
            label = f"{BUILT_IMAGE}={tag.rpartition(':')[0]}" if tag == BUILT else "a=b"
            daemon.run(
                *("docker", "build", "--quiet", "--label", label, "--tag", tag),
                f"/{folder.name}",
            )

        def inner(*arguments: str) -> str:
            return subprocess.run(
                ["docker", "exec", daemon.name, "docker", *arguments],
                check=True,
                capture_output=True,
                text=True,
            ).stdout

        def settings(cap: int) -> clean.Settings:
            return clean.Settings(older_than_hours=0, build_cache_cap_bytes=cap)

        monkeypatch.setattr(clean, "_docker", inner)
        build(BUILT, 3)
        build(STAYS, 1)
        # The shortest idle time a prune can ask for is a minute.
        time.sleep(62)

        # What the clean used to do alone: the layers stay while the images do.
        inner("builder", "prune", "--force", "--filter=until=1m")
        before = clean._usage()[3]
        assert before >= 4 * LAYER_BYTES

        # The image that stays holds a quarter of it. Docker counts a layer
        # unpacked and packed, so the cap comes from what it measures.
        cap = before // 2
        outcome = clean.clean(settings(cap), dry_run=False)

        assert not outcome.kept
        assert [i.name for i in outcome.items if i.kind == "image"] == [BUILT]
        pruned = [i.bytes for i in outcome.items if i.kind == "build_cache"]
        assert sum(pruned) >= max(before - cap, 3 * LAYER_BYTES)
        assert outcome.over_cap_bytes == 0
        assert clean._usage()[3] <= cap
        assert STAYS in inner("image", "ls", "--format={{.Repository}}:{{.Tag}}")

        # The other image holds its layer, so a lower cap is out of reach: the
        # clean removes nothing, claims nothing and says what holds it.
        outcome = clean.clean(settings(5 * MB), dry_run=False)

        assert [i for i in outcome.items if i.bytes] == []
        assert outcome.build_cache_left is not None
        assert outcome.build_cache_left.held_by_images >= LAYER_BYTES
        assert outcome.over_cap_bytes >= LAYER_BYTES - 5 * MB

        # Docker's own --volumes takes a labelled anonymous volume with the rest.
        for name, label in (("plain", "a=b"), ("kept", f"{clean.KEEP}=true")):
            inner(
                *("create", "--name", name, f"--label={CHECKOUT}=/gone"),
                f"--mount=type=volume,dst=/data,volume-label={label}",
                *(STAYS, "/none"),
            )
        volumes = {
            each.name: each.volumes for each in clean._containers() if each.volumes
        }
        assert set(volumes) == {"plain", "kept"}

        clean.clean(settings(5 * MB), dry_run=False)

        assert clean._containers() == []
        left = set(inner("volume", "ls", "--quiet").split())
        assert volumes["kept"] <= left
        assert not volumes["plain"] & left

        # A build that takes the tag between the listing and the removal.
        build("next-jobs:1", 1)
        inner("tag", "next-jobs:1", BUILT)
        moved = clean.Item("image", "sha256:" + "0" * 64, BUILT, 0, 1.0, "over_cap")
        assert clean._remove(moved) is False
        assert BUILT in inner("image", "ls", "--format={{.Repository}}:{{.Tag}}")
