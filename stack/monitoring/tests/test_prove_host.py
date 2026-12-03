import contextlib
import errno
import fcntl
import http.client
import importlib.util
import io
import itertools
import json
import os
import runpy
import signal
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

ROOT = Path(__file__).parents[1]
CONTAINER = "b" * 64
IMAGE = "sha256:" + "a" * 64
MIB, GIB = 1024**2, 1024**3
FAMILIES = [
    "image_size_bytes",
    "container_info",
    "container_healthy",
    "container_start_time_seconds",
    "images_logical_bytes",
    "host_inventory_timestamp_seconds",
    "container_cpu_percent",
    "container_memory_bytes",
    "host_inventory_failed",
    "host_suid_dumpable",
    "host_core_handler",
]
MEMINFO = "MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\n"
INFO = {
    "OperatingSystem": "Debian GNU/Linux 12",
    "CgroupVersion": "2",
    "DockerRootDir": "/srv/docker",
    "SecurityOptions": ["name=seccomp,profile=builtin", "name=cgroupns"],
}
# cpu percent, anon, active_file, inactive_file of each load, as cgroup v2 reports it
SHAPES = {
    "cpu_single_core": (100, 10 * MIB, 0, 0),
    "cpu_all_cores": (200, 10 * MIB, 0, 0),
    "memory_with_cache": (0, 256 * MIB, 128 * MIB, 100 * MIB),
}


@pytest.fixture(autouse=True)
def private_test_temp(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))


def printed(size: int) -> str:
    return f"{size / GIB:.4g}GiB" if size >= GIB else f"{size / MIB:.4g}MiB"


class Commands:
    def __init__(
        self, bad: bool = False, zero: str = "", stack: str = "", **info: object
    ) -> None:
        self.bad, self.zero = bad, zero
        self.info = {**INFO, **info}
        self.calls: list[list[str]] = []
        self.live: set[str] = set()
        self.leftovers: list[str] = []
        self.label = "host_usage"
        self.stack = stack
        self.create = "ok"
        self.stopped = False
        self.shape = (0, 0, 0, 0)
        self.usage = 0
        self.elapsed = 0
        self.exec_latency = 0
        self.case = ""

    def __call__(self, argv: list[str]) -> str:
        self.calls.append(argv)
        command, text = argv[0], " ".join(argv)
        if command == "systemctl":
            return (
                "failed"
                if self.bad
                else ("active" if "is-active" in argv else "success")
            )
        if command == "systemd-analyze":
            return (
                "\u2717 PrivateNetwork= Service has access\n"
                f"→ Overall exposure level: {'9.2' if self.bad else '3.4'} UNSAFE"
            )
        if command == "stat":
            if "-f" in argv:
                return "ext4"
            return "1000 777" if self.bad else "0 755"
        if command == "cat":
            return "0" if self.bad else "1"
        if command == "df":
            return f"1B-blocks Available\n99999999999 {1 if self.bad else 2 * GIB * 10}"
        if command == "nproc":
            return "2"
        if command == "sleep":
            self.elapsed += int(argv[1])
            self.usage += self.shape[0] * int(argv[1]) * 10_000
            return ""
        verb = argv[1]
        if verb == "version":
            return "27.5.1" if self.bad else "28.5.1"
        if verb == "info":
            return json.dumps(self.info) if "json" in argv[-1] else "/srv/docker"
        if verb == "pull":
            return ""
        if verb == "create":
            name = self.case = argv[argv.index("--name") + 1]
            idle = (0, 10 * MIB, 0, 0)
            self.shape = next((v for k, v in SHAPES.items() if k in name), idle)
            if "precision" in name:
                amount = int(argv[-1].split(r"a = b'\x01' * ")[1].splitlines()[0])
                self.shape = (0, amount + 8 * MIB, 0, 0)
            if self.zero == "load" and self.shape[1] > 10 * MIB:
                self.shape = idle
            self.stopped = False
            self.live.add(CONTAINER)
            if self.create == "timeout":
                raise subprocess.TimeoutExpired(argv, 60)
            return "not an id" if self.create == "junk" else CONTAINER
        if verb == "ps":
            if "io.metricsbook.proof_run" in text:
                return "\n".join(self.live)
            if "io.metricsbook.proof=" in text:
                return "\n".join(self.leftovers)
            return self.stack if "--format" in argv else CONTAINER
        if verb == "image" and argv[2] == "ls":
            return IMAGE
        if verb == "image":
            return f"{IMAGE} 1234"
        if verb == "inspect" or argv[1:3] == ["container", "inspect"]:
            template = argv[4] if verb == "container" else argv[3]
            if "io.metricsbook.proof" in template:
                return self.label
            if "Memory" in template:
                return "99999999999" if self.bad else "1073741824"
            if template == "{{.Image}}":
                return IMAGE
            if self.stopped:
                raise subprocess.CalledProcessError(1, argv)
            return f"{CONTAINER} proof 2026-10-28T12:00:00Z none"
        cpu, anon, active, inactive = self.shape
        if verb == "stats":
            cpu, used = (0, 0) if self.zero == "stats" else (cpu, anon + active)
            if argv[-2] == "json":
                return json.dumps(
                    {"CPUPerc": f"{cpu}%", "MemUsage": f"{printed(used)} / 1.5GiB"}
                )
            return f"{CONTAINER} {cpu}% {printed(used)} / 1.5GiB"
        if verb == "exec":
            self.elapsed += self.exec_latency
            self.usage += self.shape[0] * self.exec_latency * 10_000
            if self.zero == "cgroup":
                return f"0 0 0 0 0 {self.elapsed}"
            return (
                f"{anon + active + inactive} {anon} {active} {inactive} "
                f"{self.usage} {self.elapsed}"
            )
        assert verb in {"start", "stop", "rm"}, argv
        self.stopped = verb == "stop"
        if verb == "rm":
            self.live.discard(argv[-1])
            self.leftovers = [i for i in self.leftovers if i != argv[-1]]
        return ""


def write_textfiles(directory: Path, value: int, skip: str = "") -> None:
    for name in ("host", "host_usage", "host_status"):
        (directory / f"metrics_book_{name}.prom").write_text(
            "".join(
                f"metrics_book_{family} {value}\n"
                for family in FAMILIES
                if family != skip
            )
        )


def run_unit(tmp_path: Path, runner: Callable[[list[str]], str], *extra: str) -> int:
    script = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    arguments = ["--unsafe-dev-run", "--project-name", "demo"]
    arguments += ["--textfiles", str(tmp_path), *extra]
    return int(script["main"](arguments, runner, meminfo=MEMINFO))


def run_usage(
    capsys: pytest.CaptureFixture[str],
    runner: Callable[[list[str]], str],
    *extra: str,
    bound: Callable[[list[str]], str] | None = None,
    meminfo: str | None = MEMINFO,
    exclude: bool = True,
    real_bound: bool = False,
    lock_directory: Path | None = None,
) -> tuple[int, dict[str, object], str]:
    script = runpy.run_path(str(ROOT / "prove_host_usage.py"))
    skip = (
        ["--node-exporter-not-applicable"]
        if exclude and "--node-exporter-url" not in extra
        else []
    )
    lock_options = {
        "lock_directory": Path(tempfile.gettempdir()) / "host-proof-lock"
        if lock_directory is None
        else lock_directory
    }
    code = script["main"](
        ["--unsafe-dev-run", "--seconds", "1", *skip, *extra],
        runner,
        bound=None if real_bound else (bound or runner),
        meminfo=meminfo,
        **lock_options,
    )
    captured = capsys.readouterr()
    return code, json.loads(captured.out), captured.err


@pytest.mark.parametrize("bad", [False, True])
def test_unit(tmp_path: Path, capsys: pytest.CaptureFixture[str], bad: bool) -> None:
    write_textfiles(tmp_path, int(bad))
    runner = Commands(bad)
    code = run_unit(tmp_path, runner, "--json-out", str(tmp_path / "proof.json"))
    result = json.loads(capsys.readouterr().out)
    checks = result["checks"]
    assert set(checks) == set(
        [
            "json_output",
            "unit_active",
            "hardening_score",
            "paths_root_owned",
            "textfile_fresh",
            "textfile_families",
            "failed_marker",
            "yama",
            "memory",
            "disk",
            "docker_version",
            "cores",
        ]
    )
    assert code == int(bad)
    assert checks["yama"]["measured"] == (0 if bad else 1)
    for name in (
        "unit_active",
        "hardening_score",
        "paths_root_owned",
        "yama",
        "memory",
        "failed_marker",
        "docker_version",
    ):
        assert checks[name]["passed"] is not bad
    assert checks["disk"]["passed"] is not bad
    assert checks["memory"]["measured"]["total_MiB"] == 8192
    assert checks["hardening_score"]["measured"]["not_applied"] == [
        "\u2717 PrivateNetwork= Service has access"
    ]
    assert json.loads((tmp_path / "proof.json").read_text()) == result
    assert ["df", "-B1", "--output=size,avail", "/srv/docker"] in runner.calls


@pytest.mark.parametrize(
    "case", ["textfile_fresh", "textfile_families", "cores", "yama"]
)
def test_unit_rejects_missing_evidence(
    case: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_textfiles(tmp_path, 0, "container_healthy" * (case == "textfile_families"))
    if case == "textfile_fresh":
        os.utime(tmp_path / "metrics_book_host.prom", (1, 1))
    runner = Commands()

    def run(argv: list[str]) -> str:
        if argv == ["nproc"] and case == "cores":
            return "0"
        if argv[0] == "cat" and case == "yama":
            raise subprocess.CalledProcessError(1, argv)
        return runner(argv)

    assert run_unit(tmp_path, run) == 1
    checks = json.loads(capsys.readouterr().out)["checks"]
    assert checks[case]["passed"] is False
    if case == "yama":
        assert checks[case]["measured"] == "no_evidence"
        assert checks[case]["error"] == {
            "type": "CalledProcessError",
            "argv": ["cat", "/proc/sys/kernel/yama/ptrace_scope"],
        }


def test_json_out_is_printed_first_and_written_privately(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / "target").write_text("keep")
    (tmp_path / "link.json").symlink_to(tmp_path / "target")
    public = tmp_path / "public"
    public.mkdir(mode=0o755)
    public.chmod(0o755)
    for destination in (
        tmp_path / "missing" / "out.json",
        tmp_path / "link.json",
        public / "out.json",
    ):
        assert run_unit(tmp_path, Commands(), "--json-out", str(destination)) == 1
        captured = capsys.readouterr()
        assert not json.loads(captured.out)["checks"]["json_output"]["passed"]
    assert (tmp_path / "target").read_text() == "keep"
    assert not (public / "out.json").exists()
    run_unit(tmp_path, Commands(), "--json-out", str(tmp_path / "out.json"))
    assert (tmp_path / "out.json").stat().st_mode & 0o777 == 0o600


def test_loads_end_on_their_own() -> None:
    usage = runpy.run_path(str(ROOT / "prove_host_usage.py"))
    bodies = [usage["BUSY"], usage["spinners"](2), usage["holder"](MIB, True)]
    for body in bodies:
        code = usage["program"](body.replace("/proof/cache", os.devnull), 1)
        subprocess.run([sys.executable, "-I", "-c", code], timeout=15, check=True)


def test_exit_fault_really_stops_the_container(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runner = Commands()

    run_usage(capsys, runner)
    assert ["docker", "stop", CONTAINER] in runner.calls


def test_usage_passes_and_limits_the_load(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runner = Commands()
    runner.exec_latency = 2
    code, result, stderr = run_usage(capsys, runner)
    checks = result["checks"]
    assert set(checks) == {
        "preflight",
        "run_lock",
        "cpu_single_core",
        "cpu_all_cores",
        "memory_with_cache",
        "printed_unit_precision",
        "container_exit_during_collection",
        "empty_and_partial_reads",
    }
    assert code == 0 and result["passed"], result
    assert all(item["passed"] for item in checks.values())
    assert result["not_applicable"] == ["node_exporter_cores"]
    assert checks["preflight"]["measured"]["cgroup_version"] == "2"
    assert checks["preflight"]["measured"]["rootless"] is False
    assert checks["preflight"]["measured"]["os"] == "Debian GNU/Linux 12"
    assert checks["memory_with_cache"]["measured"]["docker_counted_cache_bytes"] == (
        128 * MIB
    )
    dropped = {
        item["fault"]: item for item in checks["empty_and_partial_reads"]["measured"]
    }["ps_empty"]
    assert dropped["inventory_dropped"] is True and dropped["failed_marker"] == 0
    assert "1175 seconds" in stderr
    faults = {
        item["fault"]: item for item in checks["empty_and_partial_reads"]["measured"]
    }
    assert set(faults) == {"empty", "partial", "ps_empty", "ps_partial", "ps_error"}
    assert all(
        item["failed_marker"] == 1 for key, item in faults.items() if key != "ps_empty"
    )
    assert ["docker", "stop", CONTAINER] in runner.calls
    assert checks["cpu_single_core"]["measured"]["cgroup_cpu_percent"] == 100
    precision = checks["printed_unit_precision"]["measured"]
    assert precision["units"] == ["MiB", "GiB"]
    assert precision["known_delta_bytes"] == 64 * MIB
    for create in (call for call in runner.calls if call[1:2] == ["create"]):
        for flag, value in {
            "--memory": "1536m",
            "--memory-swap": "1536m",
            "--oom-score-adj": "1000",
            "--network": "none",
            "--cap-drop": "ALL",
            "--user": "65534:65534",
            "--security-opt": "no-new-privileges",
            "--cpu-shares": "2",
            "--cpus": "2"
            if "cpu_all_cores" in create[create.index("--name") + 1]
            else "1",
        }.items():
            assert create[create.index(flag) + 1] == value
        assert "--read-only" in create
        assert "io.metricsbook.proof=host_usage" in create
        assert "--health-cmd" not in create
        assert any(part.startswith("io.metricsbook.proof_run=") for part in create)
        lifetime = int(create[-1].split("end = time.monotonic() + ")[1].splitlines()[0])
        assert 1 <= lifetime <= 121
    assert runner.live == set()


MEMORY_CASES = ("memory_with_cache", "printed_unit_precision")
LOW_MEMORY = "MemAvailable: 1048576 kB\n"


@pytest.mark.parametrize(
    ("zero", "failing"),
    [
        ("stats", ("cpu_single_core", "cpu_all_cores", *MEMORY_CASES)),
        ("cgroup", ("cpu_single_core", "cpu_all_cores", *MEMORY_CASES)),
        ("load", MEMORY_CASES),
    ],
)
def test_usage_measurements_that_miss_the_load_fail(
    zero: str, failing: tuple[str, ...], capsys: pytest.CaptureFixture[str]
) -> None:
    code, result, _ = run_usage(capsys, Commands(zero=zero))
    assert code == 1
    for name in failing:
        assert result["checks"][name]["passed"] is False, name


@pytest.mark.parametrize(
    ("problem", "arguments", "meminfo", "runner"),
    [
        ("seconds", ["--seconds", "121"], MEMINFO, Commands()),
        ("MemAvailable", [], LOW_MEMORY, Commands()),
        ("stack", [], MEMINFO, Commands(stack="demo")),
        ("cgroup", [], MEMINFO, Commands(CgroupVersion="1")),
        ("rootless", [], MEMINFO, Commands(SecurityOptions=["name=rootless"])),
    ],
)
def test_usage_refuses_before_starting_a_load(
    problem: str,
    arguments: list[str],
    meminfo: str,
    runner: Commands,
    capsys: pytest.CaptureFixture[str],
) -> None:
    code, result, _ = run_usage(capsys, runner, *arguments, meminfo=meminfo)
    measured = result["checks"]["preflight"]["measured"]
    assert code == 1
    assert any(problem in item for item in measured["problems"]), measured
    assert not any(call[1:2] == ["create"] for call in runner.calls)
    if problem == "MemAvailable":
        assert measured["mem_available_MiB"] == 1024
        assert measured["required_MiB"] == 2048
    if problem == "stack":
        assert run_usage(capsys, runner, "--allow-with-stack")[1]["checks"][
            "preflight"
        ]["passed"]


def test_usage_sweeps_only_its_own_leftovers(
    capsys: pytest.CaptureFixture[str],
) -> None:
    mine = Commands()
    mine.leftovers = [CONTAINER]
    assert run_usage(capsys, mine)[1]["checks"]["preflight"]["passed"]
    assert mine.calls.index(["docker", "rm", "--force", "--volumes", CONTAINER]) < next(
        i for i, call in enumerate(mine.calls) if call[1:2] == ["create"]
    )
    foreign = Commands()
    foreign.leftovers, foreign.label = [CONTAINER], ""
    code, result, _ = run_usage(capsys, foreign)
    assert code == 1 and result["checks"]["preflight"]["passed"] is False
    assert not any(call[1] in {"rm", "create"} for call in foreign.calls)


@pytest.mark.parametrize("reply", ["junk", "timeout"])
def test_usage_cleans_up_after_a_bad_create(
    reply: str, capsys: pytest.CaptureFixture[str]
) -> None:
    runner = Commands()
    runner.create = reply
    code, result, _ = run_usage(capsys, runner)
    assert code == 1 and result["checks"]["cpu_single_core"]["passed"] is False
    assert runner.live == set() and result["leftover_containers"] == []


@pytest.mark.parametrize("number", [signal.SIGTERM, signal.SIGHUP])
def test_usage_reports_after_a_signal(
    capsys: pytest.CaptureFixture[str], number: int
) -> None:
    runner = Commands()
    before = signal.getsignal(number)

    def run(argv: list[str]) -> str:
        if argv[0] == "sleep":
            os.kill(os.getpid(), number)
        return runner(argv)

    code, result, _ = run_usage(capsys, run, bound=runner)
    assert code == 1 and result["interrupted"] == signal.Signals(number).name
    assert runner.live == set()
    assert signal.getsignal(number) is before


@pytest.mark.parametrize("stage", ["startup", "load", "final"])
def test_usage_reports_a_container_that_cannot_be_removed(
    capsys: pytest.CaptureFixture[str],
    stage: str,
) -> None:
    runner = Commands()
    runner.leftovers = [CONTAINER] if stage == "startup" else []

    def run(argv: list[str]) -> str:
        if (
            stage == "final"
            and argv[1:2] == ["ps"]
            and "io.metricsbook.proof_run=" in " ".join(argv)
        ):
            return CONTAINER
        if stage != "final" and argv[1:2] == ["rm"]:
            raise subprocess.CalledProcessError(1, argv)
        return runner(argv)

    code, result, _ = run_usage(capsys, run, bound=runner)
    assert code == 1 and result["leftover_containers"] == [CONTAINER]
    if stage == "final":
        assert all(item["passed"] for item in result["checks"].values())
    if stage == "startup":
        assert not result["checks"]["preflight"]["passed"]
        assert not any(call[1:2] == ["create"] for call in runner.calls)


@pytest.mark.parametrize(
    ("url_result", "passes"),
    [(2, True), (4, False), ("down", False), ("missing", False)],
)
def test_node_exporter_must_agree_or_be_omitted(
    url_result: int | str,
    passes: bool,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def urlopen(url: str, timeout: int) -> io.BytesIO:
        if url_result == "down":
            raise urllib.error.URLError("refused")
        assert isinstance(url_result, int)
        return io.BytesIO(
            "".join(
                f'node_cpu_seconds_total{{cpu="{n}",mode="idle"}} 1\n'
                for n in range(url_result)
            ).encode()
        )

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    arguments = (
        []
        if url_result == "missing"
        else ["--node-exporter-url", "http://127.0.0.1:9100/metrics"]
    )
    code, result, _ = run_usage(capsys, Commands(), *arguments, exclude=False)
    if url_result in {"down", "missing"}:
        assert code == 1 and not result["checks"]["preflight"]["passed"]
        assert result["checks"]["preflight"]["refused"]["field"] == "node_exporter_url"
        return
    cores = result["checks"]["cpu_all_cores"]
    assert code == int(not passes) and cores["passed"] is passes
    assert cores["measured"]["node_exporter_cores"] == (
        "no_evidence" if url_result in {"down", "missing"} else url_result
    )
    assert "not_applicable" not in result or result["not_applicable"] == []


def test_headroom_is_checked_again_after_pull(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    real_read = Path.read_text
    pulled = False
    runner = Commands()

    def read(path: Path, *args: object, **kwargs: object) -> str:
        if str(path) == "/proc/meminfo":
            return LOW_MEMORY if pulled else MEMINFO
        return real_read(path)

    def run(argv: list[str]) -> str:
        nonlocal pulled
        if argv[1:2] == ["pull"]:
            pulled = True
        return runner(argv)

    monkeypatch.setattr(Path, "read_text", read)
    code, result, _ = run_usage(capsys, run, bound=runner, meminfo=None)
    assert code == 1
    assert not any(call[1:2] == ["create"] for call in runner.calls)
    assert result["checks"]["cpu_single_core"]["measured"]["mem_available_MiB"] == 1024


@pytest.mark.parametrize("script", ["prove_host_unit.py", "prove_host_usage.py"])
def test_unsafe_escape_requires_injected_runner(
    script: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def forbidden(*args: object, **kwargs: object) -> str:
        raise AssertionError("native subprocess must never run")

    monkeypatch.setattr(subprocess, "check_output", forbidden)
    module = runpy.run_path(str(ROOT / script))
    argv = ["--unsafe-dev-run"]
    if "unit" in script:
        argv += ["--project-name", "demo", "--textfiles", str(tmp_path)]
    assert module["main"](argv) == 1
    refusal = json.loads(capsys.readouterr().out)["refused"]
    assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
    assert refusal["field"] == "unsafe_dev_run" and refusal["value"] is True


def test_real_collector_bound_kills_stalled_stats(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    runner, killed = Commands(), []

    class Process:
        def __init__(
            self, argv: list[str], *, stdin: int, stdout: object, stderr: int
        ) -> None:
            self.argv, self.returncode = argv, 0
            if argv[1] == "stats":
                assert runner.live
                self.returncode = None
            else:
                stdout.write(runner(argv).encode())

        def __enter__(self) -> object:
            return self

        def __exit__(self, *args: object) -> None:
            pass

        def poll(self) -> int | None:
            return self.returncode

        def kill(self) -> None:
            killed.append(self.argv)
            self.returncode = -9

        def wait(self) -> int:
            return self.returncode

    monkeypatch.setattr(subprocess, "Popen", Process)
    ticks = itertools.count(0, 2)
    monkeypatch.setattr(time, "monotonic", lambda: next(ticks))
    monkeypatch.setattr(time, "sleep", lambda value: None)
    code, result, _ = run_usage(capsys, runner, real_bound=True)
    assert code == 1 and not result["checks"]["cpu_single_core"]["passed"]
    assert killed and not runner.live


def test_bad_sweep_reply_still_reports_json(capsys: pytest.CaptureFixture[str]) -> None:
    runner = Commands()
    runner.leftovers = ["--help"]
    code, result, _ = run_usage(capsys, runner)
    assert code == 1 and not result["checks"]["preflight"]["passed"]
    assert not any(call[1:2] == ["rm"] for call in runner.calls)
    refusal = result["checks"]["preflight"]["refused"]
    assert refusal["field"] == "container_id"
    assert refusal["value"]["canonical"] is False


def test_stdout_precedes_the_output_write(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    # Linux's TemporaryFile retries with mkstemp after its O_TMPFILE open
    # fails, so the write path may reach os.open more than once.
    printed: list[str] = []

    def fail(*args: object) -> int:
        printed.append(capsys.readouterr().out)
        raise OSError("not writable")

    monkeypatch.setattr(os, "open", fail)
    assert module["finish"]({}, str(tmp_path / "proof.json")) == 1
    assert json.loads(printed[0])["passed"] is True


@pytest.mark.parametrize(
    ("fault", "kind", "argv"),
    [
        ("stats_list", "TypeError", ["docker", "stats"]),
        ("stats_numeric", "AttributeError", ["docker", "stats"]),
        ("cpu_numeric", "AttributeError", ["docker", "stats"]),
        ("info_null", "TypeError", ["docker", "info"]),
        ("clock_stuck", "ZeroDivisionError", ["docker", "exec"]),
    ],
)
def test_malformed_evidence_still_prints_json(
    fault: str, kind: str, argv: list[str], capsys: pytest.CaptureFixture[str]
) -> None:
    runner = Commands()

    def run(command: list[str]) -> str:
        output = runner(command)
        if command[1:2] == ["info"] and fault == "info_null":
            return "null"
        if command[1:2] == ["stats"] and command[-2] == "json":
            if fault == "stats_list":
                return "[]"
            if fault == "stats_numeric":
                return '{"MemUsage":123,"CPUPerc":0}'
            if fault == "cpu_numeric":
                return '{"MemUsage":"10MiB / 1.5GiB","CPUPerc":0}'
        if command[1:2] == ["exec"] and fault == "clock_stuck":
            return output.rsplit(" ", 1)[0] + " 0"
        return output

    code, result, _ = run_usage(capsys, run)
    failed = result["checks"][
        "preflight" if fault == "info_null" else "cpu_single_core"
    ]
    assert code == 1 and not result["passed"] and not runner.live
    assert failed["measured"] == "no_evidence"
    assert failed["error"] == {"type": kind, "argv": argv}


@pytest.mark.parametrize(
    ("fault", "case"),
    [
        ("no_cache", "memory_with_cache"),
        ("precision_text", "printed_unit_precision"),
        ("precision_anon", "printed_unit_precision"),
    ],
)
def test_independent_memory_evidence_must_agree(
    fault: str, case: str, capsys: pytest.CaptureFixture[str]
) -> None:
    runner = Commands()

    def run(argv: list[str]) -> str:
        output = runner(argv)
        if argv[1:2] == ["create"]:
            cpu, anon, *_ = runner.shape
            if fault == "no_cache":
                runner.shape = (cpu, anon, 0, 0)
        if "precision_high" in runner.case:
            if fault == "precision_text" and argv[1:2] == ["stats"]:
                return output.replace(
                    printed(runner.shape[1]), printed(runner.shape[1] + 8 * MIB)
                )
            if fault == "precision_anon" and argv[1:2] == ["exec"]:
                fields = output.split()
                fields[1] = str(float(fields[1]) + 8 * MIB)
                return " ".join(fields)
        return output

    code, result, _ = run_usage(capsys, run)
    assert code == 1 and not result["checks"][case]["passed"]


def test_precision_polls_anon_and_ignores_page_tables(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runner, reads = Commands(), 0

    def run(argv: list[str]) -> str:
        nonlocal reads
        output = runner(argv)
        if argv[1:2] == ["create"]:
            reads = 0
        if argv[1:2] == ["exec"]:
            reads += 1
            fields = output.split()
            if runner.shape[1] > 900 * MIB:
                # Page tables affect memory.current independently of anon.
                fields[0] = str(
                    float(fields[0]) + (2 * MIB if runner.shape[1] > GIB else 0)
                )
                if reads < 4:
                    fields[1] = str(10 * MIB)
                elif runner.shape[1] > GIB:
                    fields[1] = str(float(fields[1]) + MIB // 2)
            return " ".join(fields)
        return output

    code, result, _ = run_usage(capsys, run)
    measured = result["checks"]["printed_unit_precision"]["measured"]
    assert code == 0, result
    assert measured["cgroup_delta_bytes"] == 64 * MIB + MIB // 2
    assert measured["cgroup_drift_bytes"] == MIB
    assert all(
        item["allocation_wait_seconds"] == 3 for item in measured["observations"]
    )


def test_incomplete_textfiles_fail(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    glob = Path.glob

    def paths(path: Path, pattern: str) -> Iterator[Path]:
        return (
            iter([path / ".inventory-leftover"])
            if pattern == ".inventory-*"
            else glob(path, pattern)
        )

    monkeypatch.setattr(Path, "glob", paths)
    code, result, _ = run_usage(capsys, Commands())
    assert code == 1
    assert not result["checks"]["container_exit_during_collection"]["passed"]
    assert not result["checks"]["empty_and_partial_reads"]["passed"]


@pytest.mark.parametrize("limit", ["", "0"])
def test_unit_refuses_missing_or_zero_limits(
    limit: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_textfiles(tmp_path, 0)
    runner = Commands()

    def run(argv: list[str]) -> str:
        if argv[1:2] == ["ps"] and not limit:
            return ""
        if argv[1:2] == ["inspect"] and "{{.HostConfig.Memory}}" in argv:
            return limit
        return runner(argv)

    assert run_unit(tmp_path, run) == 1
    assert not json.loads(capsys.readouterr().out)["checks"]["memory"]["passed"]


@pytest.mark.parametrize(
    ("script", "fault"),
    [
        (script, fault)
        for script in ("prove_host_unit.py", "prove_host_usage.py")
        for fault in (
            "trusted",
            "owner",
            "mode",
            "symlink",
            "parent_mode",
            "parent_symlink",
            "location",
            "collector_sibling",
            "common_sibling",
        )
        if "usage" in script or not fault.endswith("_sibling")
    ],
)
def test_root_install_guard(
    script: str,
    fault: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spec = importlib.util.spec_from_file_location("proof", ROOT / script)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    folder = (
        Path("/srv/untrusted")
        if fault == "location"
        else Path("/opt/metrics-book/host-metrics")
    )
    module.__file__ = str(folder / script)
    if "usage" in script:
        module.HERE = folder
    original_stat, original_load = Path.lstat, runpy.run_path
    paths = [
        folder / name for name in (script, "host_metrics.py", "prove_host_unit.py")
    ]
    trusted = {item for path in paths for item in (path, *path.parents)}
    target = folder if fault.startswith("parent") else paths[0]
    if fault.endswith("_sibling"):
        target = folder / (
            "host_metrics.py" if fault == "collector_sibling" else "prove_host_unit.py"
        )

    def metadata(path: Path, *args: object, **kwargs: object) -> os.stat_result:
        if path not in trusted:
            return original_stat(path)
        mode = stat.S_IFDIR | 0o755 if path.suffix != ".py" else stat.S_IFREG | 0o644
        if path == target and fault not in {"trusted", "location", "owner"}:
            mode = stat.S_IFLNK | 0o755 if "symlink" in fault else mode | 0o022
        return os.stat_result(
            (
                mode,
                0,
                0,
                1,
                1000 if path == target and fault == "owner" else 0,
                0,
                0,
                0,
                0,
                0,
            )
        )

    def load(path: str) -> dict[str, object]:
        return original_load(str(ROOT / Path(path).name))

    monkeypatch.setattr(Path, "lstat", metadata)
    monkeypatch.setattr(runpy, "run_path", load)
    runner = Commands()
    write_textfiles(tmp_path, 0)
    argv = (
        ["--project-name", "demo", "--textfiles", str(tmp_path)]
        if "unit" in script
        else ["--seconds", "1", "--node-exporter-not-applicable"]
    )
    kwargs = (
        {
            "bound": runner,
            "lock_directory": Path(tempfile.gettempdir()) / "host-proof-lock",
        }
        if "usage" in script
        else {}
    )
    code = module.main(argv, runner, meminfo=MEMINFO, **kwargs)
    result = json.loads(capsys.readouterr().out)
    assert code == (0 if fault == "trusted" else 1), result
    if fault != "trusted":
        assert result["refused"]["code"] == "script_not_root_owned"
        assert not runner.calls


@pytest.mark.parametrize("unsafe", ["symlink", "public", "owner"])
def test_startup_sweeps_only_private_proof_tempdirs(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    unsafe: str,
) -> None:
    stale = tmp_path / "mb_proof_abandoned"
    stale.mkdir(mode=0o700)
    (stale / "cache").write_bytes(b"proof")
    foreign = tmp_path / "unrelated"
    foreign.mkdir()
    alias = tmp_path / "mb_proof_alias"
    if unsafe == "symlink":
        alias.symlink_to(foreign, target_is_directory=True)
    else:
        alias.mkdir(mode=0o700 if unsafe == "owner" else 0o755)
        alias.chmod(0o700 if unsafe == "owner" else 0o755)
    if unsafe in {"owner", "symlink"}:
        original = Path.lstat

        def metadata(path: Path, *args: object, **kwargs: object) -> os.stat_result:
            result = list(original(path))
            if path == alias:
                if unsafe == "owner":
                    result[4] = os.getuid() + 1
                else:
                    result[0] = stat.S_IFLNK | 0o700
            return os.stat_result(result)

        monkeypatch.setattr(Path, "lstat", metadata)
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    runner = Commands()
    code, result, _ = run_usage(capsys, runner)
    assert code == 1 and not result["checks"]["preflight"]["passed"]
    refusal = result["checks"]["preflight"]["refused"]
    assert refusal["field"] == "temporary_path"
    assert refusal["value"]["path"] == str(alias)
    assert not stale.exists() and foreign.is_dir()
    assert alias.exists()
    assert not any(call[1:2] == ["create"] for call in runner.calls)


def test_test_run_keeps_outside_sweep_sentinel(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix="mb_proof_", dir=outside) as planted:
        marker = Path(planted) / "sentinel"
        marker.write_text("owned by this test")
        # Fail before invoking the sweep if isolation is removed.
        assert Path(tempfile.gettempdir()) == tmp_path
        assert run_usage(capsys, Commands())[0] == 0
        assert marker.exists()


@pytest.mark.parametrize("kind", ["cpu", "memory", "units"])
def test_printed_stats_are_independent_evidence(
    kind: str, capsys: pytest.CaptureFixture[str]
) -> None:
    runner = Commands()

    def run(argv: list[str]) -> str:
        result = runner(argv)
        if argv[1:2] != ["stats"]:
            return result
        if kind == "units" and "precision_high" in runner.case:
            return result.replace(
                printed(runner.shape[1]), f"{runner.shape[1] / MIB:.4g}MiB"
            )
        if argv[-2] == "json":
            stats = json.loads(result)
            if kind == "cpu":
                stats["CPUPerc"] = f"{runner.shape[0] + 40}%"
            elif kind == "memory":
                stats["MemUsage"] = "768MiB / 1.5GiB"
            return json.dumps(stats)
        return result

    code, result, _ = run_usage(capsys, run)
    case = {
        "cpu": "cpu_single_core",
        "memory": "memory_with_cache",
        "units": "printed_unit_precision",
    }[kind]
    assert code == 1 and not result["checks"][case]["passed"]


def test_precision_allows_page_table_drift_in_text(
    capsys: pytest.CaptureFixture[str],
) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_usage.py"))
    parse = module["printed"]
    for overhead in range(MIB, 16 * MIB, 4096):
        low, high = GIB - 32 * MIB + overhead, GIB + 32 * MIB + overhead + MIB // 2
        a, pa = parse(printed(low))
        b, pb = parse(printed(high))
        if pa + pb < abs(b - a - 64 * MIB) <= pa + pb + MIB:
            break
    else:
        raise AssertionError("No rounding boundary found")
    runner = Commands()

    def run(argv: list[str]) -> str:
        result = runner(argv)
        if argv[1:2] == ["create"] and "precision" in runner.case:
            cpu, anon, active, inactive = runner.shape
            runner.shape = (cpu, anon - 8 * MIB + overhead, active, inactive)
        if "precision_high" in runner.case:
            if argv[1:2] == ["exec"]:
                fields = result.split()
                fields[0] = str(float(fields[0]) + MIB // 2)
                return " ".join(fields)
            if argv[1:2] == ["stats"]:
                return result.replace(
                    printed(runner.shape[1]), printed(runner.shape[1] + MIB // 2)
                )
        return result

    code, result, _ = run_usage(capsys, run)
    assert code == 0, result
    measured = result["checks"]["printed_unit_precision"]["measured"]
    assert measured["precision_bytes"] < abs(
        measured["textfile_delta_bytes"] - 64 * MIB
    )


@pytest.mark.parametrize("fault", ["ps_empty", "ps_partial", "ps_error"])
def test_ps_fault_expectations_cannot_be_ignored(
    fault: str, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    original = runpy.run_path
    faults = iter(("exit", "empty", "partial", "ps_empty", "ps_partial", "ps_error"))

    def load(path: str) -> dict[str, object]:
        module = original(path)
        if Path(path).name != "host_metrics.py":
            return module
        collect = module["collect"]

        def observed(
            directory: Path, project: str, run: Callable[[list[str]], str]
        ) -> bool:
            result = collect(directory, project, run)
            if run.__name__ == "interfered" and next(faults) == fault:
                if fault == "ps_empty":
                    (directory / "metrics_book_host_status.prom").write_text(
                        "metrics_book_host_inventory_failed 1\n"
                    )
                else:
                    (directory / "metrics_book_host.prom").write_text("")
                return False
            return result

        module["collect"] = observed
        return module

    monkeypatch.setattr(runpy, "run_path", load)
    code, result, _ = run_usage(capsys, Commands())
    assert code == 1 and not result["checks"]["empty_and_partial_reads"]["passed"]


@pytest.mark.parametrize("script", ["unit", "usage"])
@pytest.mark.parametrize("problem", ["owner", "mode", "symlink"])
def test_output_refuses_before_commands(
    script: str,
    problem: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder = tmp_path / "output"
    folder.mkdir(mode=0o700)
    destination = folder / "result.json"
    if problem == "mode":
        folder.chmod(0o755)
    if problem == "symlink":
        destination.symlink_to(tmp_path / "untouched")
    original = Path.lstat

    def metadata(path: Path, *args: object, **kwargs: object) -> os.stat_result:
        result = list(original(path))
        if path == folder and problem == "owner":
            result[4] = os.getuid() + 1
        return os.stat_result(result)

    monkeypatch.setattr(Path, "lstat", metadata)
    runner = Commands()
    if script == "unit":
        write_textfiles(tmp_path, 0)
        code = run_unit(tmp_path, runner, "--json-out", str(destination))
        result = json.loads(capsys.readouterr().out)
    else:
        code, result, _ = run_usage(capsys, runner, "--json-out", str(destination))
    assert code == 1 and not runner.calls
    failure = result["checks"]["json_output"]
    value = failure["measured"]
    assert value["owner_uid"] == os.getuid() + (problem == "owner")
    assert value["mode"] == ("0o755" if problem == "mode" else "0o700")
    assert "install -d -m 0700" in failure["refused"]["suggestion"]


def test_url_refuses_before_loads(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    def unreachable(url: str, timeout: int) -> None:
        raise urllib.error.URLError("not reachable")

    monkeypatch.setattr(urllib.request, "urlopen", unreachable)
    runner = Commands()
    code, result, _ = run_usage(
        capsys, runner, "--node-exporter-url", "http://127.0.0.1:9100/metrics"
    )
    assert code == 1 and not any(call[1:2] == ["create"] for call in runner.calls)
    refusal = result["checks"]["preflight"]["refused"]
    assert refusal["field"] == "node_exporter_url"
    assert "docker compose ps -q node_exporter" in refusal["suggestion"]
    assert "http://IP:9100/metrics" in refusal["suggestion"]


def test_lock_protects_peer_and_releases_after_kill(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    ready = tmp_path / "ready"
    lock = tmp_path / "host-proof-lock"
    output = tmp_path / "peer.json"
    program = r"""import importlib.util, os, runpy, sys, tempfile, time
from pathlib import Path
tempfile.tempdir = sys.argv[1]
spec = importlib.util.spec_from_file_location("proof_tests", sys.argv[2])
tests = importlib.util.module_from_spec(spec); spec.loader.exec_module(tests)
runner = tests.Commands()
def run(argv):
    if argv[1:2] == ["pull"]:
        Path(sys.argv[3]).write_text("ready")
        time.sleep(3600)
    return runner(argv)
module = runpy.run_path(str(tests.ROOT / "prove_host_usage.py"))
raise SystemExit(module["main"](
    ["--unsafe-dev-run", "--seconds", "1", "--node-exporter-not-applicable",
     "--json-out", sys.argv[5]],
    run, bound=runner, meminfo=tests.MEMINFO,
    lock_directory=Path(sys.argv[4])))
"""
    with subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-c",
            program,
            str(tmp_path),
            __file__,
            str(ready),
            str(lock),
            str(output),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ) as peer:
        try:
            deadline = time.monotonic() + 120
            while (
                not ready.exists()
                and peer.poll() is None
                and time.monotonic() < deadline
            ):
                time.sleep(0.02)
            assert ready.exists(), (
                peer.communicate(timeout=1)
                if peer.poll() is not None
                else "peer not ready"
            )
            directories = list(tmp_path.glob("mb_proof_*"))
            assert directories
            runner = Commands()
            code, result, _ = run_usage(
                capsys, runner, "--json-out", str(output), lock_directory=lock
            )
            assert code == 1 and not runner.calls
            assert result["checks"]["run_lock"]["measured"]["busy"] is True
            assert all(path.exists() for path in directories) and peer.poll() is None
            assert not output.exists()
        finally:
            if peer.poll() is None:
                peer.kill()
            peer.wait(timeout=10)
        assert run_usage(capsys, Commands(), lock_directory=lock)[0] == 0
        assert not any(path.exists() for path in directories)


@pytest.mark.parametrize("problem", ["symlink", "folder_symlink", "public"])
def test_lock_refuses_unsafe_path(
    problem: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    folder = tmp_path / "host-proof-lock"
    folder.mkdir(mode=0o700)
    target = tmp_path / "target"
    target.write_text("keep")
    target.chmod(0o600)
    if problem == "symlink":
        (folder / "usage.lock").symlink_to(target)
    elif problem == "folder_symlink":
        folder.rmdir()
        foreign = tmp_path / "foreign"
        foreign.mkdir(mode=0o700)
        folder.symlink_to(foreign, target_is_directory=True)
    else:
        folder.chmod(0o755)
    runner = Commands()
    code, result, _ = run_usage(capsys, runner, lock_directory=folder)
    assert code == 1 and not runner.calls
    assert not result["checks"]["run_lock"]["passed"]
    assert target.read_text() == "keep"


def test_cleanup_explains_foreign_container_refusal(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runner = Commands()

    def run(argv: list[str]) -> str:
        if argv[1:2] == ["ps"] and "io.metricsbook.proof_run=" in " ".join(argv):
            runner.label = "foreign"
            return CONTAINER
        return runner(argv)

    code, result, _ = run_usage(capsys, run)
    assert code == 1
    assert result["cleanup_refused"]["field"] == "container_owner"
    assert result["cleanup_refused"]["value"] == {
        "container_id": CONTAINER,
        "owner_label_matches": False,
    }


@pytest.mark.parametrize("bug", ["scale", "offset"])
def test_absolute_precision_rejects_copied_collector_bug(
    bug: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = (ROOT / "host_metrics.py").read_text()
    old = "memory = int(" if bug == "offset" else "Decimal(sample[3])"
    new = (
        "memory = 5 * 1024**2 + int("
        if bug == "offset"
        else 'Decimal("0.97") * Decimal(sample[3])'
    )
    assert old in source
    copied = tmp_path / "collector.py"
    copied.write_text(source.replace(old, new, 1))
    original = runpy.run_path

    def load(path: str) -> dict[str, object]:
        return original(str(copied) if Path(path).name == "host_metrics.py" else path)

    monkeypatch.setattr(runpy, "run_path", load)
    code, result, _ = run_usage(capsys, Commands())
    assert code == 1 and not result["checks"]["printed_unit_precision"]["passed"]


@pytest.mark.parametrize(
    ("url", "kind"),
    [
        ("http://127.0.0.1:abc/metrics", "ValueError"),
        ("http://127.0.0.1:9101/metrics", "BadStatusLine"),
        ("file://node/metrics", "ValueError"),
        ("http://test:placeholder@node/metrics", "ValueError"),
        ("http://node/empty", "ValueError"),
    ],
)
def test_url_edges_refuse_before_loads(
    url: str,
    kind: str,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def open_url(value: str, timeout: int) -> io.BytesIO:
        if "9101" in value or ":abc" in value:
            raise http.client.BadStatusLine("not HTTP")
        return io.BytesIO(
            b"# no samples\n"
            if value.endswith("empty")
            else (
                b'node_cpu_seconds_total{cpu="0"} 1\n'
                b'node_cpu_seconds_total{cpu="1"} 1\n'
            )
        )

    monkeypatch.setattr(urllib.request, "urlopen", open_url)
    runner = Commands()
    code, result, _ = run_usage(capsys, runner, "--node-exporter-url", url)
    assert code == 1 and not any(c[1:2] == ["create"] for c in runner.calls)
    failure = result["checks"]["preflight"]
    assert failure["refused"]["field"] == "node_exporter_url"
    assert failure["measured"]["error"] == kind
    if ":abc" in url:
        assert failure["measured"]["address"] == "127.0.0.1:abc"
    assert "placeholder" not in json.dumps(result)


@pytest.mark.parametrize("script", ["unit", "usage"])
@pytest.mark.parametrize("problem", ["read_only", "empty"])
def test_output_creation_is_proved_before_commands(
    script: str,
    problem: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder = tmp_path / "output"
    folder.mkdir(mode=0o700)
    original = os.open

    def open_file(
        path: str | os.PathLike[str],
        flags: int,
        mode: int = 0o777,
        *,
        dir_fd: int | None = None,
    ) -> int:
        if problem == "read_only" and (
            Path(path) == folder or Path(path).parent == folder
        ):
            raise OSError(errno.EROFS, "read-only test filesystem")
        return original(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(os, "open", open_file)
    target = "" if problem == "empty" else str(folder / "proof.json")
    runner = Commands()
    if script == "usage":
        code, result, _ = run_usage(capsys, runner, "--json-out", target)
    else:
        write_textfiles(tmp_path, 0)
        code = run_unit(tmp_path, runner, "--json-out", target)
        result = json.loads(capsys.readouterr().out)
    assert code == 1 and not runner.calls
    value = result["checks"]["json_output"]["measured"]
    assert value["path"] == target
    if problem == "read_only":
        assert value["errno"] == errno.EROFS


@pytest.mark.parametrize(
    "problem", ["folder_owner", "file_owner", "file_mode", "file_type", "hardlink"]
)
def test_lock_metadata_refusals(
    problem: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder = tmp_path / "lock"
    folder.mkdir(mode=0o700)
    lock = folder / "usage.lock"
    lock.touch(mode=0o600)
    if problem == "file_mode":
        lock.chmod(0o644)
    if problem == "hardlink":
        os.link(lock, tmp_path / "linked")
    folder_inode, file_inode = folder.stat().st_ino, lock.stat().st_ino
    original = os.fstat

    def metadata(fd: int) -> os.stat_result:
        values = list(original(fd))
        if problem == "folder_owner" and values[1] == folder_inode:
            values[4] = os.getuid() + 1
        if problem == "file_owner" and values[1] == file_inode:
            values[4] = os.getuid() + 1
        if problem == "file_type" and values[1] == file_inode:
            values[0] = stat.S_IFIFO | 0o600
        return os.stat_result(values)

    monkeypatch.setattr(os, "fstat", metadata)
    runner = Commands()
    code, result, _ = run_usage(capsys, runner, lock_directory=folder)
    assert code == 1 and not runner.calls
    failure = result["checks"]["run_lock"]
    assert "error" not in failure["measured"]
    assert "root" in failure["refused"]["suggestion"]
    assert (
        "0700" in failure["refused"]["suggestion"]
        and "0600" in failure["refused"]["suggestion"]
    )
    if problem == "file_type":
        assert failure["measured"]["file_type"] == "fifo"
    if problem == "hardlink":
        assert failure["measured"]["file_links"] == 2


def test_default_lock_stays_under_run(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    original, recorded = Path.mkdir, []

    def mkdir(path: Path, *args: object, **kwargs: object) -> None:
        if path.name == "metrics-book-host-proof":
            recorded.append(path)
            raise PermissionError("test intercepts the default path")
        original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "mkdir", mkdir)
    module = runpy.run_path(str(ROOT / "prove_host_usage.py"))
    runner = Commands()
    assert (
        module["main"](
            ["--unsafe-dev-run", "--seconds", "1", "--node-exporter-not-applicable"],
            runner,
            bound=runner,
            meminfo=MEMINFO,
        )
        == 1
    )
    result = json.loads(capsys.readouterr().out)
    assert recorded == [Path("/run/metrics-book-host-proof")]
    assert "root" in result["checks"]["run_lock"]["refused"]["suggestion"]


def test_lock_held_during_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    original = runpy.run_path

    def load(path: str) -> dict[str, object]:
        module = original(path)
        if Path(path).name == "prove_host_unit.py":
            finish = module["finish"]

            def output(*args: object, **kwargs: object) -> int:
                with (
                    (tmp_path / "host-proof-lock" / "usage.lock").open() as handle,
                    pytest.raises(BlockingIOError),
                ):
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return finish(*args, **kwargs)

            module["finish"] = output
        return module

    monkeypatch.setattr(runpy, "run_path", load)
    assert run_usage(capsys, Commands())[0] == 0


def test_tmpfs_refuses_before_loads(capsys: pytest.CaptureFixture[str]) -> None:
    runner = Commands()

    def run(argv: list[str]) -> str:
        return "tmpfs" if argv[0] == "stat" and "-f" in argv else runner(argv)

    code, result, _ = run_usage(capsys, run)
    assert code == 1 and not any(c[1:2] == ["create"] for c in runner.calls)
    failure = result["checks"]["preflight"]
    assert failure["refused"]["field"] == "temporary_filesystem"
    assert failure["measured"]["type"] == "tmpfs"
    assert "TMPDIR" in failure["refused"]["suggestion"]


@pytest.mark.parametrize(
    ("case", "value", "passes"),
    [
        ("unit_active", "exit-code", False),
        ("textfile_fresh", 119, True),
        ("textfile_fresh", 120, False),
        ("textfile_fresh", -1, False),
        ("disk", 10 * GIB - 1, False),
        ("disk", 10 * GIB, True),
        ("memory", 7936, True),
        ("memory", 7937, False),
        ("hardening_score", "4.9", True),
        ("hardening_score", "5.0", False),
        ("hardening_score", "5.1", False),
    ],
)
def test_unit_rule_boundaries(
    case: str,
    value: str | int,
    passes: bool,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    write_textfiles(tmp_path, 0)
    runner = Commands()
    if case == "textfile_fresh":
        monkeypatch.setattr(time, "time", lambda: 2000)
        os.utime(
            tmp_path / "metrics_book_host.prom", (2000 - int(value), 2000 - int(value))
        )

    def run(argv: list[str]) -> str:
        if case == "unit_active" and argv[:2] == ["systemctl", "show"]:
            return str(value)
        if case == "disk" and argv[0] == "df":
            return f"Size Avail\n99999999999 {value}"
        if case == "memory" and "{{.HostConfig.Memory}}" in argv:
            return str(int(value) * MIB)
        if case == "hardening_score" and argv[0] == "systemd-analyze":
            return f"Overall exposure level: {value} OK"
        return runner(argv)

    code = run_unit(tmp_path, run)
    result = json.loads(capsys.readouterr().out)
    assert code == int(not passes) and result["checks"][case]["passed"] is passes


@pytest.mark.parametrize("case", ["memory_with_cache", "printed_unit_precision"])
def test_allocation_floors_hold_after_readiness(
    case: str, capsys: pytest.CaptureFixture[str]
) -> None:
    runner, reads = Commands(), 0

    def run(argv: list[str]) -> str:
        nonlocal reads
        result = runner(argv)
        if argv[1:2] == ["create"]:
            reads = 0
        if argv[1:2] == ["exec"]:
            reads += 1
            if reads == 2 and (
                runner.case.startswith("mb_proof_" + case)
                or (case == "printed_unit_precision" and "precision_" in runner.case)
            ):
                fields = result.split()
                fields[1] = str(float(fields[1]) - 64 * MIB)
                return " ".join(fields)
        return result

    code, result, _ = run_usage(capsys, run)
    assert code == 1 and not result["checks"][case]["passed"]


def test_precision_rejects_fourfold_text_drift(
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    original = runpy.run_path
    runner = Commands()

    def load(path: str) -> dict[str, object]:
        module = original(path)
        if Path(path).name == "host_metrics.py":
            collect = module["collect"]

            def shifted(
                directory: Path, project: str, run: Callable[[list[str]], str]
            ) -> bool:
                result = collect(directory, project, run)
                if "precision_" in runner.case:
                    file = directory / "metrics_book_host_usage.prom"
                    lines = file.read_text().splitlines()
                    for i, line in enumerate(lines):
                        if line.startswith("metrics_book_container_memory_bytes"):
                            name, number = line.split()
                            offset = (
                                5
                                * MIB
                                // 4
                                * (1 if "precision_high" in runner.case else -1)
                            )
                            lines[i] = f"{name} {float(number) + offset}"
                    file.write_text("\n".join(lines) + "\n")
                return result

            module["collect"] = shifted
        return module

    monkeypatch.setattr(runpy, "run_path", load)
    code, result, _ = run_usage(capsys, runner)
    assert code == 1 and not result["checks"]["printed_unit_precision"]["passed"]


def test_interrupt_at_bound_stops_further_loads(
    capsys: pytest.CaptureFixture[str],
) -> None:
    runner, sent = Commands(), False

    def bound(argv: list[str]) -> str:
        nonlocal sent
        if not sent:
            sent = True
            os.kill(os.getpid(), signal.SIGTERM)
        return runner(argv)

    code, result, _ = run_usage(capsys, runner, bound=bound)
    assert code == 1 and result["interrupted"] == "SIGTERM"
    assert len([c for c in runner.calls if c[1:2] == ["create"]]) == 1
    assert "cpu_single_core" not in result["checks"]


def test_save_rechecks_parent_mode(tmp_path: Path) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    target = tmp_path / "result.json"
    assert module["output_ready"](str(target))[1]
    tmp_path.chmod(0o755)
    assert module["save"](str(target), "proof") is False
    assert not target.exists()


def test_save_never_follows_raced_symlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    target = tmp_path / "target"
    target.write_text("keep")
    output = tmp_path / "result.json"
    original = tempfile.TemporaryFile

    @contextlib.contextmanager
    def probe(*args: object, **kwargs: object) -> Iterator[object]:
        with original(*args, **kwargs) as file:
            yield file
        output.symlink_to(target)

    monkeypatch.setattr(tempfile, "TemporaryFile", probe)
    assert module["save"](str(output), "proof") is False
    assert target.read_text() == "keep"


def test_output_parent_symlink_is_refused_regardless_of_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    folder = tmp_path / "folder"
    folder.mkdir(mode=0o700)
    alias = tmp_path / "alias"
    alias.symlink_to(folder, target_is_directory=True)
    original = Path.lstat

    def metadata(path: Path, *args: object, **kwargs: object) -> os.stat_result:
        values = list(original(path))
        if path == alias:
            values[0] = stat.S_IFLNK | 0o700
        return os.stat_result(values)

    monkeypatch.setattr(Path, "lstat", metadata)
    with pytest.raises(module["ProofRefusalError"]):
        module["output_ready"](str(alias / "result.json"))


def test_output_parent_file_is_refused(tmp_path: Path) -> None:
    module = runpy.run_path(str(ROOT / "prove_host_unit.py"))
    parent = tmp_path / "file"
    parent.touch(mode=0o700)
    with pytest.raises(module["ProofRefusalError"]) as refusal:
        module["output_ready"](str(parent / "result.json"))
    assert refusal.value.refusal["value"]["errno"] == errno.ENOTDIR
