import json
import os
import secrets
import subprocess
import sys
import time
from pathlib import Path
from textwrap import dedent

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import JsonValue, device
from metrics_book.remote.contracts import WireReply
from metrics_book.remote.store import (
    LoginToken,
    credentials_path,
    login_lock,
    write_login,
)


def test_poll_scheduling(monkeypatch: pytest.MonkeyPatch) -> None:
    elapsed = 0.0
    polls: list[float] = []
    answers = iter(
        [
            WireReply(400, {"error": "authorization_pending"}, None, None),
            WireReply(400, {"error": "slow_down"}, None, None),
            WireReply(400, {"error": "authorization_pending"}, None, None),
            WireReply(429, {}, None, "17"),
            WireReply(400, {"error": "authorization_pending"}, None, None),
        ]
    )

    def sleep(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    def request(*args: object, **kwargs: object) -> WireReply:
        polls.append(elapsed)
        return next(answers)

    monkeypatch.setattr(device.Transport, "request", request)
    challenge = device.DeviceChallenge(secrets.token_urlsafe(), "BCDFGHJK", "", 50, 5)
    with pytest.raises(RefusalError) as caught:
        device.poll_login(
            "http://127.0.0.1", challenge, clock=lambda: elapsed, sleep=sleep
        )
    assert caught.value.refusals[0].code == codes.AUTH_TIMEOUT
    assert polls == [5, 10, 20, 30, 47]
    assert elapsed == 50


def test_request_cannot_extend_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    elapsed = 0.0

    def sleep(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    def request(*args: object, **kwargs: object) -> WireReply:
        nonlocal elapsed
        elapsed = 100
        return WireReply(
            200,
            {
                "access_token": secrets.token_urlsafe(),
                "refresh_token": secrets.token_urlsafe(),
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": "metrics:read offline_access",
            },
            None,
            None,
        )

    monkeypatch.setattr(device.Transport, "request", request)
    with pytest.raises(RefusalError) as caught:
        device.poll_login(
            "http://127.0.0.1",
            device.DeviceChallenge(secrets.token_urlsafe(), "BCDFGHJK", "", 10, 5),
            clock=lambda: elapsed,
            sleep=sleep,
        )
    assert caught.value.refusals[0].code == codes.AUTH_TIMEOUT
    assert elapsed == 100


def test_each_poll_uses_remaining_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    elapsed = 0.0
    timeouts: list[object] = []

    def sleep(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    def request(*args: object, **kwargs: object) -> WireReply:
        nonlocal elapsed
        timeouts.append(kwargs.get("timeout"))
        elapsed += 2
        return WireReply(400, {"error": "authorization_pending"}, None, None)

    monkeypatch.setattr(device.Transport, "request", request)
    with pytest.raises(RefusalError) as caught:
        device.poll_login(
            "http://127.0.0.1",
            device.DeviceChallenge(secrets.token_urlsafe(), "BCDFGHJK", "", 20, 5),
            clock=lambda: elapsed,
            sleep=sleep,
        )
    assert caught.value.refusals[0].code == codes.AUTH_TIMEOUT
    assert timeouts == [15, 8, 1]


@pytest.mark.parametrize("expired", [False, True])
def test_poll_network_failure_respects_deadline(
    monkeypatch: pytest.MonkeyPatch,
    expired: bool,
) -> None:
    elapsed = 0.0
    requests = 0

    def sleep(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    def request(*args: object, **kwargs: object) -> WireReply:
        nonlocal elapsed, requests
        requests += 1
        elapsed = 10 if expired else 6
        raise device._failure(
            "http://127.0.0.1", codes.REMOTE_NETWORK, "Synthetic connection ended."
        )

    monkeypatch.setattr(device.Transport, "request", request)
    with pytest.raises(RefusalError) as caught:
        device.poll_login(
            "http://127.0.0.1",
            device.DeviceChallenge(secrets.token_urlsafe(), "BCDFGHJK", "", 10, 5),
            clock=lambda: elapsed,
            sleep=sleep,
        )
    assert caught.value.refusals[0].code == (
        codes.AUTH_TIMEOUT if expired else codes.REMOTE_NETWORK
    )
    assert requests == 1


@pytest.mark.parametrize(
    "change",
    [
        {"verification_uri": "/device?user_code=X"},
        {"verification_uri": ".evil.example/device"},
        {"verification_uri": "/device/"},
        {"interval": True},
        {"expires_in": 0},
        {"expires_in": 1801},
        {"user_code": "abcD"},
        {"user_code": "ABC"},
        {"user_code": "A" * 17},
        {"user_code": ""},
        {"device_code": ""},
    ],
)
def test_challenge_protocol(change: dict[str, object]) -> None:
    from test_remote_authentication import listener

    code = secrets.token_urlsafe()
    body: dict[str, JsonValue] = {
        "device_code": code,
        "user_code": "BCDFGHJK",
        "expires_in": 10,
    }
    with listener(200, body) as (origin, requests):
        body["verification_uri"] = origin + "/device"
        for name, value in change.items():
            assert isinstance(value, (str, int))
            body[name] = origin + value if name == "verification_uri" else value
        with pytest.raises(RefusalError) as caught:
            device.begin_login(origin)
        assert caught.value.refusals[0].code == codes.REMOTE_PROTOCOL
        if code in repr(caught.value):
            pytest.fail("refusal repr contained a synthetic credential")
        assert requests == ["/api/auth/device/code"]


def test_default_interval_and_browser(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    origin = "http://127.0.0.1"
    code = secrets.token_urlsafe()
    body = {
        "device_code": code,
        "user_code": "BCDFGHJK",
        "verification_uri": origin + "/device",
        "expires_in": 10,
    }
    monkeypatch.setattr(
        device.Transport, "request", lambda *a, **k: WireReply(200, body, None, None)
    )
    challenge = device.begin_login(origin)
    assert challenge.interval == 5
    if code in repr(challenge):
        pytest.fail("challenge repr contained a synthetic credential")
    output = capsys.readouterr()
    assert output.out == "" and output.err == ""


@pytest.mark.parametrize(
    "platform,opener,display",
    [
        ("darwin", "open", None),
        ("linux", "xdg-open", "DISPLAY"),
        ("linux", "xdg-open", "WAYLAND_DISPLAY"),
    ],
)
def test_browser_stdout_is_disconnected(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capfd: pytest.CaptureFixture[str],
    platform: str,
    opener: str,
    display: str | None,
) -> None:
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    if display:
        monkeypatch.setenv(display, ":synthetic")
    target = tmp_path / "opened"
    executable = tmp_path / opener
    executable.write_text(
        '#!/bin/sh\nprintf "opener noise\\n"\nprintf "%s" "$1" > "'
        + str(target)
        + '"\n'
    )
    executable.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("BROWSER", str(executable) + " %s")
    monkeypatch.setattr(device.sys, "platform", platform)
    challenge = device.DeviceChallenge(
        secrets.token_urlsafe(), "BCDFGHJK", "http://127.0.0.1/device", 10, 5
    )
    device.announce(challenge, web=True)
    assert target.read_text() == challenge.verification_uri
    output = capfd.readouterr()
    assert output.out == ""
    assert output.err == "Code: BCDFGHJK\nURL: http://127.0.0.1/device\n"


@pytest.mark.parametrize("platform", ["linux", "win32"])
def test_missing_browser_is_safe(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    platform: str,
) -> None:
    if platform == "win32":
        executable = tmp_path / "xdg-open"
        executable.write_text("#!/bin/sh\nexit 0\n")
        executable.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setattr(device.sys, "platform", platform)
    device.announce(
        device.DeviceChallenge(
            secrets.token_urlsafe(), "BCDFGHJK", "http://127.0.0.1/device", 10, 5
        ),
        web=True,
    )
    output = capsys.readouterr()
    assert output.out == ""
    assert "Could not open the browser" in output.err


def test_cross_origin_environment_note(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MB_API_KEY", secrets.token_urlsafe())
    monkeypatch.setenv("MB_URL", "https://a.example")
    note = device._environment_note("https://b.example")
    assert "bound to https://a.example" in note
    assert "https://b.example refuse" in note
    assert "unset MB_API_KEY" in note
    assert "higher priority" not in note


def test_logout_note(monkeypatch: pytest.MonkeyPatch) -> None:
    origin = "http://127.0.0.1"
    with login_lock(origin):
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(),
                secrets.token_urlsafe(),
                9999999999,
                "metrics:read offline_access",
            ),
        )
    result = device.perform_logout(origin, dry_run=False)
    note = result.details["note"]
    assert isinstance(note, str)
    assert note == note.rstrip()
    assert "Copies of access or refresh tokens keep working" in note
    assert (
        "until the server connection is revoked or the approving session ends" in note
    )


def test_dry_runs_and_origin_isolation(monkeypatch: pytest.MonkeyPatch) -> None:
    def forbidden(*args: object, **kwargs: object) -> None:
        pytest.fail("dry-run performed I/O or opened a browser")

    monkeypatch.setattr(device.Transport, "request", forbidden)
    monkeypatch.setattr(device.subprocess, "Popen", forbidden)
    origin, other = "http://127.0.0.1", "http://localhost"
    runner = CliRunner()
    for spelling in (["login"], ["auth", "login"]):
        result = runner.invoke(
            app, [*spelling, "--url", origin, "--dry-run", "--web", "--json"]
        )
        document = json.loads(result.stdout)
        assert result.exit_code == 0
        assert document["command"] == " ".join(spelling)
        assert document["dry_run"] and document["authorization_checked"] is False
        assert "[redacted]" in document["diff"]
        assert not credentials_path().parent.exists()
    login = LoginToken(
        secrets.token_urlsafe(),
        secrets.token_urlsafe(),
        9999999999,
        "metrics:read offline_access",
    )
    with login_lock(origin):
        write_login(origin, login)
        write_login(other, login)
    path = credentials_path()
    before = path.read_bytes()
    metadata = path.stat()
    result = runner.invoke(
        app, ["auth", "logout", "--url", origin, "--dry-run", "--json"]
    )
    document = json.loads(result.stdout)
    assert result.exit_code == 0
    assert document["dry_run"] and document["authorization_checked"] is False
    assert "[redacted]" in document["diff"]
    assert (
        path.read_bytes() == before and path.stat().st_mtime_ns == metadata.st_mtime_ns
    )
    monkeypatch.setenv("MB_API_KEY", secrets.token_urlsafe())
    result = runner.invoke(app, ["auth", "logout", "--url", origin, "--json"])
    assert result.exit_code == 0
    assert "MB_API_KEY" in result.stdout
    state = json.loads(path.read_text())
    assert list(state["logins"]) == [other]
    if any(
        value in result.output for value in (login.access_token, login.refresh_token)
    ):
        pytest.fail("logout output contained a synthetic credential")
    result = runner.invoke(app, ["auth", "logout", "--url", origin, "--json"])
    assert json.loads(result.stdout)["refusals"][0]["code"] == codes.AUTH_MISSING


@pytest.mark.parametrize("name", ["login", "auth login"])
def test_login_help_owns_interruption_code(name: str) -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    listed = {
        command["name"]: command for command in json.loads(result.stdout)["commands"]
    }
    assert codes.AUTH_INTERRUPTED not in codes.REMOTE_CODES
    assert codes.AUTH_INTERRUPTED in listed[name]["refusal_codes"]


def browser_opener(monkeypatch: pytest.MonkeyPatch, directory: Path, body: str) -> Path:
    executable = directory / "xdg-open"
    executable.write_text(f"#!{sys.executable}\n" + dedent(body))
    executable.chmod(0o700)
    monkeypatch.setenv("PATH", str(directory))
    monkeypatch.setenv("DISPLAY", ":synthetic")
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.setattr(device.sys, "platform", "linux")
    return executable


@pytest.mark.parametrize("display", [None, ""])
def test_headless_linux_does_not_open_browser(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    display: str | None,
) -> None:
    browser_opener(
        monkeypatch,
        tmp_path,
        "from pathlib import Path\nPath(__file__).with_suffix('.opened').touch()\n",
    )
    for name in ("DISPLAY", "WAYLAND_DISPLAY"):
        if display is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, display)
    device.announce(
        device.DeviceChallenge(
            secrets.token_urlsafe(), "BCDFGHJK", "http://127.0.0.1/device", 10, 5
        ),
        web=True,
    )
    assert not (tmp_path / "xdg-open.opened").exists()
    output = capsys.readouterr()
    assert output.out == ""
    assert "Could not open the browser" in output.err


def test_browser_starts_without_a_controlling_terminal(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    executable = browser_opener(
        monkeypatch,
        tmp_path,
        """
        import json
        import os
        from pathlib import Path
        try:
            descriptor = os.open('/dev/tty', os.O_RDWR)
        except OSError:
            terminal = False
        else:
            os.close(descriptor)
            terminal = True
        Path(__file__).with_suffix('.json').write_text(json.dumps({
            'leader': os.getsid(0) == os.getpid(), 'terminal': terminal,
        }))
    """,
    )
    device.announce(
        device.DeviceChallenge(
            secrets.token_urlsafe(), "BCDFGHJK", "http://127.0.0.1/device", 10, 5
        ),
        web=True,
    )
    assert json.loads(executable.with_suffix(".json").read_text()) == {
        "leader": True,
        "terminal": False,
    }


def test_browser_timeout_leaves_opener_running_and_returns(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    executable = browser_opener(
        monkeypatch,
        tmp_path,
        """
        import os
        import time
        from pathlib import Path
        path = Path(__file__)
        path.with_suffix('.pid').write_text(str(os.getpid()))
        give_up = time.monotonic() + 120
        while not path.with_suffix('.stop').exists() and time.monotonic() < give_up:
            time.sleep(0.02)
        path.with_suffix('.done').touch()
    """,
    )
    timeouts: list[float] = []

    class ObservedPopen(subprocess.Popen[bytes]):
        def wait(self, timeout: float | None = None) -> int:
            if timeout is not None:
                timeouts.append(timeout)
            return super().wait(timeout=timeout)

    monkeypatch.setattr(subprocess, "Popen", ObservedPopen)
    try:
        device.announce(
            device.DeviceChallenge(
                secrets.token_urlsafe(), "BCDFGHJK", "http://127.0.0.1/device", 10, 5
            ),
            web=True,
        )
        assert timeouts == [5]
        output = capsys.readouterr()
        assert output.out == ""
        assert "browser did not confirm" in output.err
        pid = int(executable.with_suffix(".pid").read_text())
        os.kill(pid, 0)
        assert not executable.with_suffix(".done").exists()
    finally:
        executable.with_suffix(".stop").touch()
        deadline = time.monotonic() + 60
        while (
            not executable.with_suffix(".done").exists() and time.monotonic() < deadline
        ):
            time.sleep(0.02)
        assert executable.with_suffix(".done").exists()


def test_detached_browser_does_not_hold_cli_capture_pipes(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    executable = browser_opener(
        monkeypatch,
        tmp_path,
        """
        import os
        import time
        from pathlib import Path
        path = Path(__file__)
        path.with_suffix('.pid').write_text(str(os.getpid()))
        give_up = time.monotonic() + 120
        while not path.with_suffix('.stop').exists() and time.monotonic() < give_up:
            time.sleep(0.02)
        path.with_suffix('.done').touch()
    """,
    )
    driver = dedent("""
        import secrets
        import sys
        from metrics_book.remote.device import DeviceChallenge, announce
        sys.platform = 'linux'
        announce(DeviceChallenge(secrets.token_urlsafe(), 'BCDFGHJK',
                                 'http://127.0.0.1/device', 10, 5), web=True)
    """)
    with subprocess.Popen(
        [sys.executable, "-c", driver],
        env={"PATH": str(tmp_path), "HOME": str(Path.home()), "DISPLAY": ":synthetic"},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as cli:
        try:
            assert cli.wait(timeout=60) == 0
            pid = int(executable.with_suffix(".pid").read_text())
            os.kill(pid, 0)
            assert not executable.with_suffix(".done").exists()
            try:
                stdout, stderr = cli.communicate(timeout=60)
            except subprocess.TimeoutExpired:
                pytest.fail(
                    "The detached opener kept CLI capture pipes open.", pytrace=False
                )
            if stdout or b"browser did not confirm" not in stderr:
                pytest.fail(
                    "The CLI announcement or timeout notice was malformed.",
                    pytrace=False,
                )
            os.kill(pid, 0)
        finally:
            executable.with_suffix(".stop").touch()
            if cli.poll() is None:
                cli.kill()
            cli.communicate(timeout=60)


@pytest.mark.parametrize("stage", ["lock", "write"])
def test_login_reports_real_directory_tightening(
    stage: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_remote_authentication import listener

    directory = credentials_path().parent
    directory.mkdir(parents=True, mode=0o700)
    if stage == "lock":
        directory.chmod(0o755)
    else:
        original_write = device.write_login

        def widen_before_write(origin: str, login: LoginToken) -> tuple[Path, ...]:
            directory.chmod(0o755)
            return original_write(origin, login)

        monkeypatch.setattr(device, "write_login", widen_before_write)
    body = {
        "device_code": secrets.token_urlsafe(),
        "user_code": "BCDFGHJK",
        "expires_in": 60,
        "interval": 1,
        "access_token": secrets.token_urlsafe(),
        "refresh_token": secrets.token_urlsafe(),
        "token_type": "Bearer",
        "scope": "metrics:read offline_access",
    }
    with listener(200, body) as (origin, requests):
        body["verification_uri"] = origin + "/device"
        result = CliRunner().invoke(app, ["login", "--url", origin, "--json"])
    assert result.exit_code == 0
    assert json.loads(result.stdout)["tightened_paths"] == [str(directory)]
    assert directory.stat().st_mode & 0o777 == 0o700
    assert requests == ["/api/auth/device/code", "/api/auth/oauth2/token"]


def test_logout_reports_real_directory_tightening() -> None:
    origin = "https://metrics.example.com"
    with login_lock(origin):
        write_login(
            origin,
            LoginToken(
                secrets.token_urlsafe(),
                secrets.token_urlsafe(),
                9999999999,
                "metrics:read offline_access",
            ),
        )
    directory = credentials_path().parent
    directory.chmod(0o755)
    result = CliRunner().invoke(app, ["auth", "logout", "--url", origin, "--json"])
    assert result.exit_code == 0
    assert json.loads(result.stdout)["tightened_paths"] == [str(directory)]
    assert directory.stat().st_mode & 0o777 == 0o700
