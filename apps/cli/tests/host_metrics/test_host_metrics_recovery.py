import os
import signal

import pytest
from host_metrics_support import Host

from metrics_book import host_metrics_install as module
from metrics_book.output.refusal import RefusalError


def test_hangup_rolls_back(host: Host) -> None:
    before = host.tree()
    previous = signal.signal(signal.SIGHUP, lambda *_: None)
    host.executor.hooks[module.USERADD] = lambda: signal.raise_signal(signal.SIGHUP)
    try:
        with pytest.raises(RefusalError) as failure:
            host.install()
    finally:
        signal.signal(signal.SIGHUP, previous)
    assert failure.value.refusals[0].value == "SIGHUP"
    assert host.tree() == before and not host.executor.account


def test_failed_rerun_restores_original_modes(host: Host) -> None:
    host.install()
    (host.paths.collector / "host_metrics.py").chmod(0o640)
    host.units[1].chmod(0o600)
    before = host.tree()
    host.executor.failure = ("systemctl", "start", host.units[0].name)
    with pytest.raises(RefusalError):
        host.install()
    assert host.tree() == before


def test_remove_checks_the_units_directory_before_disabling(host: Host) -> None:
    host.install()
    host.units[0].parent.chmod(0o775)
    before = host.tree()
    host.executor.commands.clear()
    with pytest.raises(RefusalError):
        module.remove(
            "acme",
            paths=host.paths,
            executor=host.executor,
            euid=lambda: 0,
            system=lambda: "Linux",
        )
    assert not host.executor.commands
    assert host.units[1].name in host.executor.enabled
    assert host.tree() == before


def test_rerun_sweeps_only_install_temporaries_in_fixed_directories(host: Host) -> None:
    host.install()
    folders = (host.paths.collector, host.units[0].parent)
    outside = host.textfiles / ".mb-install-output"
    outside.touch()
    for folder in folders:
        (folder / ".mb-install-killed").touch()
        (folder / ".mb-install").touch()
        (folder / ".mb-other-file").touch()
    host.install()
    assert outside.exists()
    for folder in folders:
        assert not (folder / ".mb-install-killed").exists()
        assert (folder / ".mb-install").exists()
        assert (folder / ".mb-other-file").exists()


def test_failed_rerun_preserves_active_disabled_timer(host: Host) -> None:
    host.install()
    timer = host.units[1].name
    host.executor.enabled.clear()
    host.executor.active.add(timer)
    host.executor.failure = ("systemctl", "start", host.units[0].name)
    with pytest.raises(RefusalError):
        host.install()
    assert timer in host.executor.active
    assert timer not in host.executor.enabled


def test_signal_during_useradd_is_deferred_until_undo_is_registered(host: Host) -> None:
    before = host.tree()

    def interrupted() -> None:
        host.executor.account = True
        signal.raise_signal(signal.SIGTERM)

    host.executor.hooks[module.USERADD] = interrupted
    with pytest.raises(RefusalError):
        host.install()
    assert not host.executor.account
    assert host.tree() == before


def test_owners_distinguish_chown_from_chmod(host: Host) -> None:
    path = host.root / "unowned"
    path.touch()
    assert host.owners.of(path) == (os.getuid(), os.getgid())
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fchmod(descriptor, 0o644)
        assert host.owners.changed(path) == {"mode"}
        os.fchown(descriptor, 0, 0)
        assert host.owners.changed(path) == {"owner", "mode"}
    finally:
        os.close(descriptor)
