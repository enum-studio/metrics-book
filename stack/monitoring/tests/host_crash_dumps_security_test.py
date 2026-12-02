"""The host collector reports whether a crashed runner's memory can reach a
pipe or socket crash handler: fs.suid_dumpable and kernel.core_pattern."""

import importlib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
host = importlib.import_module("host_metrics")
CONTAINER = "b" * 64


def sysctl(directory: Path, dumpable: str, pattern: str) -> Path:
    root = directory / "proc_sys"
    (root / "fs").mkdir(parents=True)
    (root / "kernel").mkdir()
    (root / "fs/suid_dumpable").write_text(dumpable)
    (root / "kernel/core_pattern").write_text(pattern)
    return root


def run(argv: list[str]) -> str:
    if argv[1:3] == ["image", "ls"]:
        return ""
    if argv[1] == "ps":
        return CONTAINER
    if argv[1] == "container":
        return f"{CONTAINER} api 2026-10-28T12:00:00Z healthy"
    return f"{CONTAINER} 1% 12MiB / 1GiB"


@pytest.mark.parametrize(
    ("dumpable", "pattern", "handler"),
    [
        (
            "2\n",
            "|/usr/share/apport/apport -p%p -s%s -c%c -d%d -P%P -u%u -g%g -- %E\n",
            1,
        ),
        ("2\n", "|/usr/lib/systemd/systemd-coredump %P %u %g %s %t %c %h\n", 1),
        ("0\n", "|/usr/share/apport/apport %p\n", 1),
        ("2\n", "@/run/systemd/coredump.socket\n", 1),
        ("2\n", "core\n", 0),
        ("1\n", "/var/crash/core.%e.%p\n", 0),
        ("0\n", " |not a pipe: the kernel reads only the first byte\n", 0),
    ],
)
def test_collector_reports_suid_dumpable_and_a_core_handler(
    tmp_path: Path, dumpable: str, pattern: str, handler: int
) -> None:
    root = sysctl(tmp_path, dumpable, pattern)

    assert host.collect(tmp_path, "host_metrics_probe", run, sysctl=root)

    samples = (tmp_path / "metrics_book_host.prom").read_text().splitlines()
    assert f"metrics_book_host_suid_dumpable {dumpable.strip()}" in samples
    assert f"metrics_book_host_core_handler {handler}" in samples


@pytest.mark.parametrize("dumpable", ["3\n", "\n", "2 2\n", "-1\n"])
def test_an_unknown_suid_dumpable_fails_the_inventory(
    tmp_path: Path, dumpable: str
) -> None:
    root = sysctl(tmp_path, dumpable, "core\n")

    assert not host.collect(tmp_path, "host_metrics_probe", run, sysctl=root)
    assert not (tmp_path / "metrics_book_host.prom").exists()
    assert (tmp_path / "metrics_book_host_status.prom").read_text() == (
        "metrics_book_host_inventory_failed 1\n"
    )


@pytest.mark.parametrize("missing", ["fs/suid_dumpable", "kernel/core_pattern"])
def test_an_unreadable_setting_fails_the_inventory(
    tmp_path: Path, missing: str
) -> None:
    root = sysctl(tmp_path, "0\n", "core\n")
    (root / missing).unlink()

    assert not host.collect(tmp_path, "host_metrics_probe", run, sysctl=root)
    assert not (tmp_path / "metrics_book_host.prom").exists()


def test_under_systemd_the_settings_come_from_its_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # ProcSubset=pid hides /proc/sys in the unit; systemd hands both over.
    credentials = tmp_path / "credentials"
    credentials.mkdir()
    (credentials / "fs.suid_dumpable").write_text("2\n")
    (credentials / "kernel.core_pattern").write_text("|/usr/share/apport/apport\n")
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(credentials))
    safe = sysctl(tmp_path, "0\n", "core\n")

    assert host.collect(tmp_path, "host_metrics_probe", run, sysctl=safe)

    samples = (tmp_path / "metrics_book_host.prom").read_text().splitlines()
    assert "metrics_book_host_suid_dumpable 2" in samples
    assert "metrics_book_host_core_handler 1" in samples


def test_a_missing_credential_fails_the_inventory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    credentials = tmp_path / "credentials"
    credentials.mkdir()
    (credentials / "fs.suid_dumpable").write_text("0\n")
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(credentials))

    assert not host.collect(
        tmp_path, "host_metrics_probe", run, sysctl=sysctl(tmp_path, "0\n", "core\n")
    )
    assert not (tmp_path / "metrics_book_host.prom").exists()
