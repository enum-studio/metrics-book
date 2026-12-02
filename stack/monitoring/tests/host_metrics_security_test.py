import importlib
import json
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from monitoring_compose_security_test import docker
from test_monitoring_config import scoped_name

sys.path.insert(0, str(Path(__file__).parents[1]))
host = importlib.import_module("host_metrics")


@pytest.fixture
def host_docker(docker_engine: None) -> Callable[[list[str]], str]:
    """Supply the real inventory call to tests that reach the Docker daemon."""
    return host.docker


def docker_reply(
    directory: Path,
    argv: list[str],
    diagnostic: str,
    *,
    output: str = "",
    exit_code: int = 1,
) -> str:
    executable = directory / "docker"
    executable.write_text(
        f"#!{sys.executable}\nimport sys\n"
        f"sys.stdout.write({output!r})\nsys.stderr.write({diagnostic!r})\n"
        f"sys.exit({exit_code})\n"
    )
    executable.chmod(0o700)
    return host.docker([str(executable), *argv])


@pytest.mark.parametrize("operation", ["image", "container", "stats"])
def test_missing_noun_must_match_operation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    identifier = ("sha256:" if operation == "image" else "") + "b" * 64
    argv = [operation, "inspect"] if operation != "stats" else ["stats", "--no-stream"]
    noun = "container" if operation == "image" else "image"
    with pytest.raises(host.InventoryError) as caught:
        docker_reply(
            tmp_path,
            [*argv, identifier],
            f"Error response from daemon: No such {noun}: {identifier}\n",
        )
    assert not isinstance(caught.value, host.InventoryGoneError)


@pytest.mark.parametrize("operation", ["image", "container", "stats"])
def test_real_docker_missing_reply_is_gone(
    host_docker: Callable[[list[str]], str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    identifier = ("sha256:" if operation == "image" else "") + "0" * 64
    argv = (
        [operation, "inspect", "--format", "{{.Id}}"]
        if operation != "stats"
        else ["stats", "--no-stream", "--no-trunc", "--format", "{{.ID}}"]
    )
    with pytest.raises(host.InventoryGoneError):
        host_docker(["docker", *argv, identifier])


def test_inventory_failure_names_operation_without_daemon_output(
    host_docker: Callable[[list[str]], str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    with pytest.raises(host.InventoryError, match=r"^Docker image inspect exited 1$"):
        host_docker(["docker", "image", "inspect", "sha256:" + "0" * 64])


def test_inventory_failure_names_operation_without_client_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    with pytest.raises(
        host.InventoryError, match=r"^Docker image inspect exited 1$"
    ) as caught:
        docker_reply(
            tmp_path,
            ["image", "inspect", "sha256:" + "0" * 64],
            "Cannot connect to the Docker daemon at unix:///private/docker.sock\n",
        )
    assert caught.type is host.InventoryError


def test_controlled_inventory_finishes_within_its_existing_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    check_inventory_deadline(tmp_path, monkeypatch, False, subprocess)


def test_real_inventory_finishes_within_its_existing_deadline(
    subprocess: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    check_inventory_deadline(tmp_path, monkeypatch, True, subprocess)


def check_inventory_deadline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    real: bool,
    subprocess: ModuleType,
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    project = scoped_name("inventory")
    pin = json.loads((Path(__file__).parents[1] / "pins.json").read_text())["images"][
        "node_exporter"
    ]
    image = project + ":inventory"
    tagged = False
    containers = []
    batches = []
    calls: list[list[str]] = []
    image_count = 0
    active = maximum_active = 0
    guard = threading.Lock()

    def observed_docker(argv: list[str]) -> str:
        nonlocal active, maximum_active, image_count
        with guard:
            active += 1
            maximum_active = max(maximum_active, active)
        calls.append(argv)
        if argv[1:3] == ["image", "inspect"]:
            batches.append(len(argv) - 5)
        elif argv[1] in {"container", "stats"}:
            batches.append(len(argv) - (5 if argv[1] == "container" else 6))
        try:
            if not real:
                # Yield the real clock so concurrent calls overlap observably.
                time.sleep(0.02)
            # This run proves bounded work against the real daemon. The separate
            # deadline tests exercise the unchanged product clocks.
            command = argv
            if argv[1:3] == ["image", "ls"]:
                # Other checks may remove their images between list and inspect.
                # This inventory owns its image for the whole observation.
                command = [*argv, "--filter", "reference=" + image]
            if real:
                answer = subprocess.run(
                    command, check=True, capture_output=True, text=True, timeout=180
                ).stdout
            elif argv[1:3] == ["image", "ls"]:
                answer = "sha256:" + "a" * 64
            elif argv[1:3] == ["image", "inspect"]:
                answer = argv[-1] + " 123"
            elif argv[1] == "ps":
                answer = "\n".join(f"{index:064x}" for index in range(33))
            else:
                offset = 5 if argv[1] == "container" else 6
                answer = "\n".join(
                    identifier
                    + (
                        f" probe_{int(identifier, 16)} 2026-10-28T12:00:00Z none"
                        if argv[1] == "container"
                        else " 1% 12MiB / 1GiB"
                    )
                    for identifier in argv[offset:]
                )
            if argv[1:3] == ["image", "ls"]:
                image_count = len(set(answer.splitlines()))
            return answer
        finally:
            with guard:
                active -= 1

    try:
        # Exercise running service inventory as well as the daemon's images.
        for index in range(2 if real else 0):
            name = f"{project}-{index}"
            docker(
                "create",
                "--name=" + name,
                "--label=com.docker.compose.project=" + project,
                f"--label=com.docker.compose.service=probe_{index}",
                "--network=none",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true",
                "--user=1000:1000",
                "--memory=32m",
                "--cpus=0.10",
                "--pids-limit=32",
                pin["candidate"] + "@" + pin["index"],
            )
            containers.append(name)
        # Container creation pulls the pinned image on a fresh daemon.
        if real:
            docker("tag", pin["candidate"] + "@" + pin["index"], image)
            tagged = True
            docker("start", *containers)
        monkeypatch.setattr(
            host, "time", SimpleNamespace(monotonic=lambda: 0, time=time.time)
        )
        assert host.collect(tmp_path, project, observed_docker)
        # The controlled boundary proves batching; two real containers keep the
        # daemon format proof without turning host load into a deadline test.
        assert image_count == 1
        assert len(calls) == (5 if real else 7)
        assert [len(argv) - 5 for argv in calls if argv[1] == "container"] == (
            [2] if real else [32, 1]
        )
        assert [len(argv) - 6 for argv in calls if argv[1] == "stats"] == (
            [2] if real else [32, 1]
        )
        assert batches and max(batches) == (2 if real else 32)
        assert maximum_active == 1
        assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
            "metrics_book_host_inventory_failed 0\n"
        )
        samples = (tmp_path / "metrics_book_host.prom").read_text()
        assert "metrics_book_image_size_bytes{" in samples
        assert "metrics_book_host_inventory_timestamp_seconds " in samples
        assert samples.count("metrics_book_container_info{") == (2 if real else 33)
    finally:
        if containers:
            docker("rm", "--force", "-v", *containers)
        if tagged:
            docker("image", "rm", image)


@pytest.mark.parametrize("elapsed", [240, 240.001])
def test_inventory_refuses_after_its_total_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, elapsed: float
) -> None:
    clock = [0.0]
    calls: list[list[str]] = []
    monkeypatch.setattr(
        host, "time", SimpleNamespace(monotonic=lambda: clock[0], time=time.time)
    )

    def slow_docker(argv: list[str]) -> str:
        calls.append(argv)
        clock[0] = elapsed
        return ""

    assert host.collect(tmp_path, "deadline", slow_docker) is (elapsed == 240)
    assert len(calls) == (2 if elapsed == 240 else 1)
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        f"metrics_book_host_inventory_failed {int(elapsed > 240)}\n"
    )


@pytest.mark.parametrize("stage", ["image", "inspect", "stats"])
@pytest.mark.parametrize(
    "failure",
    [
        "one",
        "all",
        "daemon",
        "other",
        "batch",
        "foreign",
        "empty",
        "gone_then_error",
        "healthy_then_error",
    ],
)
def test_inventory_handles_objects_disappearing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str, failure: str
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    identifiers = [f"{index:064x}" for index in (1, 2)]
    if stage == "image":
        identifiers = ["sha256:" + identifier for identifier in identifiers]
    retried = []

    def run(argv: list[str]) -> str:
        operation = "inspect" if argv[1] == "container" else argv[1]
        if argv[1:3] == ["image", "ls"] or operation == "ps":
            return (
                "\n".join(identifiers)
                if operation == stage == "image"
                or (operation == "ps" and stage != "image")
                else ""
            )
        offset = 5 if operation in {"image", "inspect"} else 6
        batch = argv[offset:]
        if operation == stage:
            retried.append(batch)
            if failure not in {"foreign", "empty"} and (
                len(batch) > 1
                or failure in {"all", "daemon", "other"}
                or (failure == "one" and batch == identifiers[:1])
                or failure == "gone_then_error"
                or (failure == "healthy_then_error" and batch == identifiers[1:])
            ):
                missing = {
                    "image": "Error response from daemon: No such image: ",
                    "inspect": "Error response from daemon: No such container: ",
                    "stats": "Error response from daemon: No such container: ",
                }[stage]
                reason = {
                    "daemon": "Cannot connect to the Docker daemon",
                    "other": "permission denied",
                    "batch": "permission denied",
                }.get(
                    failure,
                    missing + batch[0],
                )
                if (
                    failure in {"gone_then_error", "healthy_then_error"}
                    and batch == identifiers[1:]
                ):
                    reason = "permission denied"
                return docker_reply(tmp_path, argv[1:], reason)
            if failure == "empty":
                return ""
            if failure == "foreign":
                batch = [*batch, "f" * 64]
        suffix = (
            " 123"
            if operation == "image"
            else (
                " probe_{index} 2026-10-28T12:00:00Z none"
                if operation == "inspect"
                else " 1% 12MiB / 1GiB"
            )
        )
        return "\n".join(
            identifier + suffix.format(index=index)
            for index, identifier in enumerate(batch)
        )

    succeeds = failure in {"one", "all"}
    assert host.collect(tmp_path, "host_metrics_probe", run) is succeeds
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        f"metrics_book_host_inventory_failed {int(not succeeds)}\n"
    )
    if succeeds:
        assert retried == [identifiers, identifiers[:1], identifiers[1:]]
        path = (
            "metrics_book_host_usage.prom"
            if stage == "stats"
            else "metrics_book_host.prom"
        )
        samples = (tmp_path / path).read_text()
        metric = (
            "metrics_book_image_size_bytes{"
            if stage == "image"
            else (
                "metrics_book_container_info{"
                if stage == "inspect"
                else "metrics_book_container_cpu_percent{"
            )
        )
        assert samples.count(metric) == int(failure == "one")


@pytest.mark.parametrize(
    "diagnostic",
    [
        "foreign",
        "mixed",
        "oversized",
        "different_id",
        "exit_two",
        "stdout",
        "volume",
        "old_prefix",
        "lowercase",
    ],
)
def test_missing_diagnostic_must_be_exact_and_bounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, diagnostic: str
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    identifier = "b" * 64
    message = "Error response from daemon: No such container: " + identifier
    message = {
        "foreign": message + "f",
        "mixed": message + "\ndaemon failed",
        "oversized": "x" * (host.MAX_OUTPUT + 1),
        "different_id": "Error response from daemon: No such container: " + "c" * 64,
        "exit_two": message,
        "stdout": message,
        "volume": "Error response from daemon: No such volume: " + identifier,
        "old_prefix": "Error: No such container: " + identifier,
        "lowercase": message.lower(),
    }[diagnostic]
    match = (
        "exceeded its (resource|output) bound"
        if diagnostic == "oversized"
        else "exited 2"
        if diagnostic == "exit_two"
        else "exited 1"
    )
    exit_code = 2 if diagnostic == "exit_two" else 1
    output = identifier + " row\n" if diagnostic == "stdout" else ""
    with pytest.raises(host.InventoryError, match=match) as caught:
        docker_reply(
            tmp_path,
            ["container", "inspect", "--format", host.CONTAINER_FORMAT, identifier],
            message,
            output=output,
            exit_code=exit_code,
        )
    assert not isinstance(caught.value, host.InventoryGoneError)
    assert message not in str(caught.value)


def test_docker_refuses_a_child_that_cannot_finish_by_its_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    ticks = iter([0.0, 60.0, 60.001])
    reads: list[float] = []

    def clock() -> float:
        value = next(ticks, 1e9)
        reads.append(value)
        return value

    monkeypatch.setattr(
        host,
        "time",
        SimpleNamespace(monotonic=clock, sleep=lambda _: None),
    )
    with pytest.raises(host.InventoryError, match="exceeded its resource bound"):
        host.docker([sys.executable, "-c", "import signal; signal.pause()"])
    assert reads == [0.0, 60.0, 60.001]


def test_running_child_stderr_is_bounded_before_the_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    ready = tmp_path / "ready"
    started = ready_seen = expired = False

    def clock() -> float:
        nonlocal started, ready_seen, expired
        if not started:
            started = True
            return 0
        if ready.exists():
            if ready_seen:
                expired = True
                return 60.001
            ready_seen = True
        return 0

    monkeypatch.setattr(
        host, "time", SimpleNamespace(monotonic=clock, sleep=time.sleep)
    )
    with pytest.raises(host.InventoryError, match="exceeded its resource bound"):
        host.docker(
            [
                sys.executable,
                "-c",
                "import pathlib, signal, sys; "
                f"sys.stderr.write('x' * {host.MAX_OUTPUT + 1}); sys.stderr.flush(); "
                f"pathlib.Path({str(ready)!r}).touch(); signal.pause()",
            ]
        )
    assert not expired


def test_docker_success_spools_and_decodes_with_a_frozen_clock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NODE_TEXTFILE_DIRECTORY", str(tmp_path))
    monkeypatch.setattr(
        host,
        "time",
        SimpleNamespace(monotonic=lambda: 0, sleep=time.sleep, time=time.time),
    )
    assert (
        host.docker([sys.executable, "-c", "print('inventory \u00e6')"])
        == "inventory \u00e6\n"
    )


def test_inventory_uses_only_explicit_label_start_and_image_size_fields(
    tmp_path: Path,
) -> None:
    image = "sha256:" + "a" * 64
    container = "b" * 64
    calls = []
    expected = [
        (["docker", "image", "ls", "--no-trunc", "--quiet"], image + "\n" + image),
        (
            ["docker", "image", "inspect", "--format", "{{.Id}} {{.Size}}", image],
            image + " 123",
        ),
        (
            [
                "docker",
                "ps",
                "--no-trunc",
                "--quiet",
                "--filter",
                "label=com.docker.compose.project=host_metrics_probe",
            ],
            container,
        ),
        (
            [
                "docker",
                "container",
                "inspect",
                "--format",
                '{{.Id}} {{index .Config.Labels "com.docker.compose.service"}} '
                "{{.State.StartedAt}} "
                "{{if or .State.Restarting .State.Paused}}unhealthy"
                '{{else if index .State "Health"}}'
                "{{.State.Health.Status}}{{else}}none{{end}}",
                container,
            ],
            container + " sentinel 2026-10-28T12:00:00.123456789Z none",
        ),
        (
            [
                "docker",
                "stats",
                "--no-stream",
                "--no-trunc",
                "--format",
                "{{.ID}} {{.CPUPerc}} {{.MemUsage}}",
                container,
            ],
            container + " 1.25% 12MiB / 1GiB",
        ),
    ]

    def controlled_docker(argv: list[str]) -> str:
        assert (
            "metrics_book_host_inventory_failed 1"
            in (tmp_path / "metrics_book_host_status.prom").read_text()
        )
        calls.append(argv)
        wanted, answer = expected[len(calls) - 1]
        assert argv == wanted
        return answer

    host.collect(tmp_path, "host_metrics_probe", controlled_docker, now=1234)
    assert calls == [argv for argv, _ in expected]
    before = (tmp_path / "metrics_book_host.prom").read_text()
    assert before.count("metrics_book_image_size_bytes{") == 1
    assert 'metrics_book_image_size_bytes{image_id="' + image + '"} 123' in before
    assert "metrics_book_images_logical_bytes 123\n" in before
    assert "metrics_book_host_inventory_timestamp_seconds 1234\n" in before
    assert f'container_id="{container}",service="sentinel"' in before
    assert (
        'metrics_book_container_start_time_seconds{service="sentinel"} 1793188800'
        in before
    )

    def noncanonical_docker(argv: list[str]) -> str:
        return "untrusted:tag"

    assert not host.collect(
        tmp_path, "host_metrics_probe", noncanonical_docker, now=9999
    )
    assert (tmp_path / "metrics_book_host.prom").read_text() == before
    assert (
        "metrics_book_host_inventory_failed 1"
        in (tmp_path / "metrics_book_host_status.prom").read_text()
    )
    for identifier in ("a" * 12, "sha256:" + "A" * 64, "--help", "a" * 65):
        with pytest.raises(host.InventoryError):
            host.canonical_id(identifier, image=True)
    for label in ("bad\nlabel", "a" * 64, "../../socket", 'bad"label'):
        with pytest.raises(host.InventoryError):
            host.service_label(label)


@pytest.mark.parametrize("health", ["Healthy", "stopped", "healthy extra", ""])
def test_invalid_health_preserves_inventory(tmp_path: Path, health: str) -> None:
    previous = 'metrics_book_container_healthy{service="old"} 1\n'
    inventory = tmp_path / "metrics_book_host.prom"
    inventory.write_text(previous)
    container = "b" * 64

    def run(argv: list[str]) -> str:
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return container
        if argv[1] == "container":
            return f"{container} api 2026-10-28T12:00:00Z {health}"
        return f"{container} 1% 12MiB / 1GiB"

    assert not host.collect(tmp_path, "host_metrics_probe", run)
    assert inventory.read_text() == previous
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        "metrics_book_host_inventory_failed 1\n"
    )


@pytest.mark.parametrize("service", ["bad label", 'bad"label'])
def test_service_label_cannot_inject_health(tmp_path: Path, service: str) -> None:
    container = "b" * 64

    def run(argv: list[str]) -> str:
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return container
        if argv[1] == "container":
            return f"{container} {service} 2026-10-28T12:00:00Z healthy"
        return f"{container} 1% 12MiB / 1GiB"

    assert not host.collect(tmp_path, "host_metrics_probe", run)
    assert not (tmp_path / "metrics_book_host.prom").exists()
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        "metrics_book_host_inventory_failed 1\n"
    )


@pytest.mark.parametrize(
    ("health", "service"),
    [
        ("Healthy", "api"),
        ("stopped", "api"),
        ("healthy extra", "api"),
        ("healthy", "bad label"),
        ("healthy", 'bad"label'),
    ],
)
def test_field_validation_after_valid_inventory(
    tmp_path: Path, health: str, service: str
) -> None:
    container = "b" * 64
    current, current_service = "healthy", "api"

    def run(argv: list[str]) -> str:
        if argv[1:3] == ["image", "ls"]:
            return ""
        if argv[1] == "ps":
            return container
        if argv[1] == "container":
            return f"{container} {current_service} 2026-10-28T12:00:00Z {current}"
        return f"{container} 1% 12MiB / 1GiB"

    assert host.collect(tmp_path, "host_metrics_probe", run)
    inventory = tmp_path / "metrics_book_host.prom"
    previous = inventory.read_text()
    current, current_service = health, service
    assert not host.collect(tmp_path, "host_metrics_probe", run)
    assert inventory.read_text() == previous


@pytest.mark.parametrize("service", ["bad label", 'bad"label'])
def test_service_validation_rejects_injection_before_formatting(service: str) -> None:
    with pytest.raises(host.InventoryError, match="invalid service label"):
        host.service_label(service)
