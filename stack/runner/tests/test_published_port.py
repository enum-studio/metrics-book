import time
from collections.abc import Callable

import pytest
from testkit.postgres import container_name, postgres_image, published_port


@pytest.mark.parametrize("stopped", [True, False])
def test_published_port_reports_state_or_mapping(
    docker: Callable[..., str], stopped: bool
) -> None:
    name = container_name() + "_published_port"
    command = ("sh", "-c", "echo startup_failure >&2; exit 23") if stopped else ()
    try:
        docker(
            "run",
            "--detach",
            "--name",
            name,
            "--publish=127.0.0.1::5432",
            "--tmpfs=/var/lib/postgresql",
            "--env=POSTGRES_HOST_AUTH_METHOD=trust",
            postgres_image(),
            *command,
        )
        if stopped:
            assert docker("wait", name) == "23"
            with pytest.raises(
                RuntimeError,
                match=r"stopped: exit_code=23.*oom_killed=false.*startup_failure",
            ):
                published_port(name, timeout=3600)
        else:
            port = published_port(name)
            assert docker("port", name, "5432/tcp") == f"127.0.0.1:{port}"
    finally:
        docker("rm", "--force", "--volumes", name)


def test_published_port_waits_for_network(
    docker: Callable[..., str], monkeypatch: pytest.MonkeyPatch
) -> None:
    name = container_name() + "_delayed_port"
    sleep = time.sleep
    published: list[bool] = []

    # The network changes on the first wait only: a busy daemon can report the
    # mapping a poll later, and a second disconnect from none would fail.
    def publish(seconds: float) -> None:
        if published:
            sleep(seconds)
            return
        published.append(True)
        docker("network", "disconnect", "none", name)
        docker("network", "connect", "bridge", name)

    try:
        docker(
            "run",
            "--detach",
            f"--name={name}",
            "--network=none",
            "--publish=127.0.0.1::5432",
            "--entrypoint=sleep",
            postgres_image(),
            "300",
        )
        with pytest.raises(RuntimeError, match="no public port"):
            docker("port", name, "5432/tcp")
        monkeypatch.setattr("testkit.postgres.time.sleep", publish)
        port = published_port(name)
        assert published
        assert docker("port", name, "5432/tcp") == f"127.0.0.1:{port}"
    finally:
        docker("rm", "--force", "--volumes", name)
