"""One Cerbos serves HTTP decisions and compiles worker-local policy folders."""

import os
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import yaml

from metrics_book.dev.test_resources import CHECKOUT as CHECKOUT_LABEL
from metrics_book.dev.test_resources import resource_labels
from testkit.cache import CHECKOUT
from testkit.postgres import container_name, docker


@dataclass(frozen=True)
class Cerbos:
    container: str
    url: str
    image: str
    base: Path

    def compile(self, folder: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                "docker",
                "exec",
                self.container,
                "/cerbos",
                "compile",
                "--strict-evaluation",
                str(folder),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )


@contextmanager
def start_cerbos(base: Path) -> Iterator[Cerbos]:
    source = CHECKOUT / "apps/api/test/compose.yml"
    service = yaml.safe_load(source.read_text())["services"]["cerbos"]
    service["container_name"] = container_name() + "_cerbos"
    service["user"] = f"{os.getuid()}:{os.getgid()}"
    service["ports"] = ["127.0.0.1::3592"]
    # The source's labels name an environment variable only pnpm test sets.
    labels = resource_labels() or {CHECKOUT_LABEL: str(CHECKOUT.resolve())}
    service["labels"] = labels
    service["volumes"] = [
        str((source.parent / mount.split(":", 1)[0]).resolve())
        + ":"
        + mount.split(":", 1)[1]
        for mount in service["volumes"]
    ] + [f"{base}:{base}:ro"]
    folder = base / "cerbos-server"
    folder.mkdir()
    config = folder / "compose.yml"
    # Compose makes the project's default network; it carries the labels too.
    config.write_text(
        yaml.safe_dump(
            {
                "services": {"cerbos": service},
                "networks": {"default": {"labels": labels}},
            }
        )
    )
    compose = (
        "compose",
        "--file",
        str(config),
        "--project-name",
        container_name() + "_api",
    )
    try:
        docker(*compose, "up", "--detach", "--wait", "--wait-timeout", "60", "cerbos")
        yield Cerbos(
            service["container_name"],
            "http://" + docker(*compose, "port", "cerbos", "3592"),
            service["image"],
            base,
        )
    finally:
        docker(*compose, "down", "--volumes")
