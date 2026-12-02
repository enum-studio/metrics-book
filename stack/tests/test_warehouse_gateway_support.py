import socket
from collections.abc import Callable
from pathlib import Path

import pytest
import yaml
from warehouse_gateway_support import (
    ROOT,
    cleanup,
    name_for,
    subnet_for,
    wait_socket,
)


def test_checkout_names_and_ranges_do_not_collide() -> None:
    roots = [Path("/tmp/checkout-a"), Path("/tmp/checkout-b")]
    cases = ["sidecar", "network-arm64", "network-amd64"]
    assert len({name_for(case, root) for root in roots for case in cases}) == 6
    assert (
        len({subnet_for(case, root, public=True) for root in roots for case in cases})
        == 6
    )
    assert name_for("network-arm64", roots[0]).startswith("mb_p12_checkout_a_")


def test_probed_names_fit_one_dns_label_in_a_commit_named_checkout() -> None:
    # The VM checks out each commit into a folder named by its full SHA.
    root = Path("/srv/checkouts/a644e08e6f7879fa18bf1386ee16282be5b964e6")
    networks = yaml.safe_load(
        (ROOT / "stack/compose.warehouse_gateway.yml").read_text()
    )["networks"]
    hosts = [
        f"{name_for('relay', root)}_{architecture}_{name}"
        for architecture in ("arm64", "amd64")
        for name in (*networks, "egress", "gateway", "probe")
    ]
    assert max(len(host) for host in hosts) <= 63, max(hosts, key=len)
    assert name_for("relay", root) != name_for("relay", root.with_name("other"))


def test_readiness_retries_dns_within_the_same_deadline() -> None:
    attempts = []
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()

        def connect() -> None:
            attempts.append(1)
            if len(attempts) == 1:
                raise socket.gaierror("DNS not registered yet")
            with socket.create_connection(listener.getsockname(), 1):
                pass

        wait_socket(connect, seconds=1)
    assert len(attempts) == 2

    def refused() -> None:
        raise ConnectionRefusedError("not ready")

    with pytest.raises(TimeoutError):
        wait_socket(refused, seconds=0.05)


def test_cleanup_attempts_remaining_resources_after_a_failure(
    docker: Callable[..., str],
) -> None:
    name = name_for("cleanup")
    network = name + "_net"
    docker("network", "create", "--internal", network)
    with pytest.raises(ExceptionGroup, match="cleanup") as error:
        cleanup([name + "_missing"], [network, network + "_missing"])
    assert len(error.value.exceptions) == 1
    assert (
        docker(
            "network",
            "ls",
            "--filter",
            "name=^" + network + "$",
            "--format",
            "{{.Name}}",
        )
        == ""
    )
