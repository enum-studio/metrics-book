"""Names and ports that belong to one checkout, so several can run side by side."""

import hashlib
import os
import re
from pathlib import Path
from typing import NamedTuple

from metrics_book.dev import DevError

# Above the well-known range and below the ephemeral range macOS allocates
# from (49152 and up), so an unrelated outbound socket does not take it. The
# planner's databases use 20000 to 29999.
FIRST_PORT = 30000
PORT_COUNT = 10000


class DevIdentity(NamedTuple):
    project_name: str
    port: int


def derive_dev_identity(path: Path, *, namespace: str | None = None) -> DevIdentity:
    """The compose project name and the api's port for the checkout at path.

    Both come from a hash of the resolved path: the same checkout gets the
    same values every time, and another checkout gets others without anyone
    choosing them. Nothing is written to disk, so a fresh clone needs no setup.

    MB_DEV_NAMESPACE separates compose names and ports for concurrent tests.
    MB_DEV_PORT replaces the port, for a tool that must know it up front, like
    the preview in .claude/launch.json. Two checkouts on one port cannot both run.
    """
    namespace = (
        os.environ.get("MB_DEV_NAMESPACE", "") if namespace is None else namespace
    )
    if namespace and not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", namespace):
        raise DevError(
            "MB_DEV_NAMESPACE needs 1 to 40 lowercase letters, digits, "
            "underscores or hyphens"
        )
    identity = str(path.resolve()) + (f"\0{namespace}" if namespace else "")
    digest = hashlib.sha256(identity.encode()).hexdigest()[:8]
    port = _chosen_port() or FIRST_PORT + int(digest, 16) % PORT_COUNT
    return DevIdentity(f"mb_{digest}" + (f"-{namespace}" if namespace else ""), port)


def _chosen_port() -> int | None:
    value = os.environ.get("MB_DEV_PORT", "")
    if not value:
        return None
    if not value.isdecimal() or not 1024 <= int(value) <= 65535:
        raise DevError(
            f"MB_DEV_PORT is {value!r}: set it to a port from 1024 to 65535, "
            "or unset it to use the port from this checkout's path"
        )
    return int(value)
