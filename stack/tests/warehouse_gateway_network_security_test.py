import inspect
import json
import shutil
import time
from collections.abc import Callable
from pathlib import Path

import pytest
import yaml
from warehouse_gateway_support import (
    PYTHON,
    ROOT,
    cleanup,
    docker,
    name_for,
    subnet_for,
    wait_socket,
)

NAME = name_for("relay")
FLAGS = [
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--user",
    "1000:1000",
    "--cpus",
    "0.25",
]
# Adapted from the reviewer's fastopen.py and transports.py. Each transport
# has a positive control. An unavailable MPTCP kernel is reported separately.
TRANSPORTS = r"""
import errno, json, select, socket, sys

host, ports, expected = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3] == "reachable"
results = {}
for port in ports:
    for mode in ("connect", "fastopen", "mptcp", "udp"):
        route = "/api/ops?group=core" if port == 7878 else "/health"
        packet = f"GET {route} HTTP/1.0\r\nHost: anfra\r\n\r\n".encode()
        kind = socket.SOCK_DGRAM if mode == "udp" else socket.SOCK_STREAM
        protocol = 262 if mode == "mptcp" else 0
        try:
            peer = socket.socket(socket.AF_INET, kind, protocol)
        except OSError as error:
            assert mode == "mptcp" and error.errno == errno.EPROTONOSUPPORT
            results[f"{mode}:{port}"] = "unsupported:93"
            continue
        with peer:
            peer.settimeout(1)
            connected = False
            try:
                if mode == "udp":
                    peer.sendto(b"probe", (host, port))
                elif mode == "fastopen":
                    pending = False
                    try:
                        peer.sendto(packet, socket.MSG_FASTOPEN, (host, port))
                    except BlockingIOError:
                        pending = True
                    if not select.select([], [peer], [], 1)[1]:
                        raise TimeoutError("Fast Open handshake did not finish")
                    error = peer.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                    if error:
                        raise OSError(error, "Fast Open failed")
                    peer.getpeername()
                    connected = True
                    if pending:
                        peer.sendall(packet)
                else:
                    peer.connect((host, port))
                    connected = True
                    peer.sendall(packet)
                if mode == "udp" or expected:
                    answer = peer.recv(4096)
                    if mode != "udp":
                        assert b" 200 " in answer, answer
                reached = answer == b"probe" if mode == "udp" else connected
            except OSError:
                reached = connected
            results[f"{mode}:{port}"] = reached
assert all(
    value == expected or (key.startswith("mptcp:") and value == "unsupported:93")
    for key, value in results.items()
), results
print(json.dumps(results))
"""
DISCOVER = r"""
import json, os, pathlib, subprocess, time


def socket_inodes(process):
    inodes = set()
    try:
        descriptors = list((process / "fd").iterdir())
    except FileNotFoundError:
        return inodes
    for item in descriptors:
        try:
            link = os.readlink(item)
        except FileNotFoundError:
            continue
        if link.startswith("socket:["):
            inodes.add(link[8:-1])
    return inodes


def listeners(process):
    inodes = socket_inodes(process)
    owned, namespace = set(), set()
    for table in ("tcp", "tcp6"):
        for line in (process / "net" / table).read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "0A":
                address, port = fields[1].split(":")
                port = int(port, 16)
                namespace.add((address, port, fields[9]))
                if fields[9] in inodes:
                    owned.add(port)
    return owned, namespace


host = subprocess.check_output(["getent", "ahostsv4", "anfra"], text=True).split()[0]
# anfra 0.22 serve starts canal-query eagerly; its owned Unix listener is readiness.
# The enclosing docker command's timeout refuses a hang without supplying a pass.
deadline = time.monotonic() + 60
while True:
    anfra, canal = [], []
    for cmdline in pathlib.Path("/proc").glob("[0-9]*/cmdline"):
        try:
            argv = cmdline.read_text().split("\0")
        except FileNotFoundError:
            continue
        if len(argv) < 2:
            continue
        name = pathlib.Path(argv[0]).name
        if name == "anfra" and argv[1] == "serve":
            anfra.append(cmdline.parent)
        elif name.startswith("anfra-canal-") and argv[1] == "query":
            canal.append(cmdline.parent)
    socket_rows, ready = [], False
    for process in canal:
        inodes = socket_inodes(process)
        try:
            lines = (process / "net/unix").read_text().splitlines()
            rows = [line.split() for line in lines if "canal-query.sock" in line]
            rows = [row for row in rows if row[-1].endswith("/canal-query.sock")]
        except FileNotFoundError:
            rows = []
        socket_rows.extend(rows)
        ready = ready or any(
            len(row) == 8
            and row[3:6] == ["00010000", "0001", "01"]
            and row[6] in inodes
            for row in rows
        )
    if ready:
        break
    if time.monotonic() >= deadline:
        raise AssertionError((anfra, canal, socket_rows))
    time.sleep(0.05)
assert len(anfra) == 1, anfra
assert len(canal) == 1, canal
served, namespace = listeners(anfra[0])
# The same matching finds anfra's own port, so an empty canal set is a real result.
assert served == {7878}, served
assert listeners(canal[0])[0] == set()
# Docker's embedded DNS (127.0.0.11) listens in every user network namespace.
resolver = [inode for address, port, inode in namespace if address == "0B00007F"]
assert len(resolver) == 1, namespace
for process in pathlib.Path("/proc").glob("[0-9]*"):
    assert not set(resolver) & socket_inodes(process), process
assert {port for address, port, _ in namespace if address != "0B00007F"} == {7878}, (
    namespace
)
print(json.dumps({"host": host, "ports": [7878]}))
"""
UDP = r"""
import select, socket, sys

listeners = []
for port in map(int, sys.argv[1:]):
    peer = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    peer.bind(("0.0.0.0", port))
    listeners.append(peer)
print("ready", flush=True)
while True:
    for peer in select.select(listeners, [], [])[0]:
        data, address = peer.recvfrom(100)
        peer.sendto(data, address)
"""
TARGET = r"""
import socket, threading

server = socket.create_server(("0.0.0.0", 443))


def answer(peer):
    try:
        with peer:
            while True:
                peer.sendall(b"x" * 8192)
    except OSError:
        return


print("ready", flush=True)
while True:
    peer, _ = server.accept()
    threading.Thread(target=answer, args=(peer,), daemon=True).start()
"""
LOAD = r"""
import json, socket, time

clients = []
for _ in range(16):
    peer = socket.create_connection(("warehouse_relay_internal", 3128), 3)
    peer.sendall(b"CONNECT standin.example:443 HTTP/1.1\r\n\r\n")
    head = b""
    while b"\r\n\r\n" not in head:
        head += peer.recv(1)
    assert b" 200 " in head, head
    peer.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    peer.setblocking(False)
    clients.append(peer)
with socket.create_connection(("warehouse_relay_internal", 3128), 3) as peer:
    peer.sendall(b"CONNECT standin.example:443 HTTP/1.1\r\n\r\n")
    answer = peer.recv(4096)
    assert b" 503 " in answer and b"warehouse_gateway_capacity" in answer, answer
until = time.monotonic() + 5
while time.monotonic() < until:
    for peer in clients:
        try:
            peer.send(b"x" * 8192)
        except BlockingIOError:
            pass
    time.sleep(0.01)
for peer in clients:
    peer.close()
print(json.dumps({"tunnels": 16, "gateway_overflow": 503}))
"""


def wait_log(name: str, marker: str) -> str:
    deadline = time.monotonic() + 25
    while True:
        logs = docker("logs", name)
        if marker in logs:
            return logs
        assert time.monotonic() < deadline, logs
        time.sleep(0.1)


@pytest.mark.parametrize("architecture", ["arm64", "amd64"])
def test_real_main_and_relay_isolate_every_transport(
    docker: Callable[..., str], tmp_path: Path, architecture: str
) -> None:
    overlay = yaml.safe_load((ROOT / "stack/compose.warehouse_gateway.yml").read_text())
    services = overlay["services"]
    assert set(services["warehouse_relay"]["networks"]) == {
        "warehouse_relay",
        "warehouse_gateway",
    }
    assert all(
        overlay["networks"][name]["internal"]
        for name in services["warehouse_relay"]["networks"]
    )
    raw = docker("info", "--format", "{{.Architecture}}").strip()
    hosts = {"x86_64": "amd64", "aarch64": "arm64"}
    assert raw in hosts, f"Docker reports architecture {raw!r}; map it in hosts"
    emulated = hosts[raw] != architecture
    try:
        docker(
            "run",
            "--rm",
            "--name",
            name_for("network-version-" + architecture),
            "--network",
            "none",
            *FLAGS,
            "--memory",
            "64m",
            "--pids-limit",
            "64",
            "--platform",
            "linux/" + architecture,
            services["warehouse_relay"]["image"],
            "-V",
        )
    except AssertionError as error:
        pytest.fail(
            f"linux/{architecture} did not run. A native host or a working emulator "
            f"is required; this test cannot be skipped. {error}"
        )
    names = {
        name: f"{NAME}_{architecture}_{name}"
        for name in (*overlay["networks"], "egress")
    }
    frontend = next(iter(services["anfra"]["networks"]))
    containers = []
    created_networks = []
    project = tmp_path / "project"
    shutil.copytree(ROOT / "stack/probe/project", project)
    image = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["x-base-images"][
        "anfra"
    ]

    def start(
        name: str, networks: list[str], image: str, command: list[str], *extra: str
    ) -> str:
        name = f"{NAME}_{architecture}_{name}"
        extra_arguments = list(extra)
        alias = None
        if "--network-alias" in extra_arguments:
            index = extra_arguments.index("--network-alias")
            alias = extra_arguments[index + 1]
            del extra_arguments[index : index + 2]
        attached = [
            f"name={names[network]}"
            + (f",alias={alias}" if alias and index == 0 else "")
            for index, network in enumerate(networks)
        ]
        # Recorded first: docker run can create the container and still fail.
        containers.append(name)
        docker(
            "run",
            "-d",
            "--name",
            name,
            *(argument for network in attached for argument in ("--network", network)),
            *FLAGS,
            *extra_arguments,
            image,
            *command,
        )
        return name

    def probe(
        networks: list[str], code: str, *arguments: str, pid: str | None = None
    ) -> str:
        name = f"{NAME}_{architecture}_probe"
        return docker(
            "run",
            "--rm",
            "--name",
            name,
            *(
                argument
                for network in networks
                for argument in ("--network", names[network])
            ),
            *FLAGS,
            "--pids-limit",
            "512",
            "--init",
            "--memory",
            "64m",
            *(["--pid", f"container:{pid}"] if pid else []),
            PYTHON,
            "python3",
            "-I",
            "-c",
            code,
            *arguments,
        )

    try:
        for name, network in names.items():
            docker(
                "network",
                "create",
                *(["--internal"] if name != "egress" else []),
                "--subnet",
                subnet_for(f"network-{architecture}-{name}", public=name == "egress"),
                network,
            )
            created_networks.append(network)
        anfra = start(
            "anfra",
            [frontend],
            image,
            ["serve", "--no-apps", "--no-mcp", "--addr", "0.0.0.0:7878"],
            "--network-alias",
            "anfra",
            "--memory",
            "1024m",
            "--tmpfs",
            "/tmp:size=64m",
            "--tmpfs",
            "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,exec",
            "-v",
            f"{project}:/repo:ro",
            "--workdir",
            "/repo",
        )
        wait_log(anfra, "7878")
        found = json.loads(probe([frontend], DISCOVER, pid=anfra))
        udp = start(
            "udp",
            [],
            PYTHON,
            ["python3", "-I", "-c", UDP, *map(str, found["ports"])],
            "--network",
            f"container:{anfra}",
            "--memory",
            "64m",
        )
        wait_log(udp, "ready")
        positive = json.loads(
            probe(
                [frontend],
                TRANSPORTS,
                found["host"],
                json.dumps(found["ports"]),
                "reachable",
            )
        )
        gateway_networks = list(services["warehouse_gateway"]["networks"])
        negative = json.loads(
            probe(
                gateway_networks,
                TRANSPORTS,
                found["host"],
                json.dumps(found["ports"]),
                "blocked",
            )
        )
        probe(
            gateway_networks,
            "import subprocess; "
            "assert subprocess.run(['getent','ahostsv4','anfra'],"
            "capture_output=True).returncode != 0",
        )
        config = tmp_path / "gateway"
        config.mkdir()
        (config / "outbound_hosts.json").write_text('["standin.example"]')
        start(
            "gateway",
            gateway_networks,
            PYTHON,
            ["python3", "-I", "/gateway.py"],
            "--pids-limit",
            str(services["warehouse_gateway"]["pids_limit"]),
            "--network-alias",
            "warehouse_gateway_internal",
            "--memory",
            "64m",
            "-v",
            f"{config}:/data/anfra_config:ro",
            "-v",
            f"{ROOT}/stack/runner/src/metrics_book_runner/warehouse_gateway.py:/gateway.py:ro",
        )
        probe(
            ["warehouse_gateway"],
            "from __future__ import annotations\nimport socket\n"
            + inspect.getsource(wait_socket)
            + "\nwait_socket(lambda: socket.create_connection("
            "('warehouse_gateway_internal',3128),1).close())",
        )
        backend_ip = probe(
            ["warehouse_gateway"],
            "import socket; print(socket.gethostbyname('warehouse_gateway_internal'))",
        ).strip()
        egress_probe = r"""
import json,socket,sys
results={}
for host in (sys.argv[1],sys.argv[2]):
    try:
        with socket.create_connection((host,3128),1):
            raise AssertionError('gateway reachable from egress: '+host)
    except OSError as error:results[host]=type(error).__name__
print(json.dumps(results))
"""
        gateway_host = f"{NAME}_{architecture}_gateway"
        egress_boundary = json.loads(
            probe(["egress"], egress_probe, gateway_host, backend_ip)
        )
        # The gateway is on egress too, so its name resolves there; a refused
        # connection proves the proxy port listens only on the internal alias.
        # A name that failed to resolve would leave that port untested.
        assert egress_boundary[gateway_host] == "ConnectionRefusedError", (
            egress_boundary
        )
        relay_config = services["warehouse_relay"]
        relay = start(
            "relay",
            list(relay_config["networks"]),
            relay_config["image"],
            relay_config["command"],
            "--pids-limit",
            str(relay_config["pids_limit"]),
            "--platform",
            f"linux/{architecture}",
            "--network-alias",
            "warehouse_relay_internal",
            "--memory",
            "64m",
        )
        target = start(
            "target",
            ["egress"],
            PYTHON,
            ["python3", "-I", "-c", TARGET],
            "--network-alias",
            "standin.example",
            "--memory",
            "128m",
        )
        wait_log(target, "ready")
        load = json.loads(probe([frontend], LOAD))
        memory = json.loads(
            probe(
                [],
                "import json; cgroup = '/proc/1/root/sys/fs/cgroup/'; "
                "print(json.dumps({'peak': int(open(cgroup + 'memory.peak').read()), "
                "'events': dict((key, int(value)) for key, value in "
                "(line.split() for line in open(cgroup + 'memory.events')))}))",
                pid=relay,
            )
        )
        peak = memory["peak"]
        assert peak > 0
        # The relay's 64 MiB cap is measured on each host's own architecture:
        # amd64 on the VM, arm64 on a Mac. qemu-user, which emulates arm64 on an
        # amd64 host, translates every relay process inside the relay's cgroup,
        # so there the peak is the emulator's too: 69,271,552 bytes on the VM,
        # against 16.22 MiB at most on native arm64. Emulated, the case still
        # proves every transport boundary and the 16 tunnels with their refusal.
        # The kernel's OOM kill count is a bound under emulation too: a kill
        # inside the cgroup fails the case whatever the emulator adds.
        assert memory["events"]["oom_kill"] == 0, memory
        if not emulated:
            assert peak < 64 * 1024 * 1024, memory
        print(
            json.dumps(
                {
                    "architecture": architecture,
                    "reachable": positive,
                    "blocked": negative,
                    "emulated": emulated,
                    "relay_peak_bytes": peak,
                    "relay_memory_events": memory["events"],
                    "egress_to_gateway": egress_boundary,
                    **load,
                }
            )
        )
    finally:
        cleanup(containers, created_networks)
