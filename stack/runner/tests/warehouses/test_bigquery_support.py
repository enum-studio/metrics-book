import bigquery_support as support
import pytest

from metrics_book_runner.context import JobContext


def test_emulators_own_distinct_containers(monkeypatch: pytest.MonkeyPatch) -> None:
    commands: list[tuple[str, ...]] = []

    def docker(*arguments: str) -> str:
        commands.append(arguments)
        return "127.0.0.1:9050"

    monkeypatch.setattr(support, "docker", docker)
    monkeypatch.setattr(
        support.BoundedEmulatorClient, "list_datasets", lambda *a, **k: []
    )
    emulator = support.start_emulator
    with emulator() as first, emulator() as second:
        runs = [command for command in commands if command[0] == "run"]
        names = [run[run.index("--name") + 1] for run in runs]
        assert len(set(names)) == 2
        assert [first.container, second.container] == names
        assert all(run[run.index("--pids-limit") + 1] == "512" for run in runs)
        assert all("--init" in run for run in runs)
    assert commands[-2:] == [
        ("rm", "--force", "--volumes", name) for name in names[::-1]
    ]


def test_emulator_reuses_container_and_resets_every_catalog(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    commands: list[tuple[str, ...]] = []
    datasets: list[str] = []
    deleted: list[str] = []

    def docker(*arguments: str) -> str:
        commands.append(arguments)
        return "127.0.0.1:9050"

    def delete(client: object, dataset: str, **kwargs: object) -> None:
        assert kwargs["delete_contents"] is True
        deleted.append(dataset)
        datasets.remove(dataset)

    monkeypatch.setattr(support, "docker", docker)
    monkeypatch.setattr(
        support.BoundedEmulatorClient, "list_datasets", lambda *a, **k: list(datasets)
    )
    monkeypatch.setattr(support.BoundedEmulatorClient, "delete_dataset", delete)
    emulator = support.ModuleEmulator()
    containers = []
    with emulator.stack:
        for index in range(21):
            if index == 20:
                datasets.clear()  # Restarting discards the old container's catalog.
            context = JobContext.__new__(JobContext)
            client = emulator.reset(context)
            assert client.context is context
            containers.append(client.container)
            assert datasets == []
            datasets.extend(["marts", f"query_job_{index}"])
    assert len({*containers[:20]}) == 1
    assert containers[20] != containers[0]
    assert len([command for command in commands if command[0] == "run"]) == 2
    assert deleted == [
        name for i in range(1, 20) for name in ("marts", f"query_job_{i - 1}")
    ]
