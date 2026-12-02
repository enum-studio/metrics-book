"""Test services retain separate networks without Docker's shared default pool."""

import ipaddress
import json

import pytest
from restore_server_support import capped_sandbox
from testkit.postgres import container_name, docker
from uid_boundary_security_test import uid_image

__all__ = ["uid_image"]


@pytest.mark.usefixtures("server")
def test_sandbox_networks_keep_their_boundary_with_explicit_private_subnets(
    uid_image: str,
) -> None:
    with capped_sandbox(uid_image):
        network = container_name() + "_sandbox_net"
        for name, internal in ((network, "true"), (network + "_worker", "false")):
            config = json.loads(
                docker("network", "inspect", "--format={{json .IPAM.Config}}", name)
            )
            subnet = ipaddress.ip_network(config[0]["Subnet"])
            assert subnet.is_private and subnet.prefixlen == 28
            assert (
                docker("network", "inspect", "--format={{.Internal}}", name) == internal
            )
