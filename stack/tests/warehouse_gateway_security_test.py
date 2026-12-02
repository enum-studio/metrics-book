import ipaddress
import json
import shutil
import time
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

import pytest
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from warehouse_gateway_support import (
    PYTHON,
    ROOT,
    cleanup,
    docker,
    name_for,
    subnet_for,
)

from metrics_book_runner.warehouse_gateway import HEAD_SECONDS

NAME = name_for("sidecar")


@pytest.mark.parametrize("kind", ["bigquery", "snowflake", "echo"])
def test_pinned_query_sidecar_uses_the_gateway_proxy(
    docker: Callable[..., str], tmp_path: Path, kind: str
) -> None:
    project = tmp_path / "project"
    shutil.copytree(ROOT / "stack/probe/project", project)
    config = project / ".anfra"
    config.mkdir(exist_ok=True)
    (config / "data_sources.yml").unlink(missing_ok=True)
    key = (
        rsa.generate_private_key(public_exponent=65537, key_size=2048)
        .private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        .decode()
    )
    account = {
        "type": "service_account",
        "project_id": "test",
        "private_key_id": "throwaway",
        "private_key": key,
        "client_email": "reader@test.iam.gserviceaccount.com",
        "token_uri": "https://oauth2.googleapis.com/token",
    }
    connection = (
        {"project_id": "test", "credentials_json": json.dumps(account)}
        if kind == "bigquery"
        else {
            "host": "sample-org.snowflakecomputing.com",
            "port": 443,
            "user": "reader",
            "dbname": "analytics",
            "warehouse": "compute_wh",
            "private_key": key,
        }
    )
    (config / "data_sources.yml").write_text(
        yaml.safe_dump(
            {"data_sources": {"serve": {"type": kind, "connection": connection}}}
        )
    )
    (config / "outbound_hosts.json").write_text(
        '["target.example"]' if kind == "echo" else "[]"
    )
    case = f"sidecar_{kind}"
    prefix = name_for(case, tmp_path)
    network, gateway, anfra = (
        f"{prefix}_{part}" for part in ("net", "gateway", "anfra")
    )
    image = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["x-base-images"][
        "anfra"
    ]
    hardening = [
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--read-only",
        "--user",
        "1000:1000",
        "--cpus",
        "0.25",
    ]
    subnet = subnet_for(case, tmp_path, public=True)
    address = str(ipaddress.ip_network(subnet)[2])
    containers: list[str] = []
    network_id = docker(
        "network", "create", "--internal", "--subnet", subnet, network
    ).strip()
    try:
        gateway_id = docker(
            "create",
            "--name",
            gateway,
            "--network",
            network,
            "--ip",
            address,
            "--network-alias",
            "warehouse_gateway_internal",
            "--network-alias",
            "target.example",
            *hardening,
            "--memory",
            "64m",
            "-v",
            f"{config}:/data/anfra_config:ro",
            "-v",
            str(ROOT / "stack/runner/src/metrics_book_runner/warehouse_gateway.py")
            + ":/gateway.py:ro",
            PYTHON,
            "python3",
            "-I",
            "/gateway.py",
        ).strip()
        containers.append(gateway_id)
        docker("start", gateway_id)
        if kind == "echo":
            probe = r"""
import socket, threading, time
until = time.monotonic() + 5
while True:
    try:
        with socket.create_connection(("warehouse_gateway_internal", 3128), timeout=1):
            break
    except ConnectionRefusedError:
        if time.monotonic() >= until:
            raise
        time.sleep(0.05)
server = socket.create_server(("0.0.0.0", 443))
def echo():
    peer, _ = server.accept()
    with peer:
        peer.sendall(peer.recv(6))
threading.Thread(target=echo, daemon=True).start()
endpoint = ("warehouse_gateway_internal", 3128)
with socket.create_connection(endpoint, timeout=3) as client:
    client.sendall(b"CONNECT target.example:443 HTTP/1.1\r\n\r\n")
    assert client.recv(4096) == b"HTTP/1.1 200 Connection Established\r\n\r\n"
    client.sendall(b"opaque")
    assert client.recv(6) == b"opaque"
"""
            docker("exec", gateway, "python3", "-I", "-c", probe)
            until = time.monotonic() + 5
            logs = ""
            while time.monotonic() < until:
                logs = docker("logs", gateway)
                if any(
                    json.loads(line)["decision"] == "allowed"
                    and json.loads(line)["bytes_in"] == 6
                    and json.loads(line)["bytes_out"] == 6
                    for line in logs.splitlines()
                ):
                    break
                time.sleep(0.05)
            assert any(
                json.loads(line)["decision"] == "allowed"
                and json.loads(line)["bytes_in"] == 6
                and json.loads(line)["bytes_out"] == 6
                for line in logs.splitlines()
            )
            return
        anfra_id = docker(
            "create",
            "--name",
            anfra,
            "--network",
            network,
            *hardening,
            "--memory",
            "1984m",
            "--tmpfs",
            "/tmp:size=64m",
            "--tmpfs",
            "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,exec",
            "-v",
            f"{project}:/repo:ro",
            "--workdir",
            "/repo",
            "-e",
            "ANFRA_CANAL_QUERY_ENV_HTTPS_PROXY=http://warehouse_gateway_internal:3128",
            "-e",
            "ANFRA_CANAL_QUERY_ENV_HTTP_PROXY=http://warehouse_gateway_internal:3128",
            "-e",
            "CI=1",
            image,
            "query",
            "--dataset",
            "ecommerce_sales",
            "explore { measures { number_of_orders } }",
        )
        containers.append(anfra_id.strip())
        # This namespace has one internal network and no published port or other route.
        assert json.loads(docker("network", "inspect", network))[0]["Internal"]
        docker("start", anfra)
        host = (
            "oauth2.googleapis.com"
            if kind == "bigquery"
            else "sample-org.snowflakecomputing.com"
        )
        until = time.monotonic() + 45
        logs = ""
        while time.monotonic() < until:
            logs = docker("logs", gateway)
            if f'"host": "{host}"' in logs:
                break
            if (
                docker("inspect", "--format", "{{.State.Running}}", anfra).strip()
                == "false"
            ):
                break
            time.sleep(0.2)
        assert f'"host": "{host}"' in logs, "sidecar did not reach the gateway"
    finally:
        cleanup(containers, [network_id])


def test_gateway_bounds_backpressure_heads_and_egress_binding(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    assert HEAD_SECONDS == 10
    public, private = NAME + "_load_pub", NAME + "_load_priv"
    gateway, peer = NAME + "_load_gateway", NAME + "_load_peer"
    public_subnet = subnet_for("pressure-public", public=True)
    private_subnet = subnet_for("pressure-private")
    public_addresses = ipaddress.ip_network(public_subnet)
    private_address = str(ipaddress.ip_network(private_subnet)[2])
    hosts = tmp_path / "hosts"
    hosts.mkdir()
    (hosts / "outbound_hosts.json").write_text('["pressure.example"]')
    flags = [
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
    probe = r"""
import json,socket,threading,time
def target(peer):
    try:
        with peer:
            peer.recv(5)
            while True: peer.sendall(b"x"*8192)
    except OSError:
        return
def listen():
    server=socket.create_server(("0.0.0.0",443))
    while True:
        peer,_=server.accept()
        threading.Thread(target=target,args=(peer,),daemon=True).start()
threading.Thread(target=listen,daemon=True).start()
endpoint=("warehouse_gateway_internal",3128)
def request():
    peer=socket.create_connection(endpoint,timeout=3)
    peer.sendall(b"CONNECT pressure.example:443 HTTP/1.1\r\n\r\n")
    head=peer.recv(4096)
    return peer,head
until=time.monotonic()+10
while True:
    try:
        health=socket.create_connection(endpoint,timeout=1)
        health.close()
        break
    except ConnectionRefusedError:
        if time.monotonic()>until: raise
        time.sleep(.05)
clients=[]
for _ in range(16):
    peer,head=request()
    assert b" 200 " in head,head
    peer.setsockopt(socket.SOL_SOCKET,socket.SO_RCVBUF,4096)
    peer.sendall(b"blast")
    peer.setblocking(False)
    clients.append(peer)
overflow,head=request()
assert b" 503 " in head,head
overflow.close()
print("backpressure",flush=True)
until=time.monotonic()+5
while time.monotonic()<until:
    for peer in clients:
        try: peer.send(b"x"*8192)
        except BlockingIOError: pass
    time.sleep(.01)
for peer in clients:peer.close()
until=time.monotonic()+5
while True:
    peer,head=request()
    peer.close()
    if b" 200 " in head:break
    assert time.monotonic()<until
    time.sleep(.05)
silent=[socket.create_connection(endpoint,timeout=3) for _ in range(256)]
for peer in silent:
    peer.settimeout(120)
    while peer.recv(8192): pass
    peer.close()
peer,head=request()
peer.close()
assert b" 200 " in head,head
print(json.dumps({"backpressured":16,"silent":256,"recovered":True}),flush=True)
"""
    docker("network", "create", "--internal", "--subnet", public_subnet, public)
    docker("network", "create", "--internal", "--subnet", private_subnet, private)
    process = None
    try:
        docker(
            "run",
            "-d",
            "--name",
            gateway,
            "--network",
            public,
            "--network-alias",
            "warehouse_gateway_internal",
            "--ip",
            str(public_addresses[2]),
            *flags,
            "--memory",
            "64m",
            "-v",
            f"{hosts}:/data/anfra_config:ro",
            "-v",
            str(ROOT / "stack/runner/src/metrics_book_runner/warehouse_gateway.py")
            + ":/gateway.py:ro",
            PYTHON,
            "python3",
            "-I",
            "/gateway.py",
        )
        docker("network", "connect", "--ip", private_address, private, gateway)
        docker(
            "run",
            "-d",
            "--name",
            peer,
            "--network",
            private,
            *flags,
            "--memory",
            "128m",
            PYTHON,
            "sleep",
            "120",
        )
        readiness = r"""
import socket,time
until=time.monotonic()+5
while True:
    try:
        socket.create_connection(("warehouse_gateway_internal",3128),timeout=1).close()
        break
    except ConnectionRefusedError:
        if time.monotonic()>until:raise
        time.sleep(.05)
"""
        docker("exec", gateway, "python3", "-I", "-c", readiness)
        # A peer sharing only egress must have no listener to reach.
        rejection = r"""
import socket
try:
    socket.create_connection((ADDRESS,3128),timeout=1)
except OSError:
    pass
else:
    raise AssertionError("gateway listens on egress")
"""
        docker(
            "exec",
            peer,
            "python3",
            "-I",
            "-c",
            rejection.replace("ADDRESS", repr(private_address)),
        )
        docker(
            "network",
            "connect",
            "--alias",
            "pressure.example",
            "--ip",
            str(public_addresses[3]),
            public,
            peer,
        )
        process = subprocess.Popen(
            ["docker", "exec", peer, "python3", "-I", "-c", probe],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert process.stdout is not None
        assert process.stdout.readline().strip() == "backpressure"
        usage = docker(
            "stats", "--no-stream", "--format", "{{.MemUsage}}", gateway
        ).strip()
        output, errors = process.communicate(timeout=25)
        assert process.returncode == 0, errors
        assert (
            docker("inspect", "--format", "{{.State.OOMKilled}}", gateway).strip()
            == "false"
        )
        result = json.loads(output)
        result["memory_during_backpressure"] = usage
        peak = int(
            docker(
                "exec",
                gateway,
                "python3",
                "-I",
                "-c",
                "print(open('/sys/fs/cgroup/memory.peak').read())",
            )
        )
        assert peak <= 64 * 1024 * 1024, peak
        result["peak_bytes"] = peak
        (tmp_path / "python_load.json").write_text(json.dumps(result, indent=2))
        print(json.dumps(result))
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            process.communicate(timeout=5)
        docker("rm", "-f", peer, gateway)
        docker("network", "rm", private)
        docker("network", "rm", public)
