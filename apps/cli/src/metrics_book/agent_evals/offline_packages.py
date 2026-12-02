import subprocess
from collections.abc import Mapping
from pathlib import Path

import yaml

from metrics_book.dbt_packages import package_git_environment
from metrics_book.dbt_rules.harness import HarnessError


def build_mirrors(transform: Path, destination: Path) -> None:
    destination.mkdir(parents=True)
    lock = (transform / "package-lock.yml").read_text()
    (destination / "package-lock.yml").write_text(lock)
    config = destination / "config"
    config.write_text(
        '[protocol]\n\tallow = never\n[protocol "file"]\n\tallow = always\n'
        "[fetch]\n\tfsckObjects = true\n[transfer]\n\tfsckObjects = true\n"
    )
    for entry in yaml.safe_load(lock)["packages"]:
        mirror = destination / (entry["name"] + ".git")
        source = transform / "dbt_packages" / entry["name"]
        for arguments in (
            ["init", "--bare", str(mirror)],
            [
                "-C",
                str(mirror),
                "fetch",
                "--depth=1",
                source.as_uri(),
                entry["revision"],
            ],
            ["-C", str(mirror), "update-ref", "refs/heads/locked", entry["revision"]],
            ["-C", str(mirror), "symbolic-ref", "HEAD", "refs/heads/locked"],
            ["config", "--file", str(config), "--add", "safe.directory", str(mirror)],
            [
                "config",
                "--file",
                str(config),
                "--add",
                f"url.{mirror.as_uri()}.insteadOf",
                entry["git"],
            ],
        ):
            subprocess.run(
                ["git", *arguments],
                stdin=subprocess.DEVNULL,
                env=package_git_environment(),
                check=True,
                capture_output=True,
            )
    verify_mirrors(transform, destination)


def verify_mirrors(
    transform: Path, mirrors: Path, *, environment: Mapping[str, str] | None = None
) -> None:
    reviewed = yaml.safe_load((mirrors / "package-lock.yml").read_text())["packages"]
    requested = yaml.safe_load((transform / "package-lock.yml").read_text())["packages"]
    if any(entry not in reviewed for entry in requested):
        raise HarnessError(
            "eval_package_unavailable: package or revision "
            "is outside the offline mirror"
        )
    for entry in requested:
        mirror = mirrors / (entry["name"] + ".git")
        result = subprocess.run(
            ["git", "-C", str(mirror), "fsck", "--full", "--strict"],
            stdin=subprocess.DEVNULL,
            env=package_git_environment(environment),
            capture_output=True,
            check=False,
        )
        if result.returncode:
            raise HarnessError(
                "eval_package_corrupt: offline mirror object verification failed"
            )
