"""Where a test server on this host listens so a container can reach it."""

import errno
import functools
import ipaddress
import socket

from testkit.postgres import container_name, docker, postgres_image

ADD_HOST = "--add-host=host.docker.internal:host-gateway"
"""The docker run option that names this host host.docker.internal."""


@functools.cache
def gateway_address() -> str:
    """The IPv4 address host.docker.internal names in a container with ADD_HOST.

    A client that must reach this host with no DNS lookup at all uses it in
    place of the name: ADD_HOST writes only an IPv4 entry into the container's
    hosts file, so a resolver such as Playwright's driver asks the container's
    DNS server for the name's IPv6 address.
    """
    answer = docker(
        "run",
        "--rm",
        f"--name={container_name()}_gateway",
        "--network=bridge",
        ADD_HOST,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=16",
        "--init",
        "--memory=64m",
        "--entrypoint=getent",
        postgres_image(),
        "ahostsv4",
        "host.docker.internal",
    )
    return str(ipaddress.IPv4Address(answer.split()[0]))


@functools.cache
def listen_address() -> str:
    """The address a host listener binds for containers started with ADD_HOST.

    A Linux engine resolves host-gateway to an address of this host, its bridge
    gateway, and cannot route a container to the host's 127.0.0.1. Docker Desktop
    resolves it inside its VM and forwards that traffic to this host's 127.0.0.1.
    So the listener binds the gateway when it is a local address, and loopback
    when it is not. Never 0.0.0.0. A local gateway must be the default bridge's
    own gateway, so a daemon whose host-gateway-ip names a LAN address is refused
    instead of putting test listeners on that LAN.
    """
    gateway = gateway_address()
    with socket.socket() as probe:
        try:
            probe.bind((gateway, 0))
        except OSError as error:
            if error.errno != errno.EADDRNOTAVAIL:
                raise
            return "127.0.0.1"
    bridge = docker(
        "network",
        "inspect",
        "bridge",
        "--format={{range .IPAM.Config}}{{.Gateway}} {{end}}",
    ).split()
    if gateway not in bridge:
        raise RuntimeError(
            f"host-gateway resolves to {gateway}, a local address that is not the"
            f" default bridge's gateway {bridge}; set the daemon's host-gateway-ip"
            " to the bridge gateway so test listeners stay off other networks"
        )
    return gateway
