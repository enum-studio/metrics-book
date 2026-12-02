import subprocess
from collections.abc import Callable
from pathlib import Path

from metrics_book.dev.test_resources import owned_arguments

ROOT = Path(__file__).resolve().parents[2]
PYTHON = (
    "python:3.13-slim@sha256:"
    "d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962"
)


def docker(*args: str) -> str:
    result = subprocess.run(
        ["docker", *owned_arguments(args)],
        capture_output=True,
        text=True,
        check=False,
        timeout=90,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


def name_for(case: str, root: Path = ROOT) -> str:
    from testkit.names import checkout_id, label

    return label("mb_p12", checkout_id(root.resolve()), case)


def subnet_for(case: str, root: Path = ROOT, *, public: bool = False) -> str:
    import hashlib

    identity = hashlib.sha256(f"{root.resolve()}:{case}".encode()).digest()
    return f"{11 if public else 10}.{identity[0]}.{identity[1]}.{identity[2] & 240}/28"


def wait_socket(connect: Callable[[], None], *, seconds: float = 5) -> None:
    import socket
    import time

    deadline = time.monotonic() + seconds
    while True:
        try:
            connect()
            return
        except (ConnectionRefusedError, socket.gaierror) as error:
            if time.monotonic() >= deadline:
                raise TimeoutError("gateway did not become ready") from error
            time.sleep(0.05)


def cleanup(containers: list[str], networks: list[str]) -> None:
    failures = []
    calls = [("rm", "-f", name) for name in reversed(containers)]
    calls += [("network", "rm", name) for name in reversed(networks)]
    for arguments in calls:
        try:
            docker(*arguments)
        except (AssertionError, subprocess.TimeoutExpired) as error:
            failures.append(error)
    if failures:
        raise ExceptionGroup("warehouse test cleanup failed", failures)
