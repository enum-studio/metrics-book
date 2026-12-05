import json
import os
import re
import subprocess
from ipaddress import ip_network
from itertools import combinations
from pathlib import Path

import pytest
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from metrics_book.dev.stack import PASSWORD_NAMES
from metrics_book.project import WarehouseConfig
from metrics_book_runner.warehouses import load_warehouse

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("monitoring", [False, True])
def test_gateway_overlay_keeps_the_cloud_boundary(
    monitoring: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    overlay = yaml.safe_load((ROOT / "stack/compose.warehouse_gateway.yml").read_text())
    assert set(overlay) == {"services", "networks"}
    assert overlay["networks"] == {
        "warehouse_gateway": {"internal": True},
        "warehouse_relay": {"internal": True},
    }
    assert overlay["services"]["warehouse_gateway"]["depends_on"] == {
        "serve_init": {"condition": "service_completed_successfully"}
    }
    assert set(overlay["services"]) == {"anfra", "warehouse_gateway", "warehouse_relay"}
    common = {
        "image",
        "entrypoint",
        "user",
        "security_opt",
        "ulimits",
        "cap_drop",
        "read_only",
        "tmpfs",
        "restart",
        "logging",
        "networks",
        "depends_on",
        "healthcheck",
        "deploy",
        "pids_limit",
    }
    for declared, extra in (
        ("warehouse_relay", "command"),
        ("warehouse_gateway", "volumes"),
    ):
        service = overlay["services"][declared]
        assert set(service) == common | {extra}
        assert service["restart"] == "unless-stopped"
        assert service["tmpfs"] == ["/tmp:size=8m"]
        assert service["pids_limit"] == 64
        assert re.fullmatch(
            r"[a-z0-9./-]+:[0-9a-z.-]+@sha256:[0-9a-f]{64}", service["image"]
        )
    assert set(overlay["services"]["anfra"]) == {"networks", "environment", "ulimits"}
    for service in overlay["services"].values():
        assert service["ulimits"] == {"core": 1}
    assert overlay["services"]["anfra"]["networks"] == {"warehouse_relay": {}}
    assert set(overlay["services"]["anfra"]["environment"]) == {
        "ANFRA_CANAL_QUERY_ENV_HTTPS_PROXY",
        "ANFRA_CANAL_QUERY_ENV_HTTP_PROXY",
    }
    environment = {name: os.environ[name] for name in ("PATH", "HOME")}
    environment.update(
        {
            f"MB_{name}_IMAGE": "test:dummy"
            for name in ("API", "JOBS", "ANFRA", "CERBOS")
        }
    )
    environment.update(dict.fromkeys(PASSWORD_NAMES, "test-only-password"))
    environment.update(
        MB_API_PORT="31234",
        MB_DEV_SUBNET_PREFIX="10.253.252",
        BACKUP_AGE_IDENTITY="test-only",
        BACKUP_AGE_RECIPIENT="test-only",
    )
    command = ["docker", "compose", "--env-file", "/dev/null"]
    for name in ("compose.yml", "compose.warehouse_gateway.yml", "dev/compose.dev.yml"):
        command += ["-f", str(ROOT / "stack" / name)]
    if monitoring:
        command += ["--profile", "restarts_only"]
    result = subprocess.run(
        [*command, "config", "--format", "json"],
        check=False,
        env=environment,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    config = json.loads(result.stdout)
    services = config["services"]
    assert services["api"]["environment"]["ANFRA_URL"] == "http://anfra:7878"
    assert set(services["anfra"]["networks"]) == {
        "query",
        "warehouse",
        "warehouse_relay",
    }
    assert all(
        config["networks"][name]["internal"] for name in services["anfra"]["networks"]
    )
    assert {
        name
        for name, service in services.items()
        if "warehouse_gateway" in service["networks"]
    } == {"warehouse_relay", "warehouse_gateway"}
    gateway = services["warehouse_gateway"]
    assert not set(services["anfra"]["networks"]) & set(gateway["networks"])
    relay = services["warehouse_relay"]
    assert set(relay["networks"]) == {"warehouse_gateway", "warehouse_relay"}
    assert all(config["networks"][name]["internal"] for name in relay["networks"])
    assert not relay.get("volumes") and not relay.get("environment")
    assert not relay.get("secrets") and not relay.get("ports")
    assert relay["read_only"] and relay["cap_drop"] == ["ALL"]
    assert relay["security_opt"] == ["no-new-privileges:true"]
    assert relay["user"] == "1000:1000"
    assert relay["deploy"]["resources"]["limits"] == {
        "memory": "67108864",
        "cpus": 0.25,
        "pids": 64,
    }
    assert relay["logging"]["options"] == {"max-size": "10m", "max-file": "3"}
    assert relay["healthcheck"]["test"][:2] == ["CMD", "socat"]
    assert relay["entrypoint"] == ["socat"]
    assert relay["command"] == [
        "-T",
        "610",
        "TCP4-LISTEN:3128,bind=warehouse_relay_internal,reuseaddr,fork,max-children=32",
        "TCP4:warehouse_gateway_internal:3128,connect-timeout=10",
    ]
    assert "@sha256:" in relay["image"]
    checkout = ip_network(f"{environment['MB_DEV_SUBNET_PREFIX']}.0/24")
    subnets = {
        name: [ip_network(entry["subnet"]) for entry in network["ipam"]["config"]]
        for name, network in config["networks"].items()
    }
    for name in ("warehouse_gateway", "warehouse_relay"):
        assert config["networks"][name]["internal"]
        assert len(subnets[name]) == 1
        assert subnets[name][0].prefixlen == 28
        assert subnets[name][0].subnet_of(checkout)
    for first, second in combinations(
        [subnet for ranges in subnets.values() for subnet in ranges], 2
    ):
        assert not first.overlaps(second)
    assert set(gateway["networks"]) == {"warehouse_gateway", "egress"}
    assert gateway["deploy"]["resources"]["limits"] == {
        "memory": "67108864",
        "cpus": 0.25,
        "pids": 64,
    }
    assert "@sha256:" in gateway["image"]
    assert gateway["entrypoint"] == ["python3", "-I", "/gateway.py"]
    assert not gateway.get("profiles")
    assert not gateway.get("environment") and not gateway.get("secrets")
    assert gateway["read_only"] and gateway["cap_drop"] == ["ALL"]
    assert gateway["security_opt"] == ["no-new-privileges:true"]
    assert gateway["user"] == "1000:1000" and not gateway.get("ports")
    assert gateway["restart"] == "unless-stopped"
    assert gateway["tmpfs"] == ["/tmp:size=8m"]
    assert gateway["healthcheck"]["test"][:4] == ["CMD", "python3", "-I", "-c"]
    assert "warehouse_gateway_internal" in gateway["healthcheck"]["test"][4]
    assert gateway["logging"]["options"] == {"max-size": "10m", "max-file": "3"}
    assert gateway["volumes"] == [
        {
            "type": "volume",
            "source": "anfra_config",
            "target": "/data/anfra_config",
            "read_only": True,
            "volume": {"subpath": "gateway"},
        },
        {
            "type": "bind",
            "source": str(
                ROOT / "stack/runner/src/metrics_book_runner/warehouse_gateway.py"
            ),
            "target": "/gateway.py",
            "read_only": True,
            "bind": {"create_host_path": False},
        },
    ]
    assert (
        services["anfra"]["environment"]["ANFRA_CANAL_QUERY_ENV_HTTPS_PROXY"]
        == "http://warehouse_relay_internal:3128"
    )
    assert (
        services["anfra"]["environment"]["ANFRA_CANAL_QUERY_ENV_HTTP_PROXY"]
        == "http://warehouse_relay_internal:3128"
    )
    declared = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]
    # Each limit at its default: MB_JOBS_MEMORY unset, as on an 8 GB VM.
    caps = [
        re.sub(
            r"^\$\{MB_JOBS_MEMORY:-(.+)\}$",
            r"\1",
            service["deploy"]["resources"]["limits"]["memory"],
        )
        for service in declared.values()
    ]
    assert (
        sum(int(value[:-1]) * (1024 if value.endswith("g") else 1) for value in caps)
        + 128
        == 8096
    )
    for kind, settings in (
        (
            "bigquery",
            {
                "project": "test",
                "location": "EU",
                "reader_service_account": "reader@test.iam.gserviceaccount.com",
                "max_bytes_billed_per_query": 1,
                "max_chain_runs_per_day": 1,
            },
        ),
        (
            "snowflake",
            {
                "account": "test",
                "database": "test",
                "warehouse": "test",
                "owner_user": "owner",
                "owner_role": "owner",
                "reader_user": "reader",
                "reader_role": "reader",
                "statement_timeout_seconds": 30,
                "max_chain_runs_per_day": 1,
            },
        ),
    ):
        sentinels = tuple(
            rsa.generate_private_key(public_exponent=65537, key_size=2048)
            .private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
            .decode()
            for _ in range(2)
        )
        variables = (
            (
                "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
                "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
            )
            if kind == "bigquery"
            else (
                "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
                "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
            )
        )
        for variable, value in zip(variables, sentinels, strict=True):
            monkeypatch.setenv(variable, value)
        output = tmp_path / kind
        load_warehouse(WarehouseConfig(kind, settings)).prepare_serving(
            tmp_path / "missing.json", output
        )
        for path in output.rglob("*"):
            if path.is_dir():
                continue
            if path.is_symlink():
                assert path.readlink() == Path(
                    "/run/anfra_credentials/data_sources.yml"
                )
                continue
            for value in sentinels:
                assert value not in path.read_text()
    assert (output / "gateway/outbound_hosts.json").is_file()
    readers = {
        name
        for name, service in services.items()
        for mount in service.get("volumes", [])
        if mount.get("source") == "anfra_config" and mount.get("read_only")
    }
    assert readers == {"anfra", "warehouse_gateway"}
