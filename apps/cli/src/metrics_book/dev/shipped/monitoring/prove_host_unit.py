"""Prove Linux host prerequisites without exposing container configuration.

The script holds Docker authority, so it refuses to start unless it and every
parent directory are owned by root and not group or other writable. Run it
only from the root-owned path where the host install puts it, never from a
project copy. Requires Python 3.11 or newer:
/usr/bin/python3 -I /opt/metrics-book/host-metrics/prove_host_unit.py \
  --project-name NAME --textfiles PATH --json-out FILE
--json-out is checked before any commands: it must name a new file in a
folder owned by the executing user with mode 0700. JSON is printed before
the output file is written. --unsafe-dev-run skips the ownership
rule and is for tests that fake it; the JSON then says so.

To confirm on the first run on the VM, because the tests fake them:
- systemctl is-active on an inactive timer exits 3, which reports no_evidence.
- systemd-analyze prints the not-applied marker in a non-UTF-8 locale; a
  decode failure reports no_evidence.
- docker inspect of a stopped container succeeds (the fake raises).
- The system Python is 3.11 or newer: 3.9 cannot load these annotations,
  and 3.10 cannot parse the collector's Z timestamps.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from functools import partial
from pathlib import Path

Run = Callable[[list[str]], str]
FAMILIES = {
    "metrics_book_" + name
    for name in [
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
}


def command(argv: list[str]) -> str:
    timeout = 60
    if argv[0] == "sleep":
        timeout = int(argv[1]) + 5
    elif argv[1:2] == ["pull"]:
        timeout = 900
    return subprocess.check_output(
        argv,
        text=True,
        stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=timeout,
    ).strip()


class ObservedRun:
    def __init__(self, run: Run) -> None:
        self.run, self.argv = run, list[str]()

    def __call__(self, argv: list[str]) -> str:
        self.argv[:] = argv[:2]
        return self.run(argv)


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


class ProofRefusalError(ValueError):
    def __init__(self, field: str, value: object, rule: str, suggestion: str) -> None:
        super().__init__("Proof prerequisite refused")
        self.refusal = dict(
            code="proof_prerequisite_refused",
            field=field,
            value=value,
            rule=rule,
            suggestion=suggestion,
        )


def output_ready(destination: str) -> tuple[object, bool]:
    path = Path(destination)
    value: dict[str, object] = {
        "path": destination,
        "owner_uid": "no_evidence",
        "mode": "no_evidence",
    }
    try:
        folder = path.parent.lstat()
        value.update(owner_uid=folder.st_uid, mode=oct(folder.st_mode & 0o777))
        try:
            target = path.lstat()
        except FileNotFoundError:
            target = None
        value["exists"] = target is not None
        ready = (
            bool(destination)
            and path.parent.is_dir()
            and not path.parent.is_symlink()
            and folder.st_uid == os.getuid()
            and folder.st_mode & 0o777 == 0o700
            and target is None
        )
        if ready:
            # Permission bits cannot reveal a read-only mount.
            with tempfile.TemporaryFile(dir=path.parent):
                pass
    except OSError as error:
        value.update(error=type(error).__name__, errno=error.errno)
        ready = False
    if not ready:
        raise ProofRefusalError(
            "json_out",
            value,
            "new file in your own writable mode 0700 directory; no symlinks",
            "create a new directory as the executing user: install -d -m 0700 PRIVATE; "
            "pass --json-out PRIVATE/new.json",
        )
    return value, True


def save(destination: str, output: str) -> bool:
    path = Path(destination)
    try:
        output_ready(destination)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        with os.fdopen(os.open(path, flags, 0o600), "w") as handle:
            handle.write(output + "\n")
    except (OSError, ProofRefusalError) as error:
        print(f"--json-out not written: {error}", file=sys.stderr)
        return False
    return True


def samples(directory: Path) -> dict[str, float]:
    return {
        line.split()[0]: float(line.split()[1])
        for path in directory.glob("metrics_book_host*.prom")
        for line in path.read_text().splitlines()
        if line and not line.startswith("#")
    }


def finish(
    checks: dict[str, dict[str, object]],
    destination: str | None,
    *,
    ok: bool = True,
    **extra: object,
) -> int:
    result = {
        "passed": ok and all(item["passed"] for item in checks.values()),
        "checks": checks,
        **extra,
    }
    output = json.dumps(result, allow_nan=False)
    print(output, flush=True)
    saved = save(destination, output) if destination is not None else True
    return 0 if result["passed"] and saved else 1


def check(
    checks: dict[str, dict[str, object]],
    name: str,
    rule: str,
    measure: Callable[[], tuple[object, bool]],
    *,
    argv: list[str] | None = None,
) -> None:
    failure: dict[str, object] = {}
    if argv is not None:
        argv.clear()
    try:
        value, passed = measure()
        json.dumps(value, allow_nan=False)
    except (
        OSError,
        ValueError,
        TypeError,
        AttributeError,
        ArithmeticError,
        IndexError,
        KeyError,
        subprocess.SubprocessError,
    ) as error:
        value, passed = "no_evidence", False
        failure = {"error": {"type": type(error).__name__, "argv": (argv or [])[:2]}}
        if isinstance(error, ProofRefusalError):
            value = error.refusal["value"]
            failure["refused"] = error.refusal
    checks[name] = {"measured": value, "rule": rule, "passed": bool(passed), **failure}


def main(
    argv: list[str] | None = None, run: Run = command, *, meminfo: str | None = None
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-name", required=True)
    parser.add_argument("--textfiles", required=True, type=Path)
    parser.add_argument("--json-out")
    parser.add_argument("--unsafe-dev-run", action="store_true")
    args = parser.parse_args(argv)
    path = untrusted(Path(__file__))
    if Path(__file__).absolute().parent != Path("/opt/metrics-book/host-metrics"):
        path = str(Path(__file__))
    unsafe = args.unsafe_dev_run and run is command
    if unsafe or (not args.unsafe_dev_run and path):
        refused = {
            "code": "unsafe_runner_required" if unsafe else "script_not_root_owned",
            "field": "unsafe_dev_run" if unsafe else "path",
            "value": True if unsafe else path,
            "rule": "root-owned /opt/metrics-book/host-metrics install; "
            "no writable paths or symlinks, including parents",
            "suggestion": "use the root install; unsafe-dev-run requires a fake runner",
        }
        print(json.dumps({"passed": False, "refused": refused}))
        return 1
    observed = ObservedRun(run)
    run = observed
    checks: dict[str, dict[str, object]] = {}
    if args.json_out is not None:
        check(
            checks,
            "json_output",
            "private new output file",
            lambda: output_ready(args.json_out),
        )
        if not checks["json_output"]["passed"]:
            return finish(checks, None)
    unit = f"metrics-book-host-metrics-{args.project_name}"
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,39}", args.project_name):
        check(checks, "project_name", "valid project name", lambda: ("invalid", False))
        return finish(checks, args.json_out, unsafe_dev_run=args.unsafe_dev_run)

    def docker(*parts: str) -> str:
        return run(["docker", *parts])

    def active() -> tuple[object, bool]:
        timer = run(["systemctl", "is-active", unit + ".timer"])
        result = run(
            ["systemctl", "show", "--property=Result", "--value", unit + ".service"]
        )
        return {
            "timer": timer,
            "result": result,
        }, timer == "active" and result == "success"

    def hardening() -> tuple[object, bool]:
        output = run(["systemd-analyze", "security", "--no-pager", unit + ".service"])
        score = float(re.findall(r"exposure level.*?([0-9]+\.[0-9]+)", output)[-1])
        return {
            "exposure": score,
            "not_applied": [
                line
                for line in output.splitlines()
                if "\u2717" in line or "\u00d7" in line
            ],
        }, score < 5

    def ownership() -> tuple[object, bool]:
        root = Path("/opt/metrics-book/host-metrics")
        paths = [
            root,
            *root.rglob("*"),
            *(
                Path("/etc/systemd/system") / (unit + suffix)
                for suffix in (".service", ".timer")
            ),
        ]
        values = {
            str(path): run(["stat", "-c", "%u %a", str(path)]).split() for path in paths
        }
        return values, all(
            int(owner) == 0 and int(mode, 8) & 0o22 == 0
            for owner, mode in values.values()
        )

    def families() -> tuple[object, bool]:
        present = {key.split("{")[0] for key in samples(args.textfiles)}
        return {"missing": sorted(FAMILIES - present)}, present >= FAMILIES

    def memory() -> tuple[object, bool]:
        output = Path("/proc/meminfo").read_text() if meminfo is None else meminfo
        values = dict(re.findall(r"(MemTotal|MemAvailable):\s+(\d+) kB", output))
        containers = docker(
            "ps",
            "--all",
            "--quiet",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={args.project_name}",
        ).split()
        limits = [
            int(docker("inspect", "--format", "{{.HostConfig.Memory}}", identifier))
            for identifier in containers
        ]
        total, available = (
            int(values[key]) / 1024 for key in ("MemTotal", "MemAvailable")
        )
        return {
            "total_MiB": total,
            "available_MiB": available,
            "limits_MiB": sum(limits) / 1024**2,
        }, bool(limits) and all(limit > 0 for limit in limits) and sum(
            limits
        ) / 1024**2 <= total - 256

    def disk() -> tuple[object, bool]:
        root = run(["docker", "info", "--format", "{{.DockerRootDir}}"])
        output = run(["df", "-B1", "--output=size,avail", root])
        total, free = map(int, output.splitlines()[-1].split())
        return {
            "docker_root": root,
            "total_bytes": total,
            "free_bytes": free,
        }, free >= 10 * 1024**3

    prove = partial(check, checks, argv=observed.argv)

    def failed() -> tuple[object, bool]:
        value = samples(args.textfiles)["metrics_book_host_inventory_failed"]
        return value, value == 0

    def integer(argv: list[str], minimum: int) -> tuple[object, bool]:
        value = int(run(argv))
        return value, value >= minimum

    def version() -> tuple[object, bool]:
        value = docker("version", "--format", "{{.Server.Version}}")
        return value, int(value.split(".")[0]) >= 28

    prove("unit_active", "timer active, service success", active)
    prove("hardening_score", "exposure below 5.0", hardening)
    prove("paths_root_owned", "root, no group/other write", ownership)
    prove(
        "textfile_fresh",
        "age in seconds in [0,120)",
        lambda: (
            (
                value := time.time()
                - (args.textfiles / "metrics_book_host.prom").stat().st_mtime
            ),
            0 <= value < 120,
        ),
    )
    prove("textfile_families", "every collector family present", families)
    prove("failed_marker", "inventory_failed equals 0", failed)
    prove(
        "yama",
        "ptrace_scope >= 1",
        lambda: integer(["cat", "/proc/sys/kernel/yama/ptrace_scope"], 1),
    )
    prove("memory", "positive limits <= MemTotal minus 256 MiB", memory)
    prove("disk", "free >= 10 GiB", disk)
    prove("docker_version", "server major >= 28", version)
    prove("cores", "nproc >= 1", lambda: integer(["nproc"], 1))

    return finish(checks, args.json_out, unsafe_dev_run=args.unsafe_dev_run)


if __name__ == "__main__":
    raise SystemExit(main())
