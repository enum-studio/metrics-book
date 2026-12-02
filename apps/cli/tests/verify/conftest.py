import os
import pwd
from collections.abc import Iterator
from pathlib import Path
from stat import S_ISDIR, S_IWOTH
from tempfile import TemporaryDirectory

import pytest
from verify_support import ORIGIN, Api, Clock

from metrics_book.remote.contracts import WireReply
from metrics_book.remote.transport import Transport
from metrics_book.verify import baseline as baseline_module


def _real_unshared_directories(path: Path) -> bool:
    try:
        for folder in (path, *path.parents):
            mode = folder.lstat().st_mode
            if not S_ISDIR(mode) or mode & S_IWOTH:
                return False
    except OSError:
        return False
    return True


def _account_home() -> Path:
    owner = os.getuid()
    try:
        configured = Path(pwd.getpwuid(owner).pw_dir)
        if not configured.is_absolute():
            pytest.fail("Verify tests need an absolute POSIX account home.")
        home = configured.resolve(strict=True)
        if _real_unshared_directories(home) and home.stat().st_uid == owner:
            return home
    except (KeyError, OSError, RuntimeError):
        pytest.fail("Verify tests could not open the POSIX account home.")
    pytest.fail("Verify tests need an owned account home outside shared directories.")


@pytest.fixture(name="tmp_path")
def verify_tmp_path(tmp_path: Path) -> Iterator[Path]:
    # Pytest's own directory is private, but a shared ancestor such as /tmp
    # is outside the baseline's storage contract.
    if _real_unshared_directories(tmp_path):
        yield tmp_path
    else:
        home = _account_home()
        with TemporaryDirectory(prefix=".mb-verify-", dir=home) as root:
            yield Path(root)


@pytest.fixture(autouse=True)
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    """No test waits: capture's default clock and sleep are this one."""
    fake = Clock()
    for function in (baseline_module.capture, baseline_module.call):
        defaults = function.__kwdefaults__
        assert defaults is not None
        monkeypatch.setitem(defaults, "clock", fake)
        monkeypatch.setitem(defaults, "sleep", fake.sleep)
    return fake


@pytest.fixture(autouse=True)
def api(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Api:
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("MB_CLIENT_ID", raising=False)
    monkeypatch.delenv("MB_PRIVATE_KEY_FILE", raising=False)
    monkeypatch.setenv("MB_API_KEY", "mb_sk_" + "x" * 43)
    monkeypatch.setenv("MB_URL", ORIGIN)
    fake = Api()

    def request(self: Transport, method: str, path: str, **kwargs: object) -> WireReply:
        assert method == "GET", f"{method} {path}"
        parameters = kwargs.get("parameters")
        return fake.reply(
            path, dict(parameters) if isinstance(parameters, dict) else {}
        )

    monkeypatch.setattr(Transport, "request", request)
    return fake
