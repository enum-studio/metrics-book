"""stack/dev/demo_stack.py opens mb init plus the ecommerce template to
anonymous viewers exactly as the anonymous_access check allows, so a template
change that breaks the demo fails here and not on release day."""

import importlib.util
import io
import json
import stat
import subprocess
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.checks.access import check_root
from metrics_book.init.compose import project_compose
from metrics_book.project import load_project
from metrics_book.project.writes import app_target, connection_names, read_writes
from metrics_book.secrets.provision import delivery_logins

SCRIPT = Path(__file__).resolve().parents[4] / "stack/dev/demo_stack.py"


APP = "https://orders.example.com"


def script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("demo_stack", SCRIPT)
    assert spec is not None and spec.loader is not None
    demo_stack = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(demo_stack)
    return demo_stack


def sample(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project: Path = testkit.project(
        tmp_path / "demo",
        "metrics_book_demo",
        template="ecommerce",
        own_repository=True,
    )
    for name in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{name}_NAME", "Metrics Book demo")
        monkeypatch.setenv(f"GIT_{name}_EMAIL", "demo@example.com")
    return project


def test_the_demo_project_passes_the_anonymous_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    project = sample(tmp_path, monkeypatch)

    demo_stack.prepare(project)

    stack = yaml.safe_load((project / "stack.yml").read_text())
    assert "search" not in stack
    (chain,) = [s for s in stack["schedules"] if s["job"] == "chain"]
    assert chain["cron"] == demo_stack.CHAIN_CRON
    assert (project / ".env.local").read_text() == "ALLOW_ANONYMOUS_ACCESS=1\n"
    assert check_root(project) == []
    assert not (project / "apps").exists()
    assert not (project.parent / "app.key").exists()


def test_with_the_app_the_key_is_in_two_private_files_and_nowhere_else(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    demo_stack = script()
    project = sample(tmp_path, monkeypatch)

    demo_stack.prepare(project, app=True)

    key_file = project.parent / "app.key"
    key = key_file.read_text().strip()
    assert key.startswith("whsec_") and len(key) > 40
    env = project / ".env.local"
    assert f"CONNECTION__APP_STARTER__SIGNING_KEY={key}\n" in env.read_text()
    for path in (key_file, env):
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    printed = capsys.readouterr()
    assert key not in printed.out + printed.err
    tracked = subprocess.run(["git", "grep", "--quiet", key], cwd=project, check=False)
    assert tracked.returncode == 1
    assert check_root(project) == []


def test_with_the_app_jobs_gets_what_a_sender_needs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    project = sample(tmp_path, monkeypatch)
    compose = project / "compose.yml"
    assert "SYNC_STATE_URI" not in compose.read_text()

    demo_stack.prepare(project, app=True)

    assert compose.read_text() == project_compose(
        "metrics_book_demo", connection_actions_enabled=True
    )
    jobs = yaml.safe_load(compose.read_text())["services"]["jobs"]
    assert jobs["environment"]["SYNC_STATE_URI"] == "file:///data/sync"
    assert "/data/sync" in [each["target"] for each in jobs["volumes"]]


@pytest.mark.parametrize("app", [None, APP])
def test_the_settings_trust_the_edge_and_cloudflare_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, app: str | None
) -> None:
    demo_stack = script()
    lines = "version=0.5.40\nport=18790\n"
    if app:
        lines += f"app_origin={app}\napp_port=18791\n"
    (tmp_path / "stack.env").write_text(lines)
    (tmp_path / "project").mkdir()
    stack = SimpleNamespace(
        environment=lambda: {"MB_DEV_SUBNET_PREFIX": "10.1.2"},
        compose=lambda *a: SimpleNamespace(argv=a),
        identity=SimpleNamespace(project_name="mb_demo"),
    )
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(demo_stack, "existing_stack", lambda *a: stack)
    monkeypatch.setattr(demo_stack, "workspace_here", lambda core: None)
    monkeypatch.setattr(demo_stack, "run", lambda *a, **k: "")

    override = tmp_path / "demo.override.json"
    demo_stack.recreate(tmp_path / "project", override, ["api"])

    services = json.loads(override.read_text())["services"]
    trusted = services["api"]["environment"]["TRUSTED_PROXIES"].split(",")
    assert trusted[0] == "10.1.2.1" and "173.245.48.0/20" in trusted
    assert "2400:cb00::/32" in trusted
    assert not [each for each in trusted if each.endswith("/0")]
    for service in ("api", "jobs"):
        got = services[service]["environment"].get("APP_ORIGINS")
        assert got == (f"app_starter={app}" if app else None)


def stand_in_stack(env_files: tuple[Path, ...] = ()) -> Any:
    @dataclass(frozen=True)
    class Stack:
        env_files: tuple[Path, ...]

        @property
        def identity(self) -> Any:
            return SimpleNamespace(project_name="mb_demo")

        def environment(self) -> dict[str, str]:
            return {"MB_DEV_SUBNET_PREFIX": "10.1.2"}

        def compose(self, *arguments: str) -> Any:
            files = [a for each in self.env_files for a in ("--env-file", str(each))]
            return SimpleNamespace(argv=("docker", "compose", *files, *arguments))

    return Stack(env_files)


@pytest.mark.parametrize("app", [False, True])
def test_the_sender_is_opened_for_jobs_alone_and_only_with_the_app(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    app: bool,
) -> None:
    demo_stack = script()
    password = "0123456789abcdef" * 3
    lines = "version=0.5.40\nport=18790\n"
    if app:
        lines += f"app_origin={APP}\napp_port=18791\n"
        (tmp_path / "sender.env").write_text(f"DEMO_SENDER_PASSWORD={password}\n")
    (tmp_path / "stack.env").write_text(lines)
    (tmp_path / "project").mkdir()
    ran: list[tuple[list[str], dict[str, str]]] = []

    def run(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
        ran.append((argv, env or {}))
        return "c0ffee\n" if "ps" in argv else ""

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(demo_stack, "existing_stack", lambda *a: stand_in_stack())
    monkeypatch.setattr(demo_stack, "workspace_here", lambda core: None)
    monkeypatch.setattr(demo_stack, "run", run)
    monkeypatch.setattr(demo_stack, "check_sender", lambda *a: None)

    override = tmp_path / "demo.override.json"
    demo_stack.recreate(tmp_path / "project", override, ["api", "anfra", "jobs"])

    written = override.read_text()
    services = json.loads(written)["services"]
    argvs = [" ".join(argv) for argv, _ in ran]
    assert password not in written + " ".join(argvs) + capsys.readouterr().out
    if not app:
        assert set(services) == {"api", "anfra", "jobs"}
        assert "SYNC_GRANT_DATABASE_URL" not in written
        assert argvs == [argvs[0]] and argvs[0].endswith("--no-deps api anfra jobs")
        assert "sender.env" not in argvs[0]
        return
    assert services["postgres"] == {"environment": {"MB_DELIVERY_ROLES": "consumer"}}
    # The core's command, with the demo's history in place of the core's.
    core = yaml.safe_load((SCRIPT.parents[1] / "compose.yml").read_text())
    command = core["services"]["victoriametrics"]["command"]
    assert services["victoriametrics"] == {
        "command": [
            "-retentionPeriod=3d" if each.startswith("-retentionPeriod") else each
            for each in command
        ]
    }
    url = services["jobs"]["environment"]["SYNC_GRANT_DATABASE_URL"]
    assert url.startswith("postgres://sync_grant_consumer:${DEMO_SENDER_PASSWORD:?}@")
    assert "SYNC_GRANT_DATABASE_URL" not in services["api"]["environment"]
    # The role takes connections, then its login opens, then jobs gets the URL.
    assert argvs[0].endswith("--no-deps postgres")
    assert argvs[2] == (
        "docker exec --user postgres --env SYNC_GRANT_CONSUMER_PASSWORD c0ffee "
        "bash /docker-entrypoint-initdb.d/activate_sender"
    )
    assert ran[2][1] == {"SYNC_GRANT_CONSUMER_PASSWORD": password}
    assert argvs[3].endswith(" ".join(["jobs", *demo_stack.MONITORS]))
    assert f"--env-file {tmp_path / 'sender.env'}" in argvs[3]


def test_a_build_stops_when_jobs_runs_no_action_worker_and_says_why(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    monkeypatch.setattr(demo_stack, "SENDER_SECONDS", 0)
    monkeypatch.setattr(
        demo_stack.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(returncode=0, stdout="not running\n"),
    )
    log = "jobs | sync_startup_refused (OperationalError)\njobs | later line\n"
    monkeypatch.setattr(demo_stack, "run", lambda *a, **k: log)

    with pytest.raises(SystemExit, match=r"not up.*sync_startup_refused"):
        demo_stack.check_sender(stand_in_stack(), tmp_path, 0.0)


@pytest.mark.parametrize(
    ("samples", "says"),
    [
        # The replaced worker's last 0, still inside the two minutes.
        ([[990.0, "0"]], "not running"),
        ([[990.0, "0"], [1010.0, "1"]], "not running"),
        ([[990.0, "1"], [1010.0, "0"]], "running"),
        ([], "not running"),
    ],
)
def test_the_sender_is_up_only_by_what_it_wrote_since_the_recreate(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    samples: list[list[Any]],
    says: str,
) -> None:
    demo_stack = script()
    # "value" is what a query that keeps the last sample alone would be given.
    found = [{"values": samples, "value": samples[-1]}] if samples else []
    answer = json.dumps({"data": {"result": found}}).encode()
    monkeypatch.setenv("VICTORIAMETRICS_URL", "http://victoriametrics:8428")
    monkeypatch.setenv("VICTORIAMETRICS_PASSWORD", "stand-in")
    monkeypatch.setattr("urllib.request.urlopen", lambda *a, **k: io.BytesIO(answer))
    monkeypatch.setattr("sys.argv", ["-c", "1000.0"])

    exec(demo_stack.WORKER_GAUGE, {})

    assert capsys.readouterr().out == says + "\n"


def test_the_sender_is_asked_for_samples_newer_than_the_recreate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    (tmp_path / "sender.env").write_text("DEMO_SENDER_PASSWORD=stand-in\n")
    (tmp_path / "stack.env").write_text("version=0.5.40\nport=18790\n")
    (tmp_path / "project").mkdir()
    clock = [1000.0]
    since: list[float] = []

    def run(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
        clock[0] += 10
        return "c0ffee\n"

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(demo_stack, "existing_stack", lambda *a: stand_in_stack())
    monkeypatch.setattr(demo_stack, "workspace_here", lambda core: None)
    monkeypatch.setattr(demo_stack, "run", run)
    monkeypatch.setattr(demo_stack.time, "time", lambda: clock[0])
    monkeypatch.setattr(demo_stack, "check_sender", lambda s, p, at: since.append(at))

    demo_stack.recreate(tmp_path / "project", tmp_path / "demo.override.json", ["jobs"])

    # After the last compose command, the one that recreated jobs.
    assert since == [clock[0]]


def test_monitoring_is_credentialed_and_its_stores_prepared_before_it_starts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    project = sample(tmp_path, monkeypatch)
    demo_stack.prepare(project, app=True)
    # mb dev up has made this folder, for its passwords.
    (project / demo_stack.PROFILE_STATE).parent.mkdir(parents=True, exist_ok=True)
    done: list[str] = []

    def run(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
        if argv[-2:] == ["victoriametrics", "gatus"]:
            done.append("create")
        elif "-I" in argv:
            done.append(f"prepare {argv[-1]}")
        return "c" * 64

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(demo_stack, "existing_stack", lambda *a: stand_in_stack())
    monkeypatch.setattr(demo_stack, "workspace_here", lambda core: None)
    monkeypatch.setattr(demo_stack, "run", run)
    monkeypatch.setattr(
        demo_stack, "provision_monitoring", lambda *a: done.append("credentials")
    )

    demo_stack.start_monitoring(project)

    assert done == [
        "credentials",
        "create",
        "prepare victoriametrics",
        "prepare gatus",
    ]
    # What makes mb dev reset, at retire, reach the monitoring containers.
    state = project / demo_stack.PROFILE_STATE
    assert state.read_text() == "restarts_only\n"


@pytest.mark.parametrize("commit", [True, False])
def test_only_a_try_from_a_commit_builds_the_cores_images(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, commit: bool
) -> None:
    demo_stack = script()
    lines = "version=0.5.40\nport=18790\n" + (f"commit={'a' * 40}\n" * commit)
    (tmp_path / "stack.env").write_text(lines)
    ran: list[list[str]] = []
    cores: list[Path | None] = []

    def run(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
        ran.append(argv)
        return "{}"

    monkeypatch.setenv("MB_DEV_PORT", "")
    monkeypatch.setattr(demo_stack, "run", run)
    monkeypatch.setattr(demo_stack, "prepare", lambda *a, **k: None)
    monkeypatch.setattr(demo_stack, "recreate", lambda *a: None)
    monkeypatch.setattr(demo_stack, "chain", lambda *a: None)
    monkeypatch.setattr(demo_stack, "workspace_here", cores.append)
    monkeypatch.setattr(demo_stack, "existing_stack", lambda *a: None)

    demo_stack.build("0.5.40", str(tmp_path), "18790")
    demo_stack.stack_of(tmp_path / "project")

    core = tmp_path / "core"
    [up] = [argv for argv in ran if argv[1:3] == ["dev", "up"]]
    assert up[3:] == [*(["--core", str(core)] if commit else []), "--json"]
    assert cores == [core if commit else None]


def test_the_monitors_are_small_and_reached_from_nowhere() -> None:
    core = SCRIPT.parents[1] / "compose.yml"
    services = yaml.safe_load(core.read_text())["services"]

    # Nothing that judges or sends an alert.
    assert script().MONITORS == ("victoriametrics", "gatus")
    # Every one of them is on internal networks alone and publishes nothing.
    networks = yaml.safe_load(core.read_text())["networks"]
    for name in script().MONITORS:
        assert "ports" not in services[name]
        assert all(networks[each]["internal"] for each in services[name]["networks"])
        limits = services[name]["deploy"]["resources"]["limits"]
        assert int(limits["memory"].removesuffix("m")) <= 128
        assert float(limits["cpus"]) <= 0.5


def test_the_demo_with_the_app_can_send_to_that_app_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo_stack = script()
    project = sample(tmp_path, monkeypatch)

    demo_stack.prepare(project, app=True)

    loaded = load_project(project)
    assert not loaded.syncs and not loaded.stack.notifications
    assert not list((project / "connections").glob("*.yml"))
    # One action sends; every other writes a record that stays in the stack.
    sends = [
        (each.name, app_target(each.document))
        for each in read_writes(project, "actions")
        if "records" not in each.document["target"]
    ]
    assert sends == [("app_starter_send_order", "app_starter")]
    assert connection_names(project) == ("CONNECTION__APP_STARTER__SIGNING_KEY",)
    # So provisioning would open the consumer role and no other.
    assert [each.role for each in delivery_logins(loaded)] == ["sync_grant_consumer"]


class Visitor:
    """Answers as a stack and its app do, with what a test changes."""

    def __init__(self, sends: list[dict[str, str]], **changed: tuple[Any, ...]) -> None:
        self.sends = sends
        self.changed = changed
        self.asked: list[str] = []

    def __call__(
        self,
        url: str,
        path: str,
        *,
        method: str = "GET",
        body: object = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        self.asked.append(f"{method} {url}{path}")
        headers = headers or {}
        answer: tuple[int, dict[str, str], Any] | None = None
        if path == "/api/v1/me":
            answer = (200, {}, {"id": "anonymous"})
        elif path == "/api/v1/apps/app_starter/token":
            cookie = {"Set-Cookie": "__Host-mb_guest=a.b.c; Path=/"}
            answer = (200, cookie, {"token": "t"})
        elif path == "/api/orders":
            order = {
                "id": "PO-1045",
                "supplier": {"name": "Nordic Knit"},
                "lines": [{"units": 1, "name": "Knit"}],
                "wanted": "2030-01-01",
                "total": "150.00",
            }
            answer = self.changed.get("draft", (201, {}, {"order": order}))
        elif path.startswith("/api/v1/actions/sends/"):
            # The api tells a guest of a send only for the page of its app.
            answer = (
                (200, {}, self.sends.pop(0) if len(self.sends) > 1 else self.sends[0])
                if path.endswith("?app=app_starter")
                else (404, {}, {"error": "action_not_found"})
            )
        elif path.startswith("/api/v1/actions/"):
            if headers.get("Origin", "").endswith("elsewhere.example"):
                answer = self.changed.get("elsewhere", (403, {}, {}))
            else:
                answer = self.changed.get("press", (202, {}, {"send_id": "s1"}))
        assert answer is not None, path
        return answer[0], answer[1], json.dumps(answer[2]).encode()


def test_press_waits_for_sent(monkeypatch: pytest.MonkeyPatch) -> None:
    demo_stack = script()
    visitor = Visitor([{"status": "pending"}, {"status": "done"}])
    monkeypatch.setattr(demo_stack, "request", visitor)
    monkeypatch.setattr(demo_stack.time, "sleep", lambda s: None)

    demo_stack.press(APP)

    assert f"POST {APP}/api/orders" in visitor.asked
    assert len([a for a in visitor.asked if "/actions/sends/" in a]) == 2


@pytest.mark.parametrize(
    ("sends", "changed", "says"),
    [
        ([{}], {"press": (429, {}, {"code": "demo_busy"})}, "press refused"),
        ([{"status": "pending"}], {}, "waiting"),
        (
            [{"status": "failed", "reason": "destination_unavailable"}],
            {},
            "not reached",
        ),
        ([{"status": "failed", "reason": "destination_refused"}], {}, "app refused"),
        ([{}], {"draft": (0, {}, {})}, "not reached"),
    ],
)
def test_press_says_which_side_failed(
    monkeypatch: pytest.MonkeyPatch,
    sends: list[dict[str, str]],
    changed: dict[str, tuple[Any, ...]],
    says: str,
) -> None:
    demo_stack = script()
    monkeypatch.setattr(demo_stack, "request", Visitor(sends, **changed))
    monkeypatch.setattr(demo_stack.time, "sleep", lambda s: None)
    monkeypatch.setattr(demo_stack, "PRESS_SECONDS", 0)

    with pytest.raises(SystemExit, match=says):
        demo_stack.press(APP)


@pytest.mark.parametrize("public", [False, True])
def test_the_app_checks_place_no_order_and_ask_public_only_when_live(
    monkeypatch: pytest.MonkeyPatch, public: bool
) -> None:
    demo_stack = script()
    local = "http://127.0.0.1:18791"
    asked: list[str] = []
    visitor = Visitor([{}])

    def answer(url: str, path: str, **sent: Any) -> tuple[int, dict[str, str], bytes]:
        asked.append(f"{url}{path}")
        if path == "/.well-known/metrics-book.json":
            return 200, {}, b'{"operations": ["send_order"]}'
        if path == "/":
            return 200, {"content-security-policy": f"frame-src {APP}"}, b""
        if path == "/api/v1/shell":
            return 200, {}, b'{"apps": ["app_starter"]}'
        if path == "/api/catalog":
            return 200, {}, b'{"guest": true}'
        return visitor(url, path, **sent)

    monkeypatch.setattr(demo_stack, "request", answer)
    failed: list[str] = []

    demo_stack.check_app(
        "http://stack",
        local,
        APP,
        public,
        lambda name, ok, **seen: None if ok else failed.append(name),
    )

    assert failed == []
    assert any(each.startswith(local) for each in asked)
    assert any(each.startswith(APP) for each in asked) is public
    assert not any(each.endswith("/api/orders") for each in asked)

    visitor.changed["elsewhere"] = (202, {}, {"send_id": "s1"})
    demo_stack.check_app(
        "http://stack",
        local,
        APP,
        public,
        lambda name, ok, **seen: None if ok else failed.append(name),
    )
    assert failed == ["press_from_elsewhere_refused"]
