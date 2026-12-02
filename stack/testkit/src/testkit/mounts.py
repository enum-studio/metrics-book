"""Folders a test bind-mounts into a container that writes them as another uid."""

import os
from pathlib import Path
from uuid import uuid4

from testkit.postgres import container_name, docker, postgres_image


def reclaim(root: Path) -> None:
    """Remove every folder under root that a container left owned by another uid.

    On a Linux engine a service writes a bind mount as its own uid, such as
    Gatus's and VictoriaMetrics's nobody, often with mode 0700, so the test's
    uid cannot remove root afterwards. A container as that uid, with no
    network and no capabilities, empties each such folder. The folder itself
    stays the other uid's, and rmtree must open a folder before removing it,
    so reclaim removes the empty folder here, which needs only the parent the
    test owns. Under Docker Desktop a bind mount shows the host user as owner,
    so there is nothing to do.
    """
    mine = os.getuid()
    foreign: list[tuple[Path, int, int]] = []
    for folder, names, _files in os.walk(root):
        for name in list(names):
            path = Path(folder) / name
            status = path.lstat()
            if status.st_uid != mine:
                foreign.append((path, status.st_uid, status.st_gid))
                names.remove(name)
    for path, uid, gid in foreign:
        docker(
            "run",
            "--rm",
            f"--name={container_name()}_reclaim_{uuid4().hex[:8]}",
            f"--user={uid}:{gid}",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--pids-limit=16",
            "--init",
            "--memory=64m",
            f"--mount=type=bind,source={path},target=/reclaim",
            "--entrypoint=find",
            postgres_image(),
            "/reclaim",
            "-mindepth",
            "1",
            "-delete",
        )
        path.rmdir()
