import runpy
import sys
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager
from pathlib import Path
from typing import Any

import pytest
import test_monitoring_config


@pytest.fixture(autouse=True)
def safe_crash_dump_settings(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Hands the collector a host whose crash dumps are safe, on any OS.

    The collector reads the real /proc/sys, which a Mac lacks. Tests import it
    as a module or load it with runpy.run_path; both copies get this folder.
    The tests of these settings pass their own folder to collect().
    """
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    sysctl = tmp_path_factory.mktemp("proc_sys")
    (sysctl / "fs").mkdir()
    (sysctl / "kernel").mkdir()
    (sysctl / "fs/suid_dumpable").write_text("0\n")
    (sysctl / "kernel/core_pattern").write_text("core\n")
    if "host_metrics" in sys.modules:
        monkeypatch.setattr(sys.modules["host_metrics"], "PROC_SYS", sysctl)
    run_path = runpy.run_path

    def load(path: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
        module = run_path(path, *args, **kwargs)
        if Path(path).name == "host_metrics.py":
            # run_path returns a copy; collect() reads the namespace it ran in.
            module["collect"].__globals__["PROC_SYS"] = sysctl
        return module

    monkeypatch.setattr(runpy, "run_path", load)


@pytest.fixture(scope="session", autouse=True)
def release_shared_rules_database() -> Iterator[None]:
    yield
    test_monitoring_config.stop_shared_rules_database()


# Tests reach the Docker daemon only through these helpers, so the light set
# leaves them out and the full run keeps them.
@pytest.fixture(name="docker")
def docker_helper(docker_engine: None) -> Callable[..., str]:
    return test_monitoring_config.docker


@pytest.fixture(name="container")
def container_helper(
    docker_engine: None,
) -> Callable[..., AbstractContextManager[str]]:
    return test_monitoring_config.container


@pytest.fixture(name="port")
def port_helper(docker_engine: None) -> Callable[[str, int], str]:
    return test_monitoring_config.port


@pytest.fixture(name="wait_http")
def wait_http_helper(docker_engine: None) -> Callable[..., None]:
    return test_monitoring_config.wait_http


@pytest.fixture(name="rules_engine")
def rules_engine_helper(
    docker_engine: None,
) -> Callable[[Path], AbstractContextManager[tuple[str, str]]]:
    return test_monitoring_config.rules_engine


@pytest.fixture(name="evaluate")
def evaluate_helper(docker_engine: None) -> Callable[..., set[str]]:
    return test_monitoring_config.evaluate


@pytest.fixture(name="replay")
def replay_helper(docker_engine: None) -> Callable[..., None]:
    return test_monitoring_config.replay


@pytest.fixture(name="receiver_instance")
def receiver_instance_helper(
    docker_engine: None,
) -> Callable[..., AbstractContextManager[str]]:
    return test_monitoring_config.receiver_instance
