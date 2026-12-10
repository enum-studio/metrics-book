import subprocess

import pytest
from testkit import postgres
from testkit.postgres import Database, joined


@pytest.fixture
def disconnect_fails(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, ...]]:
    calls: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        calls.append(arguments)
        if arguments[:2] == ("network", "disconnect"):
            raise RuntimeError(f"docker network exited with 1: {arguments[-1]}")
        return ""

    monkeypatch.setattr(postgres, "docker", docker)
    return calls


SERVERS = (Database("first", 1), Database("second", 2))


@pytest.mark.parametrize(
    "named",
    [("--name=probe",), ("--name", "probe"), ()],
    ids=["equals", "pair", "none"],
)
def test_a_timed_out_run_is_removed_while_its_client_waits(
    monkeypatch: pytest.MonkeyPatch, named: tuple[str, ...]
) -> None:
    """The daemon still creates the container after the first removal, so the
    client is not killed before a later one ends its request."""
    events: list[str] = []

    class Client:
        returncode: int | None = None

        def __init__(self, argv: list[str], **options: object) -> None:
            pass

        def __enter__(self) -> "Client":
            return self

        def __exit__(self, *error: object) -> None:
            pass

        def communicate(self, timeout: float) -> tuple[str, str]:
            # The second removal is the first to find a container.
            if events.count("rm probe") < 2:
                raise subprocess.TimeoutExpired("docker", timeout)
            self.returncode = 137
            return "", ""

        def poll(self) -> int | None:
            return self.returncode

        def kill(self) -> None:
            events.append("client killed")
            self.returncode = -9

    run = postgres.docker

    def docker(*arguments: str) -> str:
        assert arguments[:3] == ("rm", "--force", "--volumes")
        events.append(f"rm {arguments[3]}")
        return ""

    monkeypatch.setattr(postgres.subprocess, "Popen", Client)
    monkeypatch.setattr(postgres, "docker", docker)
    with pytest.raises(RuntimeError, match="docker run timed out after 3s"):
        run("run", "--rm", *named, "image", timeout=3)
    # Two while the client waits, one for a detached run's container.
    assert events == (["rm probe"] * 3 if named else ["client killed"])


def test_joined_keeps_the_body_exception_and_notes_disconnect_failures(
    disconnect_fails: list[tuple[str, ...]],
) -> None:
    with (
        pytest.raises(ValueError, match="body failed") as caught,
        joined("net", *SERVERS),
    ):
        raise ValueError("body failed")
    assert [call[-1] for call in disconnect_fails if call[1] == "disconnect"] == [
        "first",
        "second",
    ]
    assert caught.value.__notes__ == [
        "network disconnect also failed: docker network exited with 1: first",
        "network disconnect also failed: docker network exited with 1: second",
    ]


def test_joined_raises_a_disconnect_failure_after_a_clean_body(
    disconnect_fails: list[tuple[str, ...]],
) -> None:
    with pytest.raises(RuntimeError, match="first"), joined("net", *SERVERS):
        pass
    assert [call[-1] for call in disconnect_fails if call[1] == "disconnect"] == [
        "first",
        "second",
    ]


@pytest.mark.parametrize("prior_overlaps", [0, 1, 8])
def test_worker_subnet_retries_only_available_candidates(
    monkeypatch: pytest.MonkeyPatch, prior_overlaps: int
) -> None:
    calls: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        calls.append(arguments)
        if len(calls) <= prior_overlaps:
            raise RuntimeError("Pool overlaps with other one on this address space")
        return "created-id"

    monkeypatch.setattr(postgres, "docker", docker)
    if prior_overlaps == 8:
        with pytest.raises(RuntimeError, match="overlaps"):
            postgres.create_private_network("worker", internal=True)
    else:
        assert postgres.create_private_network("worker", internal=True) == "created-id"
    assert len(calls) == min(prior_overlaps + 1, 8)
    assert len({call[2] for call in calls}) == len(calls)
    for call in calls:
        assert call[:2] == ("network", "create")
        assert call[2].startswith("--subnet=10.") and call[2].endswith("/28")
    assert all(call[3:] == ("--internal", "worker") for call in calls)


def test_worker_does_not_remove_a_network_after_creation_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        calls.append(arguments)
        raise RuntimeError("network already exists")

    monkeypatch.setattr(postgres, "docker", docker)
    with (
        pytest.raises(RuntimeError, match="already exists"),
        postgres.container_network(SERVERS[0]),
    ):
        pytest.fail("creation failed")
    assert [call[:2] for call in calls] == [("network", "create")]


def test_worker_network_cleanup_uses_its_created_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        calls.append(arguments)
        return "created-id"

    monkeypatch.setattr(postgres, "docker", docker)
    with (
        pytest.raises(ValueError, match="body failed"),
        postgres.container_network(SERVERS[0]) as name,
    ):
        assert name == calls[0][-1]
        raise ValueError("body failed")
    assert calls[-1] == ("network", "rm", "created-id")
    assert calls[1][-2:] == calls[2][-2:] == ("created-id", SERVERS[0].container)


def test_two_disposable_worker_networks_clean_up_independently(
    testkit_postgres: Database,
) -> None:
    with postgres.container_network(testkit_postgres) as first:
        first_id = postgres.docker("network", "inspect", "-f", "{{.Id}}", first)
        with pytest.raises(RuntimeError, match="already exists"):
            postgres.create_private_network(first)
        assert postgres.docker("network", "inspect", "-f", "{{.Id}}", first) == first_id
        with postgres.container_network(testkit_postgres) as second:
            second_id = postgres.docker("network", "inspect", "-f", "{{.Id}}", second)
            assert first_id != second_id
            for network in (first_id, second_id):
                assert (
                    postgres.docker(
                        "network", "inspect", "-f", "{{len .Containers}}", network
                    )
                    == "1"
                )
        assert not postgres.docker("network", "ls", "-q", "--filter", f"id={second_id}")
        assert postgres.docker("network", "inspect", "-f", "{{.Id}}", first) == first_id
    assert not postgres.docker("network", "ls", "-q", "--filter", f"id={first_id}")
