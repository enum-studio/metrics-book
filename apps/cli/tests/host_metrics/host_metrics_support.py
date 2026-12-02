import os
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from metrics_book.dev import DevError
from metrics_book.host_metrics_install import HostPaths, InstallOutcome, install

MONITOR = (998, 997)
COMMANDS = ("systemctl", "docker", "getent", "id", "useradd", "userdel")
CHILD_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
Identity = tuple[int, int]


class ExecutorFake:
    """systemd and the account database, with what each command leaves behind."""

    def __init__(self, failure: tuple[str, ...] = ()) -> None:
        self.commands: list[tuple[str, ...]] = []
        self.failure = failure
        self.hooks: dict[tuple[str, ...], Callable[[], None]] = {}
        self.account = False
        self.enabled: set[str] = set()
        self.active: set[str] = set()

    def capture(
        self, argv: Sequence[str], cwd: Path, env: Mapping[str, str] | None = None
    ) -> str:
        assert Path(argv[0]).is_absolute(), argv
        assert env == {"PATH": CHILD_PATH}
        command = (Path(argv[0]).name, *argv[1:])
        self.commands.append(command)
        if hook := self.hooks.get(command):
            hook()
        if command[:2] == ("systemctl", "status"):
            raise DevError("status exited 3", output="unit status")
        if command == self.failure:
            raise DevError("not available")
        match command:
            case ("useradd", *_):
                self.account = True
            case ("userdel", *_):
                self.account = False
            case ("id", flag, _):
                if not self.account:
                    raise DevError("no such user")
                return f"{MONITOR[0 if flag == '-u' else 1]}\n"
            case ("systemctl", "is-enabled", "--quiet", unit):
                if unit not in self.enabled:
                    raise DevError("disabled")
            case ("systemctl", "enable", "--now", unit):
                self.enabled.add(unit)
                self.active.add(unit)
            case ("systemctl", "is-active", "--quiet", unit):
                if unit not in self.active:
                    raise DevError("inactive")
            case ("systemctl", "disable", "--now", unit):
                self.enabled.discard(unit)
                self.active.discard(unit)
            case ("systemctl", "disable", unit):
                self.enabled.discard(unit)
        return ""

    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        self.capture(argv, cwd, env)


class Owners:
    """Real system calls on a temporary root, without being root.

    Only the initial host fixture and explicit owners read as root's. New files
    retain their real owner until fchown, recorded through fstat and lstat.
    """

    def __init__(self, monkeypatch: pytest.MonkeyPatch, root: Path) -> None:
        self.root = root
        self.lchowned: list[Path] = []
        self.lchown_inodes: list[Identity] = []
        self.held: dict[Identity, Identity] = {}
        self.chowned: list[tuple[Identity, int, int]] = []
        self.chmodded: list[tuple[Identity, int]] = []
        self._fstat, self._lstat, self._fchmod = os.fstat, os.lstat, os.fchmod
        self.trust(root)
        monkeypatch.setattr(os, "fstat", lambda fd: self._read(self._fstat(fd)))
        monkeypatch.setattr(
            os, "lstat", lambda *a, **k: self._read(self._lstat(*a, **k))
        )
        monkeypatch.setattr(os, "fchown", self._fchown)
        monkeypatch.setattr(os, "fchmod", self._fchmod_recorded)

    def _read(self, info: os.stat_result) -> os.stat_result:
        uid, gid = self.held.get((info.st_dev, info.st_ino), (info.st_uid, info.st_gid))
        values = list(info)[:10]
        values[4:6] = [uid, gid]
        return os.stat_result(values)

    def _fchown(self, descriptor: int, uid: int, gid: int) -> None:
        info = self._fstat(descriptor)
        identity = info.st_dev, info.st_ino
        # Exercise the real syscall as this user; the overlay supplies root's uid.
        path = next(
            path
            for path in (self.root, *self.root.rglob("*"))
            if (self._lstat(path).st_dev, self._lstat(path).st_ino) == identity
        )
        os.lchown(path, os.getuid(), os.getgid())
        self.lchowned.append(path)
        self.lchown_inodes.append(identity)
        self.chowned.append(((info.st_dev, info.st_ino), uid, gid))
        self.held[(info.st_dev, info.st_ino)] = (uid, gid)

    def _fchmod_recorded(self, descriptor: int, mode: int) -> None:
        info = self._fstat(descriptor)
        self.chmodded.append(((info.st_dev, info.st_ino), mode))
        self._fchmod(descriptor, mode)

    def identity(self, path: Path) -> Identity:
        info = self._lstat(path)
        return info.st_dev, info.st_ino

    def give(self, path: Path, uid: int = 1000, gid: int = 1000) -> None:
        self.held[self.identity(path)] = (uid, gid)

    def trust(self, path: Path) -> None:
        for candidate in (path, *path.rglob("*")):
            self.give(candidate, 0, 0)

    def of(self, path: Path) -> Identity:
        info = os.lstat(path)
        return info.st_uid, info.st_gid

    def changed(self, path: Path) -> set[str]:
        identity = self.identity(path)
        return {
            name
            for name, entries in (("owner", self.chowned), ("mode", self.chmodded))
            if any(entry[0] == identity for entry in entries)
        }


@dataclass
class Host:
    root: Path
    owners: Owners
    executor: ExecutorFake = field(default_factory=ExecutorFake)

    @property
    def paths(self) -> HostPaths:
        return HostPaths(self.root)

    @property
    def textfiles(self) -> Path:
        return self.paths.textfiles("acme")

    @property
    def units(self) -> tuple[Path, Path]:
        return self.paths.service("acme"), self.paths.timer("acme")

    def install(self, textfiles: Path | None = None) -> InstallOutcome:
        return install(
            "acme",
            textfiles or self.textfiles,
            paths=self.paths,
            executor=self.executor,
            euid=lambda: 0,
            system=lambda: "Linux",
        )

    def tree(self) -> dict[str, tuple[int, bytes | None]]:
        return {
            str(path.relative_to(self.root)): (
                path.lstat().st_mode,
                path.read_bytes() if path.is_file() else None,
            )
            for path in self.root.rglob("*")
        }


@pytest.fixture
def host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Host]:
    previous = os.umask(0o022)
    root = tmp_path.resolve()
    for folder, names in (
        ("usr/bin", ("python3", "systemctl", "docker", "getent", "id")),
        ("usr/sbin", ("useradd", "userdel")),
    ):
        (root / folder).mkdir(parents=True)
        for name in names:
            (root / folder / name).touch(mode=0o755)
    (root / "etc/systemd/system").mkdir(parents=True)
    try:
        yield Host(root, Owners(monkeypatch, root))
    finally:
        os.umask(previous)
