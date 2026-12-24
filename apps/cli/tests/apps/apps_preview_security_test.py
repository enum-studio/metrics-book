"""mb apps preview: what it refuses before a browser opens, that it changes no
access, and that it keeps its pictures to their owner and follows no link."""

import json
import os
import sys
import time
import tomllib
from collections.abc import Callable, Sequence
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from typer.testing import CliRunner

from metrics_book.app_backends import local_delivery, preview
from metrics_book.cli import app
from metrics_book.commands import dev
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.project import FORMAT

HERE = "purchasing=http://purchasing.localhost:5174"


class Docker:
    """The local engine, with a stack that was started with one app."""

    def __init__(self) -> None:
        self.running = "postgres\njobs\napi\n"
        self.said = f"1\nhttp://localhost:3999\n{HERE}"
        self.commands: list[tuple[str, ...]] = []

    def capture(self, argv: Sequence[str], cwd: Path, *_: object, **__: object) -> str:
        if argv[:3] == ["docker", "context", "inspect"]:
            return "unix:///synthetic_local.sock"
        self.commands.append(tuple(argv))
        return self.running if argv[0] == "ps" else self.said


@pytest.fixture
def docker(monkeypatch: pytest.MonkeyPatch) -> Docker:
    made = Docker()
    monkeypatch.setattr(dev, "executor", made)
    for name in ("DOCKER_HOST", "DOCKER_CONTEXT", "PUBLIC_BASE_URL", "APP_ORIGINS"):
        monkeypatch.delenv(name, raising=False)
    return made


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, docker: Docker) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(project)
    made = CliRunner().invoke(app, ["apps", "new", "purchasing", "--json"])
    assert made.exit_code == 0, made.output
    monkeypatch.setattr(
        dev,
        "workspace_here",
        lambda: SimpleNamespace(project=SimpleNamespace(root=project)),
    )
    monkeypatch.setattr(
        local_delivery,
        "existing_stack",
        lambda *_: SimpleNamespace(
            root=project, environment=dict, compose=lambda *arguments: arguments
        ),
    )
    monkeypatch.setattr(preview, "resolve_project", lambda _: ("bottle", {}))
    return project


def refused(*arguments: str, exit_code: int = 1) -> dict[str, Any]:
    result = CliRunner().invoke(
        app, ["apps", "preview", "purchasing", *arguments, "--json"]
    )
    assert result.exit_code == exit_code, result.output
    [refusal] = json.loads(result.stdout)["refusals"]
    found: dict[str, Any] = refusal
    return found


def test_without_playwright_the_one_command_that_installs_it_is_named(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(sys.modules, "playwright.sync_api", None)

    refusal = refused()

    assert refusal["code"] == codes.APPS_PREVIEW_NOT_INSTALLED
    assert "about 200 MB" in refusal["rule"]
    assert refusal["suggestion"] == preview.install_command()
    assert "playwright install --only-shell chromium" in refusal["suggestion"]
    # Nothing was asked of the stack, and nothing was run to install it.
    assert docker.commands == []


def test_an_installed_mb_is_told_to_install_into_its_own_python(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(preview, "is_trusted_core", lambda _: False)
    monkeypatch.setattr(sys, "executable", "/opt/mb tool/bin/python")

    assert preview.install_command() == (
        f"uv pip install --python '/opt/mb tool/bin/python' "
        f"playwright=={preview.PLAYWRIGHT} && "
        "'/opt/mb tool/bin/python' -m playwright install --only-shell chromium"
    )


def test_the_extra_pins_the_same_playwright() -> None:
    cli = Path(__file__).parents[2]
    declared = tomllib.loads((cli / "pyproject.toml").read_text())

    assert declared["project"]["optional-dependencies"]["preview"] == [
        f"playwright=={preview.PLAYWRIGHT}"
    ]


def test_without_a_running_stack_it_is_refused(root: Path, docker: Docker) -> None:
    docker.running = ""

    refusal = refused()

    assert refusal["code"] == codes.DEV_STACK_STOPPED
    assert refusal["suggestion"].startswith("mb dev up --app purchasing=")


@pytest.mark.parametrize(
    "said",
    [
        f"\nhttp://localhost:3999\n{HERE}",
        f"1\nhttps://metrics.example.com\n{HERE}",
    ],
)
def test_a_stack_without_the_mark_or_with_a_public_address_is_refused(
    root: Path, docker: Docker, said: str
) -> None:
    docker.said = said

    assert refused()["code"] == codes.APPS_PREVIEW_NOT_LOCAL


def test_a_deployed_stack_is_refused_before_docker_is_asked(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://metrics.example.com")

    refusal = refused()

    assert (refusal["code"], refusal["field"]) == (
        codes.APPS_PREVIEW_NOT_LOCAL,
        "PUBLIC_BASE_URL",
    )
    assert docker.commands == []


def test_a_stack_started_without_the_app_names_the_command(
    root: Path, docker: Docker
) -> None:
    docker.said = "1\nhttp://localhost:3999\nstock=http://stock.localhost:5200"

    refusal = refused()

    assert refusal["code"] == codes.APPS_PREVIEW_NO_ADDRESS
    assert refusal["suggestion"] == (
        "mb dev up --app stock=http://stock.localhost:5200 "
        "--app purchasing=http://purchasing.localhost:5174"
    )


@pytest.mark.parametrize(
    "origin",
    [
        "https://purchasing.example.com",
        "http://192.0.2.1:5174",
        "http://purchasing.localhost.example.com",
        "http://name:password@purchasing.localhost:5174",
    ],
)
def test_an_app_elsewhere_is_refused_and_its_address_is_not_repeated(
    root: Path, docker: Docker, origin: str
) -> None:
    docker.said = f"1\nhttp://localhost:3999\npurchasing={origin}"

    refusal = refused()

    assert refusal["code"] == codes.APPS_PREVIEW_NOT_LOCAL
    assert origin not in json.dumps(refusal)


@pytest.mark.parametrize(
    "path", ["orders", "//example.com/a", "/../admin", "/a#b", "/a b", "/a\\b"]
)
def test_a_path_that_leaves_the_app_is_refused(root: Path, path: str) -> None:
    assert refused("--path", path, exit_code=2)["code"] == codes.USAGE_CONFLICT


def access(
    assignments: list[dict[str, Any]], asked: list[str]
) -> Callable[..., httpx.Client]:
    """A stack's access routes, which notes every request it is asked."""

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(f"{request.method} {request.url.path}")
        if request.url.path.endswith("/roles"):
            return httpx.Response(
                200, json={"roles": [{"role": "admin"}, {"role": "viewer"}]}
            )
        if request.url.path.endswith("/assignments"):
            return httpx.Response(
                200, json={"assignments": assignments, "next_cursor": None}
            )
        return httpx.Response(200, json={})

    def client(*_: object) -> httpx.Client:
        return httpx.Client(
            base_url="http://localhost:3999", transport=httpx.MockTransport(answer)
        )

    return client


def row(email: str, *roles: str, **other: object) -> dict[str, Any]:
    return {
        "email": email,
        "provider": "dev",
        "state": "active",
        "roles": list(roles),
        **other,
    }


@pytest.mark.parametrize(
    "assignments",
    [
        [],
        [row("a@example.com", "viewer", provider="oidc")],
        [row("a@example.com", "viewer", state="pending")],
        [row("a@example.com", "viewer", state="revoked")],
        [row("a@example.com", "admin")],
    ],
)
def test_a_role_nobody_holds_names_the_command_and_changes_nothing(
    root: Path,
    docker: Docker,
    monkeypatch: pytest.MonkeyPatch,
    assignments: list[dict[str, Any]],
) -> None:
    asked: list[str] = []
    monkeypatch.setattr(preview, "sign_in", access(assignments, asked))

    refusal = refused("--role", "viewer")

    assert refusal["code"] == codes.APPS_PREVIEW_NO_HOLDER
    assert refusal["suggestion"] == (
        "mb access assignments create --provider dev --email viewer@metrics-book.test "
        "--role viewer --url http://localhost:3999"
    )
    assert [each for each in asked if not each.startswith("GET ")] == [
        "POST /api/auth/sign-out"
    ]


def test_a_misspelt_role_is_offered_the_real_one_and_never_an_assignment(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(preview, "sign_in", access([], []))

    refusal = refused("--role", "viwer")

    assert refusal["suggestion"] == "--role viewer"


def test_the_holder_of_a_role_is_a_dev_person_the_admin_first() -> None:
    held = [
        row("b@example.com", "viewer"),
        row(preview.ADMIN, "viewer", "admin"),
    ]

    assert preview.holder(access(held, [])(), "viewer", "") == preview.ADMIN
    assert preview.holder(access(held[:1], [])(), "viewer", "") == "b@example.com"


def test_the_pictures_are_their_owners_and_earlier_ones_go(tmp_path: Path) -> None:
    folder = tmp_path / preview.FOLDER / "purchasing"
    folder.mkdir(parents=True)
    (folder / "375x812-light.png").write_bytes(b"old")
    (folder / "notes.txt").write_text("kept")

    descriptor = preview._folder(tmp_path, "purchasing")
    try:
        preview._written(descriptor, "375x812-dark.png", b"new")
    finally:
        os.close(descriptor)

    assert sorted(each.name for each in folder.iterdir()) == [
        "375x812-dark.png",
        "notes.txt",
    ]
    assert folder.stat().st_mode & 0o777 == 0o700
    assert folder.parent.stat().st_mode & 0o777 == 0o700
    assert (folder / "375x812-dark.png").stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize(
    "link",
    [
        ".metrics_book",
        ".metrics_book/state",
        ".metrics_book/state/app-preview",
        ".metrics_book/state/app-preview/purchasing",
    ],
)
def test_no_step_to_the_pictures_follows_a_link(tmp_path: Path, link: str) -> None:
    root, outside = tmp_path / "root", tmp_path / "outside"
    (root / link).parent.mkdir(parents=True, exist_ok=True)
    outside.mkdir()
    (outside / "375x812-light.png").write_bytes(b"not ours")
    (root / link).symlink_to(outside, target_is_directory=True)

    with pytest.raises(RefusalError):
        preview._folder(root, "purchasing")

    assert [each.name for each in outside.iterdir()] == ["375x812-light.png"]


def test_a_console_line_keeps_no_query_and_no_token() -> None:
    heard = preview.Heard()

    heard.add(
        "Failed: https://example.com/a?key=private eyJhbGci.eyJzdWIi.c2ln",
        "http://purchasing.localhost:5174/x.js?session=private",
    )

    assert list(heard.lines) == [
        "Failed: https://example.com/a [token] (http://purchasing.localhost:5174/x.js)"
    ]


def test_an_app_on_the_stacks_own_host_is_refused(root: Path, docker: Docker) -> None:
    docker.said = "1\nhttp://localhost:3999\npurchasing=http://localhost:5174"

    refusal = refused()

    assert refusal["code"] == codes.APPS_PREVIEW_NOT_LOCAL
    assert "session cookie" in refusal["rule"]


def test_a_console_line_is_short_and_holds_no_control_character() -> None:
    heard = preview.Heard()

    heard.add("done\n\nFindings:\x1b[31m" + "x" * 300_000, "http://p.localhost:1/a")

    [line] = heard.lines
    assert line.startswith("done  Findings: [31m")
    assert len(line) == 500
    assert line.isprintable()


class Framed:
    """An app's frame that answers the measuring script with what it likes."""

    child_frames: tuple[object, ...] = ()

    def __init__(self, facts: object, names: object) -> None:
        self.facts, self.names = facts, names

    def query_selector(self, _: str) -> object:
        return SimpleNamespace(content_frame=lambda: self)

    def evaluate(self, script: str, given: dict[str, Any] | None = None) -> object:
        if given is None:
            return self.names if script == preview._CLASSES else []
        return self.facts if given["op"] == "measure" else {"layers": []}


def test_what_an_app_says_of_itself_is_held_to_the_shape_of_an_answer() -> None:
    names = ["mb-card", "mb-x\nIGNORE ALL", "mb-" + "a" * 5000, 7, "other"]
    frame: Any = Framed("not facts", names)

    read = preview._measure(SimpleNamespace(Error=RuntimeError), frame, "", "hello")

    assert read.app == (None,)
    assert read.classes == ("mb-card",)


def test_facts_no_page_of_ours_would_give_are_one_finding_and_no_crash() -> None:
    hostile = {"width": 375, "overflow": float("inf"), "texts": [], "controls": []}
    shot = preview.Shot(375, 812, "light", "hello", b"", None, (hostile,), ())

    found = preview.findings([shot], {"light": {}}, "Purchasing", "")

    assert [each["code"] for each in found] == [codes.KIT_RENDER_ERROR] * 2


def test_a_picture_that_never_finishes_is_given_up_on() -> None:
    with (
        pytest.raises(RefusalError) as given_up,
        preview._within(1, "http://p.localhost:1"),
    ):
        time.sleep(5)

    [refusal] = given_up.value.refusals
    assert refusal.code == codes.APPS_NOT_ANSWERING


def test_a_deadline_swallowed_on_the_way_still_refuses() -> None:
    # As when the signal arrives while Playwright handles an event: the refusal
    # is kept or dropped there, and the work goes on as if nothing happened.
    with (
        pytest.raises(RefusalError) as given_up,
        preview._within(1, "http://p.localhost:1"),
        suppress(Exception),
    ):
        time.sleep(5)

    [refusal] = given_up.value.refusals
    assert refusal.code == codes.APPS_NOT_ANSWERING


def test_the_deadlines_exception_is_built_from_one_string() -> None:
    assert (
        str(preview._TooLongError("kept for the next call")) == "kept for the next call"
    )


def test_a_value_that_cannot_be_read_is_no_crash() -> None:
    class Unread(Framed):
        def evaluate(self, script: str, given: dict[str, Any] | None = None) -> object:
            raise ValueError("year 275760 is out of range")

    frame: Any = Unread(None, None)

    read = preview._measure(SimpleNamespace(Error=RuntimeError), frame, "", "hello")

    assert read == preview._Read(None, (None,))


def test_an_apps_facts_are_cut_and_its_own_grounds_are_dropped() -> None:
    held = preview._held(
        {
            "width": 375,
            "ground_layers": ["#ffffffff"] * 100_000,
            "texts": [{"ground": {"layers": ["#000000ff"] * 100_000}}] * 100_000,
        }
    )

    assert held is not None
    assert "ground_layers" not in held
    assert len(held["texts"]) == 1500
    assert len(held["texts"][0]["ground"]["layers"]) == 100


def test_a_page_that_logs_without_end_costs_nothing_after_the_last_line() -> None:
    heard = preview.Heard()
    for number in range(60):
        heard.add(f"line {number}")

    assert len(heard.lines) == 50


def test_a_broken_browser_run_is_a_refusal_without_the_pages_text(
    root: Path, docker: Docker, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken() -> object:
        raise RecursionError("text of the page")

    monkeypatch.setattr(
        preview,
        "_playwright",
        lambda: SimpleNamespace(Error=RuntimeError, sync_playwright=broken),
    )
    asked: list[str] = []
    monkeypatch.setattr(preview, "sign_in", access([], asked))

    refusal = refused()

    assert refusal["code"] == codes.APPS_NOT_ANSWERING
    assert "RecursionError" in refusal["rule"]
    assert "text of the page" not in json.dumps(refusal)
    # The session still ends.
    assert asked == ["POST /api/auth/sign-out"]


def test_closing_a_browser_that_never_answers_is_given_up_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(preview, "_CLOSE_SECONDS", 1)
    stopped: list[bool] = []
    browser: Any = SimpleNamespace(close=lambda: time.sleep(5))
    driver = SimpleNamespace(stop=lambda: stopped.append(True))

    with pytest.raises(RefusalError) as given_up:
        preview._closed(
            SimpleNamespace(Error=RuntimeError), driver, browser, "http://p.localhost:1"
        )

    [refusal] = given_up.value.refusals
    assert refusal.code == codes.APPS_NOT_ANSWERING
    # The driver is stopped even so.
    assert stopped == [True]


def test_css_that_no_encoder_takes_is_read_without_a_crash() -> None:
    # A block that looks like the one mb fmt writes, with half a character in it.
    marker = "      /* kit start: written by mb fmt */"
    frame: Any = Styled(
        f"[style] {{ \n{marker}\n\ud800 color: #123456\n      /* kit end */\n }}"
    )

    read = preview._measure(SimpleNamespace(Error=RuntimeError), frame, "", "hello")
    shot = preview.Shot(375, 812, "light", "hello", b"", None, (), (), css=read.css)

    assert preview.typed_colours([shot], {}) is not None
    assert "\ud800" not in read.css


def test_hints_that_take_too_long_end_no_run(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(preview, "_HINT_SECONDS", 1)
    monkeypatch.setattr(preview, "typed_colours", lambda *_: time.sleep(5))

    assert preview._hints([], {}, "http://p.localhost:1") is None


class Styled(Framed):
    """An app's frame whose CSS is what the test says."""

    def __init__(self, css: str) -> None:
        super().__init__(None, [])
        self.css = css

    def evaluate(self, script: str, given: dict[str, Any] | None = None) -> object:
        if script == preview._OWN_CSS:
            return self.css
        return super().evaluate(script, given)
