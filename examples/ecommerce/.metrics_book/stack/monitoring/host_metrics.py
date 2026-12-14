"""Read bounded Docker inventory on the host; publish node-exporter textfiles."""

import argparse
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from datetime import datetime
from decimal import Decimal
from pathlib import Path

IMAGE_FORMAT = "{{.Id}} {{.Size}}"
CONTAINER_FORMAT = (
    '{{.Id}} {{index .Config.Labels "com.docker.compose.service"}} '
    "{{.State.StartedAt}} "
    "{{if or .State.Restarting .State.Paused}}unhealthy"
    '{{else if index .State "Health"}}'
    "{{.State.Health.Status}}{{else}}none{{end}}"
)
MAX_ITEMS = 4096
MAX_OUTPUT = 1024 * 1024
STATS_FORMAT = "{{.ID}} {{.CPUPerc}} {{.MemUsage}}"
PROC_SYS = Path("/proc/sys")


class InventoryError(Exception):
    pass


class InventoryGoneError(InventoryError):
    pass


def canonical_id(value: str, *, image: bool = False) -> str:
    if not re.fullmatch(r"sha256:[0-9a-f]{64}" if image else r"[0-9a-f]{64}", value):
        raise InventoryError("Docker returned a noncanonical id")
    return value


def service_label(value: str) -> str:
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}", value):
        raise InventoryError("Docker returned an invalid service label")
    return value


def crash_dump_samples(sysctl: Path) -> list[str]:
    """The host's crash dump settings, as the deployment checks need them.

    Compose sets every service's RLIMIT_CORE to 1 to stop file and pipe dumps.
    Every mbr process on Linux refuses an inherited hard limit of 0, including
    the root entrypoint before it launches the secret provider. Only non-Linux
    keeps 0. Processes can lower a soft limit to 0 and reopen
    pipe dumps (|). From 6.16, socket handlers (@) ignore the limit entirely,
    so the host must still refuse handlers.
    fs.suid_dumpable decides only for processes whose dumpable flag an exec of
    an unreadable or set-ID binary or a credential change set; 2 means root.

    The unit's ProcSubset=pid hides /proc/sys, so under systemd both settings
    arrive as credentials that systemd read before the sandbox started.
    """
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")

    def read(name: str) -> str:
        path = (
            Path(credentials) / name if credentials else sysctl / name.replace(".", "/")
        )
        return path.read_text()

    dumpable = read("fs.suid_dumpable").strip()
    if dumpable not in {"0", "1", "2"}:
        raise InventoryError("The kernel returned an invalid fs.suid_dumpable")
    handler = read("kernel.core_pattern").startswith(("|", "@"))
    return [
        f"metrics_book_host_suid_dumpable {dumpable}",
        f"metrics_book_host_core_handler {int(handler)}",
    ]


def docker(argv: list[str]) -> str:
    # Spooling keeps an unexpectedly large daemon reply out of process memory.
    directory = Path(os.environ["NODE_TEXTFILE_DIRECTORY"])
    operation = " ".join(argv[1:3] if argv[1] in {"image", "container"} else argv[1:2])
    missing_noun = {
        "image inspect": b"image",
        "container inspect": b"container",
        "stats": b"container",
    }.get(operation)
    with (
        tempfile.TemporaryFile(dir=directory) as output,
        tempfile.TemporaryFile(dir=directory) as errors,
        subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=output, stderr=errors
        ) as process,
    ):
        deadline = time.monotonic() + 60
        while process.poll() is None:
            if (
                time.monotonic() > deadline
                or os.fstat(output.fileno()).st_size + os.fstat(errors.fileno()).st_size
                > MAX_OUTPUT
            ):
                process.kill()
                process.wait()
                raise InventoryError(f"Docker {operation} exceeded its resource bound")
            time.sleep(0.05)
        output.seek(0)
        result = output.read(MAX_OUTPUT + 1)
        errors.seek(0)
        diagnostic = errors.read(MAX_OUTPUT + 1)
        if len(result) + len(diagnostic) > MAX_OUTPUT:
            raise InventoryError(f"Docker {operation} exceeded its output bound")
        if process.returncode:
            if (
                process.returncode == 1
                and not result.strip()
                and missing_noun is not None
                and re.fullmatch(
                    rb"Error response from daemon: No such "
                    + missing_noun
                    + rb": "
                    + re.escape(argv[-1].encode()),
                    diagnostic.strip(),
                )
            ):
                raise InventoryGoneError(
                    f"Docker {operation} exited {process.returncode}"
                )
            raise InventoryError(f"Docker {operation} exited {process.returncode}")
        return result.decode("utf-8")


def atomic_write(path: Path, value: str) -> None:
    descriptor, name = tempfile.mkstemp(prefix=".inventory-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "w") as output:
            os.fchmod(output.fileno(), 0o644)
            output.write(value)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def collect(
    directory: Path,
    project: str,
    run: Callable[[list[str]], str] = docker,
    *,
    now: int | None = None,
    sysctl: Path | None = None,
) -> bool:
    status = directory / "metrics_book_host_status.prom"
    atomic_write(status, "metrics_book_host_inventory_failed 1\n")
    usage = directory / "metrics_book_host_usage.prom"
    atomic_write(usage, "")
    deadline = time.monotonic() + 240

    def lines(argv: list[str]) -> list[str]:
        if time.monotonic() > deadline:
            raise InventoryError("Docker inventory exceeded its total time bound")
        output = run(["docker", *argv])
        values = output.splitlines()
        if len(output) > MAX_OUTPUT or len(values) > MAX_ITEMS:
            raise InventoryError("Docker inventory exceeded its item bound")
        return values

    def inspect_batches(argv: list[str], identifiers: set[str]) -> Iterator[list[str]]:
        def inspect(batch: list[str]) -> list[list[str]]:
            try:
                rows = lines([*argv, *batch])
            except InventoryError as error:
                # A batch failure proves nothing about which objects disappeared.
                if len(batch) > 1:
                    metadata = [
                        row for identifier in batch for row in inspect([identifier])
                    ]
                    if len(metadata) == len(batch):
                        raise
                    return metadata
                if isinstance(error, InventoryGoneError):
                    return []
                raise
            metadata = [row.split() for row in rows]
            returned = [row[0] for row in metadata]
            if len(set(returned)) != len(returned) or set(returned) != set(batch):
                raise InventoryError("Docker returned different inventory ids")
            return metadata

        # Keep Docker daemon and host load within the service's tight resource cap.
        ordered = sorted(identifiers)
        for offset in range(0, len(ordered), 32):
            metadata = inspect(ordered[offset : offset + 32])
            if time.monotonic() > deadline:
                raise InventoryError("Docker inventory exceeded its total time bound")
            yield from metadata

    try:
        service_label(project)
        images = {
            canonical_id(value, image=True)
            for value in lines(["image", "ls", "--no-trunc", "--quiet"])
        }
        samples, total = [], 0
        for image, size in inspect_batches(
            ["image", "inspect", "--format", IMAGE_FORMAT], images
        ):
            if not re.fullmatch(r"[0-9]{1,16}", size):
                raise InventoryError("Docker returned an invalid image size")
            total += int(size)
            samples.append(
                f'metrics_book_image_size_bytes{{image_id="{image}"}} {size}'
            )
        containers = {
            canonical_id(value)
            for value in lines(
                [
                    "ps",
                    "--no-trunc",
                    "--quiet",
                    "--filter",
                    f"label=com.docker.compose.project={project}",
                ]
            )
        }
        # A service can have several containers: mb sizing gives anfra one per
        # process. Its one series of each kind then reads them all: healthy only
        # when every one is, started when the newest did, and their usage summed.
        healthy: dict[str, bool] = {}
        newest: dict[str, float] = {}
        service_of: dict[str, str] = {}
        for container, service, started_at, health in inspect_batches(
            ["container", "inspect", "--format", CONTAINER_FORMAT], containers
        ):
            service_label(service)
            if health not in {"healthy", "unhealthy", "starting", "none"}:
                raise InventoryError("Docker returned an invalid health status")
            service_of[container] = service
            started = datetime.fromisoformat(started_at)
            if started.utcoffset() is None or started.timestamp() <= 0:
                raise InventoryError("Docker returned an invalid start time")
            healthy[service] = healthy.get(service, True) and health in {
                "healthy",
                "none",
            }
            newest[service] = max(newest.get(service, 0), started.timestamp())
            samples.append(
                "metrics_book_container_info"
                f'{{container_id="{container}",service="{service}"}} 1'
            )
        for service, all_healthy in healthy.items():
            samples.extend(
                [
                    "metrics_book_container_healthy"
                    f'{{service="{service}"}} {int(all_healthy)}',
                    "metrics_book_container_start_time_seconds"
                    f'{{service="{service}"}} {newest[service]:.9f}',
                ]
            )
        cpu_used: dict[str, Decimal] = {}
        memory_used: dict[str, int] = {}
        # One stats call per batch, not per container: each call samples for a
        # second or more, and the total stays inside the deadline.
        for row in inspect_batches(
            ["stats", "--no-stream", "--no-trunc", "--format", STATS_FORMAT],
            set(service_of),
        ):
            sample = re.fullmatch(
                r"([0-9a-f]{64}) ([0-9]{1,6}(?:\.[0-9]{1,6})?)% "
                r"([0-9]{1,16}(?:\.[0-9]{1,6})?)(B|KiB|MiB|GiB|TiB|PiB) / "
                r"[0-9]+(?:\.[0-9]+)?(?:B|KiB|MiB|GiB|TiB|PiB)",
                " ".join(row),
            )
            if sample is None:
                raise InventoryError("Docker returned invalid utilization")
            service = service_of[sample[1]]
            memory = int(
                Decimal(sample[3])
                * 1024 ** ("B", "KiB", "MiB", "GiB", "TiB", "PiB").index(sample[4])
            )
            cpu_used[service] = cpu_used.get(service, Decimal()) + Decimal(sample[2])
            memory_used[service] = memory_used.get(service, 0) + memory
        utilization = [
            line
            for service, percent in cpu_used.items()
            for line in (
                f'metrics_book_container_cpu_percent{{service="{service}"}} {percent}',
                "metrics_book_container_memory_bytes"
                f'{{service="{service}"}} {memory_used[service]}',
            )
        ]
        samples.extend(crash_dump_samples(sysctl or PROC_SYS))
        samples.extend(
            [
                f"metrics_book_images_logical_bytes {total}",
                "metrics_book_host_inventory_timestamp_seconds "
                f"{int(time.time()) if now is None else now}",
            ]
        )
        if time.monotonic() > deadline:
            raise InventoryError("Docker inventory exceeded its total time bound")
        atomic_write(directory / "metrics_book_host.prom", "\n".join(samples) + "\n")
        atomic_write(usage, "\n".join(utilization) + "\n" if utilization else "")
    except (InventoryError, OSError, ValueError, IndexError) as error:
        # The previous timestamp must remain stale when any part of inventory fails.
        if isinstance(error, InventoryError):
            print(error, file=sys.stderr)
        return False
    atomic_write(status, "metrics_book_host_inventory_failed 0\n")
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    arguments = parser.parse_args()
    raise SystemExit(
        0
        if collect(Path(os.environ["NODE_TEXTFILE_DIRECTORY"]), arguments.project)
        else 1
    )
