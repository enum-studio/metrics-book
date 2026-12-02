import json
import time
from collections.abc import Callable
from pathlib import Path

import pytest
import yaml
from warehouse_gateway_support import PYTHON, ROOT, cleanup, name_for


@pytest.mark.parametrize("architecture", ["arm64", "amd64"])
def test_relay_health_and_full_child_cap(
    docker: Callable[..., str], tmp_path: Path, architecture: str
) -> None:
    relay = yaml.safe_load((ROOT / "stack/compose.warehouse_gateway.yml").read_text())[
        "services"
    ]["warehouse_relay"]
    prefix = name_for("children-" + architecture)
    network = prefix + "_net"
    backend, forwarder, clients = (
        prefix + "_" + part for part in ("backend", "relay", "clients")
    )
    containers = []

    def hardening_for(pids: int) -> list[str]:
        return [
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--user",
            "1000:1000",
            "--memory",
            "64m",
            "--cpus",
            ".25",
            "--pids-limit",
            str(pids),
            "--tmpfs",
            "/tmp:size=8m",
        ]

    hardening = hardening_for(relay["pids_limit"])
    raw = docker("info", "--format", "{{.Architecture}}").strip()
    hosts = {"x86_64": "amd64", "aarch64": "arm64"}
    assert raw in hosts, f"Docker reports architecture {raw!r}; map it in hosts"
    emulated = hosts[raw] != architecture
    # socat and its 32 children are 33 processes. qemu-user runs one more task in
    # every emulated process, so on an amd64 host the arm64 relay stopped at 31
    # children, 64 tasks. Emulated, the relay gets those 33 tasks on top; the
    # sidecar below then proves the guest's own tasks still fit the budget.
    processes = 1 + 32
    relay_pids = relay["pids_limit"] + (processes if emulated else 0)
    try:
        docker(
            "run",
            "--rm",
            "--name",
            prefix + "_version",
            "--network",
            "none",
            "--platform",
            "linux/" + architecture,
            *hardening,
            relay["image"],
            "-V",
        )
    except AssertionError as error:
        pytest.fail(
            f"linux/{architecture} did not run. A native host or a working emulator "
            f"is required; this test cannot be skipped. {error}"
        )
    docker("network", "create", "--internal", network)
    try:
        containers.append(backend)
        docker(
            "run",
            "-d",
            "--name",
            backend,
            "--network",
            network,
            "--network-alias",
            "warehouse_gateway_internal",
            *hardening,
            PYTHON,
            "python3",
            "-u",
            "-c",
            'import socket,time; s=socket.socket();s.bind(("0.0.0.0",3128));'
            's.listen(64);print("ready"); peers=[]\nwhile True:\n'
            ' p,_=s.accept();peers.append(p);p.sendall(b"ready");print(len(peers))',
        )
        deadline = time.monotonic() + 20
        while "ready" not in docker("logs", backend):
            assert time.monotonic() < deadline
            time.sleep(0.1)
        containers.append(forwarder)
        docker(
            "run",
            "-d",
            "--name",
            forwarder,
            "--network",
            network,
            "--network-alias",
            "warehouse_relay_internal",
            "--platform",
            "linux/" + architecture,
            *hardening_for(relay_pids),
            relay["image"],
            *relay["command"],
        )
        time.sleep(0.5)
        health = relay["healthcheck"]["test"][2:]
        docker(
            "run",
            "--rm",
            "--name",
            prefix + "_health",
            "--network",
            network,
            "--platform",
            "linux/" + architecture,
            *hardening,
            relay["image"],
            *health,
        )

        def accepted() -> int:
            counts = [int(n) for n in docker("logs", backend).split() if n.isdigit()]
            return counts[-1] if counts else 0

        # The health run dialled the backend directly; relayed children count
        # from here.
        before = accepted()
        containers.append(clients)
        docker(
            "run",
            "-d",
            "--name",
            clients,
            "--network",
            network,
            *hardening,
            PYTHON,
            "python3",
            "-u",
            "-c",
            "import socket,time;peers=[]\nfor _ in range(32):\n"
            ' p=socket.create_connection(("warehouse_relay_internal",3128),10);'
            'assert p.recv(5)==b"ready";peers.append(p)\n'
            'print("32 children ready");time.sleep(600)',
        )
        # Each relayed child reaches the backend, which prints its count. The
        # wait fails when no new child arrives for 30 seconds, so an emulated
        # arm64 relay, slower per child, still has to reach all 32. The client
        # gives each child 10 seconds and never reconnects, which the ceiling
        # states.
        reached, deadline = 0, time.monotonic() + 30
        ceiling = time.monotonic() + 32 * 10 + 30
        while "32 children ready" not in docker("logs", clients):
            relayed = accepted() - before
            if relayed > reached:
                reached, deadline = relayed, time.monotonic() + 30
            now = time.monotonic()
            assert now < min(deadline, ceiling), (reached, docker("logs", forwarder))
            time.sleep(0.1)
        # The sidecar shares the relay's process namespace: every process but its
        # own is the relay's, read while the 32 clients hold their children.
        usage = json.loads(
            docker(
                "run",
                "--rm",
                "--name",
                prefix + "_peak",
                "--network",
                "none",
                "--pid",
                "container:" + forwarder,
                *hardening,
                PYTHON,
                "python3",
                "-c",
                "import json,os\n"
                'cgroup="/proc/1/root/sys/fs/cgroup/"\n'
                "print(json.dumps({"
                '"peak":int(open(cgroup+"memory.peak").read()),'
                '"tasks":int(open(cgroup+"pids.current").read()),'
                '"processes":sum(1 for p in os.listdir("/proc")'
                " if p.isdigit() and int(p)!=os.getpid())}))",
            )
        )
        peak = usage["peak"]
        assert 0 < peak < 64 * 1024 * 1024
        assert usage["processes"] == processes, usage
        # A relay process is one task natively, two under qemu-user, the only
        # emulator on an amd64 host, and one or two on an arm64 host, where Docker
        # emulates amd64 with Rosetta or qemu. So the guest's own tasks are the 33
        # processes, inside the budget, on every host.
        if not emulated:
            per_process = {1}
        elif hosts[raw] == "amd64":
            per_process = {2}
        else:
            per_process = {1, 2}
        assert usage["tasks"] in {processes * n for n in per_process}, usage
        docker("stop", backend)
        with pytest.raises(AssertionError):
            docker(
                "run",
                "--rm",
                "--name",
                prefix + "_health",
                "--network",
                network,
                "--platform",
                "linux/" + architecture,
                *hardening,
                relay["image"],
                *health,
            )
        print(
            json.dumps(
                {
                    "architecture": architecture,
                    "children": 32,
                    "pids_limit": relay_pids,
                    "emulated": emulated,
                    "relay_tasks": usage["tasks"],
                    "relay_peak_bytes": peak,
                    "health_without_gateway": "failed",
                }
            )
        )
    finally:
        cleanup(containers, [network])
