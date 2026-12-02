"""Set native store ownership through Docker before starting its non-root process."""

from __future__ import annotations

import argparse
import io
import json
import re
import subprocess
import tarfile
from collections.abc import Mapping


class RefusalError(Exception):
    def __init__(self, refusal: dict[str, object]) -> None:
        super().__init__(refusal["code"])
        self.refusal = refusal


def refuse(
    code: str,
    rule: str,
    *,
    field: str,
    suggestion: str,
    value: str | int | None = None,
) -> RefusalError:
    return RefusalError(
        {
            "code": code,
            "field": field,
            "value": value,
            "rule": rule,
            "suggestion": suggestion,
        }
    )


TARGETS = {"victoriametrics": "/victoria-metrics-data", "gatus": "/data"}


def prepare_store(
    container: str, service: str, environ: Mapping[str, str] | None = None
) -> None:
    if not re.fullmatch(r"[0-9a-f]{64}", container):
        raise refuse(
            "monitoring_store_container_invalid",
            "Container id must have 64 lowercase hexadecimal characters",
            field="container",
            value=container,
            suggestion="Use the full id from docker compose ps --all --quiet",
        )
    if service not in TARGETS:
        raise refuse(
            "monitoring_store_service_invalid",
            "Only native persistent stores can be prepared",
            field="service",
            value=service,
            suggestion="Choose victoriametrics or gatus",
        )
    target = TARGETS[service]
    # The daemon restores directory metadata; no container needs root or a shell.
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as output:
        directory = tarfile.TarInfo("store")
        directory.type = tarfile.DIRTYPE
        directory.uid = directory.gid = 65534
        directory.mode = 0o700
        output.addfile(directory)
    try:
        result = subprocess.run(
            ["docker", "cp", "--archive", "-", f"{container}:{target}"],
            input=archive.getvalue(),
            capture_output=True,
            env=environ,
            check=False,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise refuse(
            "monitoring_store_docker_unavailable",
            "Docker must answer within 30 seconds",
            field="container",
            suggestion="Restore Docker availability, then retry the store container",
        ) from error
    if result.returncode:
        raise refuse(
            "monitoring_store_copy_failed",
            "Docker must accept the private store directory",
            field="container",
            value=result.returncode,
            suggestion="Create the store container with compose; retry its full id",
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "container", help="Full id from docker compose ps --all --quiet"
    )
    parser.add_argument("service", choices=TARGETS)
    parser.add_argument(
        "--json", action="store_true", help="Return one Result (the default)"
    )
    arguments = parser.parse_args()
    document: dict[str, object] = {
        "command": "monitoring prepare-store",
        "ok": True,
        "changed": [],
        "checks": [],
        "refusals": [],
    }
    try:
        prepare_store(arguments.container, arguments.service)
    except RefusalError as error:
        document.update(ok=False, refusals=[error.refusal])
        print(json.dumps(document))
        return 1
    document["changed"] = [TARGETS[arguments.service] + "/store"]
    print(json.dumps(document))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
