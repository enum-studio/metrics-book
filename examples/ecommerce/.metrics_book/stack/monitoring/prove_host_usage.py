"""Measure collector accuracy using disposable loads, never production containers.

The script holds Docker authority, so it refuses to start unless it, the two
scripts it loads and every parent directory are owned by root and not group or
other writable. Run it only from the root-owned path where the host install
puts it, never from a project copy. Requires Python 3.11 or newer:
/usr/bin/python3 -I /opt/metrics-book/host-metrics/prove_host_usage.py \
  --seconds 120 --allow-with-stack --node-exporter-url URL --json-out FILE
The plan is printed to stderr before work: three loads of --seconds (1 to
120), two one-second samples crossing the MiB/GiB boundary, up to 30 seconds
for each of three allocations, a 900-second pull and 180 seconds for setup.
Every start requires at least 2 GiB MemAvailable: a 1.5 GiB cap plus a
0.5 GiB margin. Swap is disabled and
OOM score 1000 makes the proof the first kill candidate. A running compose
stack requires --allow-with-stack. Each load exits at a monotonic deadline
of --seconds plus 120 seconds, even after host SIGKILL. Startup removes only
containers carrying this script's ownership label and private mb_proof_*
temporary directories. It holds an exclusive lock for the whole run in
/run/metrics-book-host-proof/usage.lock, inside an owned mode 0700 directory.
Neither the lock directory nor the lock file may be a symlink. A live peer
refuses before any sweep; a killed peer releases the lock for the next sweep.
Cgroup v1 and rootless Docker are recorded as not proven and refuse loads.
Check --node-exporter-url before any load. From the project's compose folder,
get its internal IP with:
docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  "$(docker compose ps -q node_exporter)"
Then pass --node-exporter-url http://IP:9100/metrics. Compose does not publish
node_exporter on the host. Missing/unreachable evidence refuses before loads
unless --node-exporter-not-applicable explicitly excludes that comparison.
The exclusion is listed in JSON. Successful empty ps means no running project
containers and requires marker 0. Failed or truncated ps requires marker 1.
--json-out is checked before any loads: use a new file in a directory owned
by the executing user with mode 0700. Stdout is printed before writing it.
--unsafe-dev-run requires an injected runner
and is only for tests with fake Docker calls.

To confirm on the first run on the VM, because the tests fake them: docker
exec reads cgroup v2 memory.stat and cpu.stat; docker stats prints memory as
usage minus inactive_file; stopped containers may print 0B / 0B; docker inspect
of a stopped container succeeds. Temporary tmpfs/ramfs is refused before
loads. Set TMPDIR to a private
disk-backed folder; shmem cannot prove the active/inactive_file comparison.
Confirm Python 3.11+: 3.9 cannot load annotations and 3.10 cannot parse Z timestamps.
The host reaching the internal-network IP is an assumption. Also confirm
THP=always against the 1 MiB drift allowance, cpu.weight 1 with the stack up
against the 15-point CPU rule, tmpfs /tmp accounting, and Docker's real formats.
"""

import argparse
import fcntl
import http.client
import json
import os
import re
import runpy
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from collections.abc import Callable
from functools import partial
from pathlib import Path
from uuid import uuid4

HERE = Path(__file__).resolve().parent
IMAGE = (
    "python:3.13-slim@sha256:"
    "d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962"
)
EXPORTER_RECIPE = (
    "Get IP with docker inspect --format '{{range .NetworkSettings.Networks}}"
    '{{.IPAddress}}{{end}}\' "$(docker compose ps -q node_exporter)"; '
    "then pass --node-exporter-url http://IP:9100/metrics"
)
SCRIPT_LABEL = "io.metricsbook.proof=host_usage"
STACK_LABEL = "com.docker.compose.project"
LIMIT_MIB, MARGIN_MIB, MAX_SECONDS, SETUP_SECONDS = 1536, 512, 120, 180
CACHE_LOAD, STEP = 256 * 1024**2, 32 * 1024**2
DRIFT_BYTES, READY_SECONDS = 1024**2, 30
SERVICE, PROOF = "metrics_book_container_", '{service="proof"}'
BUSY = "while time.monotonic() < end:\n    pass\n"
IDLE = "time.sleep(max(0, end - time.monotonic()))\n"
CGROUP = (
    "import time; from pathlib import Path as P; "
    "stat = lambda n: dict(x.split() for x in P(n).read_text().splitlines()); "
    "m, c = stat('/sys/fs/cgroup/memory.stat'), stat('/sys/fs/cgroup/cpu.stat'); "
    "print(P('/sys/fs/cgroup/memory.current').read_text().strip(), m['anon'], "
    "m['active_file'], m['inactive_file'], c['usage_usec'], time.monotonic())"
)


class HeadroomError(ValueError):
    pass


class SignalReceivedError(Exception):
    pass


def program(body: str, lifetime: int) -> str:
    return f"import time\nend = time.monotonic() + {lifetime}\n{body}"


def spinners(cores: int) -> str:
    fork = f"for _ in range({cores} - 1):\n    if not os.fork():\n        break\n"
    return f"import os\n{fork}{BUSY}"


def holder(size: int, file: bool = False) -> str:
    write = "open('/proof/cache', 'wb').write(a)\n" if file else ""
    return f"a = b'\\x01' * {size}\n{write}{IDLE}"


def untrusted(*paths: Path) -> str | None:
    for path in paths:
        for item in (path.absolute(), *path.absolute().parents):
            try:
                info = item.lstat()
                if item.is_symlink() or info.st_uid != 0 or info.st_mode & 0o022:
                    return str(item)
            except OSError:
                return str(item)
    return None


def printed(value: str) -> tuple[float, float]:
    match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(B|KiB|MiB|GiB|TiB)", value)
    if match is None:
        raise ValueError("Invalid Docker memory unit")
    number, unit = match.groups()
    scale = 1024 ** ("B", "KiB", "MiB", "GiB", "TiB").index(unit)
    decimals = len(number.partition(".")[2])
    return float(number) * scale, scale * 10**-decimals / 2


def exporter_cores(url: str) -> int:
    endpoint = urllib.parse.urlsplit(url)
    if endpoint.scheme not in {"http", "https"} or endpoint.username is not None:
        raise ValueError("Use a credential-free HTTP metrics endpoint")
    _ = endpoint.port  # Reject malformed ports before opening a connection.
    with urllib.request.urlopen(url, timeout=5) as response:
        body = response.read(1024 * 1024).decode()
    cpus = re.findall(r'node_cpu_seconds_total\{[^\n]*?cpu="([^"\n]+)"', body)
    if not cpus:
        raise ValueError("No node_cpu_seconds_total samples")
    return len(set(cpus))


def main(
    argv: list[str] | None = None,
    run: Callable[[list[str]], str] | None = None,
    *,
    bound: Callable[[list[str]], str] | None = None,
    meminfo: str | None = None,
    lock_directory: Path | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=120)
    parser.add_argument("--node-exporter-url")
    parser.add_argument("--node-exporter-not-applicable", action="store_true")
    parser.add_argument("--allow-with-stack", action="store_true")
    parser.add_argument("--json-out")
    parser.add_argument("--unsafe-dev-run", action="store_true")
    options = parser.parse_args(argv)
    siblings = (HERE / "prove_host_unit.py", HERE / "host_metrics.py")
    path = untrusted(Path(__file__), *siblings)
    if Path("/opt/metrics-book/host-metrics") != HERE:
        path = str(Path(__file__))
    unsafe = options.unsafe_dev_run and run is None
    if unsafe or (not options.unsafe_dev_run and path):
        refused = {
            "code": "unsafe_runner_required" if unsafe else "script_not_root_owned",
            "field": "unsafe_dev_run" if unsafe else "path",
            "value": True if unsafe else path,
            "rule": "root-owned /opt/metrics-book/host-metrics install; "
            "no writable paths or symlinks, including parents and siblings",
            "suggestion": "use the root install; unsafe-dev-run requires a fake runner",
        }
        print(json.dumps({"passed": False, "refused": refused}))
        return 1
    common, host = (runpy.run_path(str(path)) for path in siblings)
    observed = common["ObservedRun"](common["command"] if run is None else run)
    run = observed
    bound = host["docker"] if bound is None else bound
    check = partial(common["check"], argv=observed.argv)
    samples = common["samples"]
    refusal_error = common["ProofRefusalError"]
    checks: dict[str, dict[str, object]] = {}
    if options.json_out is not None:
        check(
            checks,
            "json_output",
            "private new output file",
            lambda: common["output_ready"](options.json_out),
        )
        if not checks["json_output"]["passed"]:
            return int(common["finish"](checks, None))
    lock_root = (
        Path("/run/metrics-book-host-proof")
        if lock_directory is None
        else lock_directory
    )
    lock_path = lock_root / "usage.lock"
    lock_fd: int | None = None

    def acquire() -> tuple[object, bool]:
        nonlocal lock_fd
        rule = "exclusive proof lock in an owned mode 0700 directory; no symlinks"
        suggestion = (
            "run as root; have the host administrator restore a real owned "
            "0700 lock directory and a single-link regular 0600 usage.lock; "
            "do not replace an active lock"
        )
        value: dict[str, object] = {"path": str(lock_path), "busy": False}
        try:
            lock_root.mkdir(mode=0o700, exist_ok=True)
            entry = lock_root.lstat()
            value["directory_type"] = (
                "symlink"
                if stat.S_ISLNK(entry.st_mode)
                else "directory"
                if stat.S_ISDIR(entry.st_mode)
                else "other"
            )
            folder_fd = os.open(lock_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                folder = os.fstat(folder_fd)
                value.update(
                    owner_uid=folder.st_uid, mode=oct(stat.S_IMODE(folder.st_mode))
                )
                if (
                    folder.st_uid != os.getuid()
                    or stat.S_IMODE(folder.st_mode) != 0o700
                ):
                    raise refusal_error("run_lock", value, rule, suggestion)
                lock_fd = os.open(
                    "usage.lock",
                    os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=folder_fd,
                )
            finally:
                os.close(folder_fd)
            info = os.fstat(lock_fd)
            value.update(
                file_owner_uid=info.st_uid,
                file_mode=oct(stat.S_IMODE(info.st_mode)),
                file_type="regular"
                if stat.S_ISREG(info.st_mode)
                else "fifo"
                if stat.S_ISFIFO(info.st_mode)
                else "other",
                file_links=info.st_nlink,
            )
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600
                or info.st_nlink != 1
            ):
                raise refusal_error("run_lock", value, rule, suggestion)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                value["busy"] = True
                suggestion = (
                    "wait for the other proof to exit; keep the private lock file"
                )
                raise refusal_error("run_lock", value, rule, suggestion) from error
            return value, True
        except (OSError, ValueError) as error:
            if lock_fd is not None:
                os.close(lock_fd)
                lock_fd = None
            if isinstance(error, refusal_error):
                raise
            value.update(
                error=type(error).__name__,
                errno=error.errno if isinstance(error, OSError) else None,
            )
            raise refusal_error("run_lock", value, rule, suggestion) from error

    check(checks, "run_lock", "exclusive private proof lock", acquire)
    if lock_fd is None:
        # A refused peer must not claim the active run's output filename.
        return int(common["finish"](checks, None))
    try:
        planned = 3 * options.seconds + 2 + 3 * READY_SECONDS + SETUP_SECONDS + 900
        print(
            f"Planned total duration: {planned} seconds, "
            "including a 900 second pull allowance.",
            file=sys.stderr,
            flush=True,
        )
        run_label = f"io.metricsbook.proof_run={uuid4().hex}"
        not_applicable: list[str] = []
        startup_leftovers: list[str] = []
        cleanup_refused: object = None
        interrupted: str | None = None
        inside_bound = cleaning = False
        node_cores: int | str = "not_applicable"

        def docker(*parts: str) -> str:
            output: str = run(["docker", *parts])
            return output

        def listed(label: str) -> list[str]:
            filters = ("--all", "--quiet", "--no-trunc", "--filter", f"label={label}")
            return docker("ps", *filters).split()

        def sweep(label: str) -> None:
            for identifier in listed(label):
                if not re.fullmatch(r"[0-9a-f]{64}", identifier):
                    raise refusal_error(
                        "container_id",
                        {"canonical": False},
                        "canonical sweep ID required",
                        "inspect the proof label listing before rerunning",
                    )
                template = '{{index .Config.Labels "io.metricsbook.proof"}}'
                if docker("inspect", "--format", template, identifier) != "host_usage":
                    raise refusal_error(
                        "container_owner",
                        {"container_id": identifier, "owner_label_matches": False},
                        "only this script owns removable containers",
                        "check the proof label; leave unrelated containers untouched",
                    )
                try:
                    docker("rm", "--force", "--volumes", identifier)
                except (OSError, subprocess.SubprocessError):
                    continue  # the listing afterwards reports what is still there

        def interrupt(number: int, frame: object) -> None:
            nonlocal interrupted
            interrupted = signal.Signals(number).name
            if not inside_bound and not cleaning:
                raise SignalReceivedError(interrupted)

        def headroom() -> int:
            text = Path("/proc/meminfo").read_text() if meminfo is None else meminfo
            found = re.search(r"MemAvailable:\s+(\d+) kB", text)
            if found is None:
                raise ValueError("MemAvailable is missing")
            return int(found[1]) // 1024

        def preflight() -> tuple[object, bool]:
            nonlocal startup_leftovers, node_cores
            filesystem = run(["stat", "-f", "-c", "%T", tempfile.gettempdir()]).strip()
            if filesystem in {"tmpfs", "ramfs"}:
                raise refusal_error(
                    "temporary_filesystem",
                    {"path": tempfile.gettempdir(), "type": filesystem},
                    "cache proof requires a disk-backed temporary directory",
                    "create a private disk-backed folder; set TMPDIR to that folder",
                )
            if options.node_exporter_url:
                endpoint = None
                try:
                    endpoint = urllib.parse.urlsplit(options.node_exporter_url)
                    node_cores = exporter_cores(options.node_exporter_url)
                except (OSError, ValueError, http.client.HTTPException) as error:
                    raise refusal_error(
                        "node_exporter_url",
                        {
                            "reachable": False,
                            "error": type(error).__name__,
                            "scheme": endpoint.scheme if endpoint else "no_evidence",
                            "address": endpoint.netloc.rsplit("@", 1)[-1]
                            if endpoint
                            else "no_evidence",
                        },
                        "reachable node_exporter metrics endpoint",
                        EXPORTER_RECIPE,
                    ) from error
            elif not options.node_exporter_not_applicable:
                raise refusal_error(
                    "node_exporter_url",
                    {"reachable": False},
                    "endpoint or explicit --node-exporter-not-applicable",
                    EXPORTER_RECIPE,
                )
            sweep(SCRIPT_LABEL)
            startup_leftovers = listed(SCRIPT_LABEL)
            if startup_leftovers:
                return {"leftover_containers": startup_leftovers}, False
            for path in sorted(Path(tempfile.gettempdir()).glob("mb_proof_*")):
                if path == directory:
                    continue
                info = path.lstat()
                if (
                    path.is_symlink()
                    or not path.is_dir()
                    or info.st_uid != os.getuid()
                    or info.st_mode & 0o077
                ):
                    raise refusal_error(
                        "temporary_path",
                        {
                            "path": str(path),
                            "owner_uid": info.st_uid,
                            "mode": oct(info.st_mode & 0o777),
                            "symlink": path.is_symlink(),
                        },
                        "owned mode 0700 proof directory; no symlinks",
                        "check ownership of this path; leave unrelated paths untouched",
                    )
                shutil.rmtree(path)
            info = json.loads(
                docker(
                    "info",
                    "--format",
                    '{"OperatingSystem":{{json .OperatingSystem}},'
                    '"CgroupVersion":{{json .CgroupVersion}},'
                    '"DockerRootDir":{{json .DockerRootDir}},'
                    '"SecurityOptions":{{json .SecurityOptions}}}',
                )
            )
            security = info["SecurityOptions"]
            available = headroom()
            template = '{{.Label "com.docker.compose.project"}}'
            projects = set(
                docker(
                    "ps", "--format", template, "--filter", f"label={STACK_LABEL}"
                ).split()
            ) - {"mb_proof"}
            if not isinstance(security, list):
                raise ValueError("Docker security evidence is missing")
            rootless = any("rootless" in option for option in security)
            problems = []
            if info["CgroupVersion"] != "2" or rootless:
                problems.append(
                    "cgroup v1 or rootless Docker: not proven by this script"
                )
            if not 1 <= options.seconds <= MAX_SECONDS:
                problems.append(f"seconds must be 1 to {MAX_SECONDS}")
            if available < LIMIT_MIB + MARGIN_MIB:
                problems.append("MemAvailable is below the load cap plus margin")
            if projects and not options.allow_with_stack:
                problems.append("stack is up; pass --allow-with-stack to run anyway")
            if not problems:
                docker("pull", IMAGE)
            return {
                "os": info["OperatingSystem"],
                "cgroup_version": info["CgroupVersion"],
                "rootless": rootless,
                "docker_root": info["DockerRootDir"],
                "mem_available_MiB": available,
                "required_MiB": LIMIT_MIB + MARGIN_MIB,
                "stack_projects": sorted(projects),
                "planned_seconds": planned,
                "temporary_filesystem": filesystem,
                "problems": problems,
            }, not problems

        with tempfile.TemporaryDirectory(prefix="mb_proof_") as temporary:
            directory = Path(temporary)
            data = directory / "data"
            data.mkdir(mode=0o777)
            data.chmod(0o777)
            saved = os.environ.get("NODE_TEXTFILE_DIRECTORY")
            os.environ["NODE_TEXTFILE_DIRECTORY"] = str(directory)

            def start(case: str, body: str, cpus: int, lifetime: int) -> str:
                available = headroom()
                if available < LIMIT_MIB + MARGIN_MIB:
                    raise HeadroomError(available)
                limit = f"{LIMIT_MIB}m"
                identifier = docker(
                    "create",
                    *("--name", f"mb_proof_{case}_{run_label[-12:]}"),
                    *("--label", f"{STACK_LABEL}=mb_proof"),
                    *("--label", "com.docker.compose.service=proof"),
                    *("--label", SCRIPT_LABEL, "--label", run_label),
                    *("--network", "none", "--read-only", "--user", "65534:65534"),
                    *("--cap-drop", "ALL", "--security-opt", "no-new-privileges"),
                    *("--memory", limit, "--memory-swap", limit, "--cpus", str(cpus)),
                    *("--oom-score-adj", "1000", "--cpu-shares", "2"),
                    *("--mount", f"type=bind,src={data},dst=/proof"),
                    IMAGE,
                    *("python", "-c", program(body, lifetime)),
                )
                try:
                    host["canonical_id"](identifier)
                except host["InventoryError"] as error:
                    raise ValueError(
                        "docker create returned a noncanonical id"
                    ) from error
                docker("start", identifier)
                return identifier

            def scoped(identifier: str) -> Callable[[list[str]], str]:
                # The collector's global image and container lists see only the proof.
                def confined(command: list[str]) -> str:
                    nonlocal inside_bound
                    if command[1:3] == ["image", "ls"]:
                        image = "{{.Image}}"
                        command = ["docker", "inspect", "--format", image, identifier]
                    elif command[1] == "ps":
                        command = ["docker", "ps", "--no-trunc", "--quiet"]
                        command += ["--filter", f"id={identifier}"]
                        command += ["--filter", f"label={STACK_LABEL}=mb_proof"]
                    try:
                        inside_bound = True
                        observed.argv[:] = command[:2]
                        result = bound(command)
                        if interrupted:
                            raise SignalReceivedError(interrupted)
                        return result
                    except subprocess.SubprocessError as error:
                        raise host["InventoryError"]("Proof Docker failed") from error
                    finally:
                        inside_bound = False

                return confined

            def cgroup(identifier: str) -> dict[str, float]:
                keys = [
                    "current",
                    "anon",
                    "active_file",
                    "inactive_file",
                    "usage_usec",
                    "seconds",
                ]
                values = docker("exec", identifier, "python", "-c", CGROUP).split()
                return dict(zip(keys, map(float, values), strict=True))

            def measure(
                case: str,
                body: str,
                cpus: int = 1,
                seconds: int | None = None,
                known: int = 0,
            ) -> tuple[dict[str, float | int | str], bool]:
                wait = options.seconds if seconds is None else seconds
                try:
                    identifier = start(case, body, cpus, wait + 120)
                except HeadroomError as error:
                    return {
                        "mem_available_MiB": int(error.args[0]),
                        "required_MiB": LIMIT_MIB + MARGIN_MIB,
                    }, False
                try:
                    allocation_wait = 0
                    before = cgroup(identifier)
                    while before["anon"] < known and allocation_wait < READY_SECONDS:
                        run(["sleep", "1"])
                        allocation_wait += 1
                        before = cgroup(identifier)
                    if before["anon"] < known:
                        raise TimeoutError("Allocation was not ready within 30 seconds")
                    run(["sleep", str(wait)])
                    after = cgroup(identifier)
                    used = (after["usage_usec"] - before["usage_usec"]) / (
                        after["seconds"] - before["seconds"]
                    )
                    collected = host["collect"](
                        directory, "mb_proof", scoped(identifier)
                    )
                    values = samples(directory)
                    stats = json.loads(
                        docker("stats", "--no-stream", "--format", "json", identifier)
                    )
                    memory, precision = printed(stats["MemUsage"].split(" / ")[0])
                    return {
                        "allocation_wait_seconds": allocation_wait,
                        "allocation_limit_seconds": READY_SECONDS,
                        "textfile_cpu_percent": values[SERVICE + "cpu_percent" + PROOF],
                        "docker_cpu_percent": float(stats["CPUPerc"].rstrip("%")),
                        "cgroup_cpu_percent": used / 1e4,
                        "textfile_memory_bytes": values[
                            SERVICE + "memory_bytes" + PROOF
                        ],
                        "docker_memory_bytes": memory,
                        "raw_memory_bytes": after["current"],
                        "cgroup_memory_bytes": after["current"]
                        - after["inactive_file"],
                        "anon_bytes": after["anon"],
                        "docker_counted_cache_bytes": after["active_file"],
                        "inactive_file_bytes": after["inactive_file"],
                        "precision_bytes": precision,
                        "printed_unit": re.findall(r"[A-Za-z]+", stats["MemUsage"])[0],
                    }, collected
                finally:
                    # Retain the evidence command when cleanup follows a parse failure.
                    failed_argv = observed.argv[:]
                    docker("rm", "--force", "--volumes", identifier)
                    observed.argv[:] = failed_argv

            def cpu_case(case: str, body: str, cpus: int = 1) -> tuple[object, bool]:
                node = node_cores if case == "cpu_all_cores" else "not_applicable"
                if (
                    case == "cpu_all_cores"
                    and options.node_exporter_not_applicable
                    and not options.node_exporter_url
                ):
                    not_applicable.append("node_exporter_cores")
                values, collected = measure(case, body, cpus)
                if not collected:
                    return values, False
                text, expected = float(values["textfile_cpu_percent"]), cpus * 100
                values.update(expected_cpu_percent=expected, node_exporter_cores=node)
                return values, (
                    abs(text - float(values["docker_cpu_percent"])) <= 15
                    and abs(text - expected) <= 15
                    and abs(float(values["cgroup_cpu_percent"]) - expected) <= 15
                    and node in {"not_applicable", cpus}
                )

            def memory_case() -> tuple[object, bool]:
                values, collected = measure(
                    "memory_with_cache", holder(CACHE_LOAD, True), known=CACHE_LOAD
                )
                if not collected:
                    return values, False
                text = float(values["textfile_memory_bytes"])
                reference = float(values["cgroup_memory_bytes"])
                values.update(
                    known_allocation_bytes=CACHE_LOAD,
                    allowed_difference=reference * 0.10,
                    minimum_file_cache_bytes=CACHE_LOAD * 0.5,
                )
                return values, (
                    float(values["anon_bytes"]) >= CACHE_LOAD
                    and float(values["docker_counted_cache_bytes"])
                    + float(values["inactive_file_bytes"])
                    >= CACHE_LOAD * 0.5
                    and abs(text - reference) <= reference * 0.10
                    and abs(text - float(values["docker_memory_bytes"]))
                    <= reference * 0.10
                )

            def precision_case() -> tuple[object, bool]:
                observations = []
                for label, size in (("low", 1024**3 - STEP), ("high", 1024**3 + STEP)):
                    values, collected = measure(
                        "precision_" + label, holder(size), seconds=1, known=size
                    )
                    if not collected:
                        return values, False
                    observations.append(values)
                low, high = observations
                delta = float(high["textfile_memory_bytes"]) - float(
                    low["textfile_memory_bytes"]
                )
                reference = float(high["anon_bytes"]) - float(low["anon_bytes"])
                tolerance = float(low["precision_bytes"]) + float(
                    high["precision_bytes"]
                )
                units = [item["printed_unit"] for item in observations]
                return {
                    "units": units,
                    "known_delta_bytes": 2 * STEP,
                    "cgroup_drift_bytes": DRIFT_BYTES,
                    "cgroup_delta_bytes": reference,
                    "textfile_delta_bytes": delta,
                    "precision_bytes": tolerance,
                    "observations": observations,
                }, (
                    units == ["MiB", "GiB"]
                    and abs(reference - 2 * STEP) <= DRIFT_BYTES
                    and abs(delta - 2 * STEP) <= tolerance + DRIFT_BYTES
                    and abs(
                        float(low["textfile_memory_bytes"])
                        - float(low["docker_memory_bytes"])
                    )
                    <= float(low["precision_bytes"]) + DRIFT_BYTES
                    and abs(
                        float(high["textfile_memory_bytes"])
                        - float(high["docker_memory_bytes"])
                    )
                    <= float(high["precision_bytes"]) + DRIFT_BYTES
                    and float(low["anon_bytes"]) >= 1024**3 - STEP
                    and float(high["anon_bytes"]) >= 1024**3 + STEP
                )

            def observe(fault: str, identifier: str) -> dict[str, object]:
                confined = scoped(identifier)
                if not host["collect"](directory, "mb_proof", confined):
                    raise ValueError("No baseline inventory")
                before = (directory / "metrics_book_host.prom").read_bytes()

                def interfered(command: list[str]) -> str:
                    if command[1] == "ps" and fault.startswith("ps_"):
                        if fault == "ps_error":
                            raise host["InventoryError"]("Injected ps failure")
                        return "" if fault == "ps_empty" else "truncated"
                    if command[1:3] == ["container", "inspect"] and fault == "exit":
                        docker("stop", identifier)
                    elif command[1:3] == ["container", "inspect"]:
                        return "" if fault == "empty" else "truncated"
                    return confined(command)

                collected = host["collect"](directory, "mb_proof", interfered)
                found = samples(directory)
                marker = found["metrics_book_host_inventory_failed"]
                kept = (directory / "metrics_book_host.prom").read_bytes() == before
                complete = all(
                    path.read_bytes().endswith(b"\n") or path.stat().st_size == 0
                    for path in directory.glob("*.prom")
                ) and not list(directory.glob(".inventory-*"))
                strict = fault in {"empty", "partial", "ps_partial", "ps_error"}
                return {
                    "fault": fault,
                    "collector_exit": 0 if collected else 1,
                    "failed_marker": marker,
                    "previous_kept": kept,
                    "inventory_dropped": SERVICE + "healthy" + PROOF not in found,
                    "passed": complete
                    and (collected or marker == 1)
                    and (
                        (marker == 1 and kept)
                        if strict
                        else (marker == 0 and collected)
                        if fault == "ps_empty"
                        else True
                    ),
                }

            def faults(modes: tuple[str, ...]) -> tuple[object, bool]:
                observations = []
                for fault in modes:
                    identifier = start(fault, IDLE, 1, 120)
                    try:
                        observations.append(observe(fault, identifier))
                    finally:
                        docker("rm", "--force", "--volumes", identifier)
                return observations, all(item["passed"] for item in observations)

            previous = {
                number: signal.signal(number, interrupt)
                for number in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
            }
            try:
                prove = partial(check, checks)
                prove("preflight", "no problems listed", preflight)
                if checks["preflight"]["passed"]:
                    prove(
                        "cpu_single_core",
                        "text, stats, cpu.stat within 15 points of 100",
                        lambda: cpu_case("cpu_single_core", BUSY),
                    )
                    prove(
                        "cpu_all_cores",
                        "within 15 points of nproc*100; exporter agrees or N/A",
                        lambda: cpu_case(
                            "cpu_all_cores",
                            spinners(int(run(["nproc"]))),
                            int(run(["nproc"])),
                        ),
                    )
                    prove(
                        "memory_with_cache",
                        "256 MiB anon, >=128 MiB cache; within 10% of stats/cgroup",
                        memory_case,
                    )
                    prove(
                        "printed_unit_precision",
                        "MiB/GiB; 64 MiB delta within precision + 1 MiB; "
                        "anon drift <=1 MiB",
                        precision_case,
                    )
                    prove(
                        "container_exit_during_collection",
                        "exit 0 or marker, complete textfiles",
                        lambda: faults(("exit",)),
                    )
                    prove(
                        "empty_and_partial_reads",
                        "complete textfiles; empty ps marker 0; other faults marker 1, "
                        "inventory kept",
                        lambda: faults(
                            ("empty", "partial", "ps_empty", "ps_partial", "ps_error")
                        ),
                    )
            except SignalReceivedError as signalled:
                interrupted = str(signalled)
            finally:
                cleaning = True
                if saved is None:
                    os.environ.pop("NODE_TEXTFILE_DIRECTORY")
                else:
                    os.environ["NODE_TEXTFILE_DIRECTORY"] = saved
                try:
                    sweep(run_label)
                    remaining = listed(run_label)
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    remaining = [f"sweep failed: {type(error).__name__}"]
                    if isinstance(error, refusal_error):
                        cleanup_refused = error.refusal
        try:
            return int(
                common["finish"](
                    checks,
                    options.json_out,
                    ok=not remaining and not startup_leftovers and interrupted is None,
                    leftover_containers=sorted(set(remaining + startup_leftovers)),
                    cleanup_refused=cleanup_refused,
                    interrupted=interrupted,
                    not_applicable=not_applicable,
                    unsafe_dev_run=options.unsafe_dev_run,
                )
            )
        finally:
            for number, handler in previous.items():
                signal.signal(number, handler)

    finally:
        os.close(lock_fd)


if __name__ == "__main__":
    raise SystemExit(main())
