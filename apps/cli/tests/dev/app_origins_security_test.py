"""mb dev up --app: where a developer's own app runs reaches the development api
alone, and only as another host of this machine."""

from pathlib import Path

import pytest
from dev_support import FakeExecutor
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dev import DevError, stack
from metrics_book.dev.app_origins import local_app_origins
from metrics_book.dev.workspace import locate

PURCHASING = "http://purchasing.localhost:5174"
APP = """label: Purchasing
owner: supply@example.com
contract: trial-1
origin: https://purchasing.example.com
permissions:
  see_orders: { label: See orders, roles: [viewer] }
screens:
  orders: { label: Orders, path: /orders, permission: see_orders }
"""


@pytest.fixture
def with_apps(acme: Path) -> Path:
    (acme / "access/assignments.yml").unlink()
    (acme / "apps").mkdir()
    for name in ("purchasing", "returns"):
        (acme / f"apps/{name}.yml").write_text(APP.replace("purchasing", name))
    return acme


def test_the_origin_reaches_every_start_of_the_development_stack(
    with_apps: Path, executor: FakeExecutor
) -> None:
    started = stack.up(
        locate(with_apps),
        executor,
        app_origins=(
            ("purchasing", PURCHASING),
            ("returns", "http://returns.localhost"),
        ),
    )

    expected = f"purchasing={PURCHASING},returns=http://returns.localhost"
    ups = [
        call for call in executor.runs() if "compose" in call.argv and "up" in call.argv
    ]
    assert ups
    # Two starts with two values would create the api container again.
    assert {call.env["APP_ORIGINS"] for call in ups} == {expected}
    assert started.app_origins[0] == ("purchasing", PURCHASING)
    assert "localhost" not in (with_apps / "apps/purchasing.yml").read_text()


def test_without_the_option_nothing_is_set(
    with_apps: Path, executor: FakeExecutor
) -> None:
    stack.up(locate(with_apps), executor)

    assert all("APP_ORIGINS" not in call.env for call in executor.calls)


@pytest.mark.parametrize(
    "given",
    [
        "purchasing",
        "purchasing=",
        # The host the stack itself is on: the browser would send its cookie.
        "purchasing=http://localhost:5174",
        "purchasing=http://127.0.0.1:5174",
        "purchasing=http://[::1]:5174",
        "purchasing=http://purchasing.example.com",
        "purchasing=https://purchasing.example.com",
        "purchasing=http://purchasing.localhost.example.com:5174",
        "purchasing=http://a.b.localhost:5174",
        "purchasing=http://purchasing.localhost:5174/",
        "purchasing=http://purchasing.localhost:0",
        "purchasing=http://purchasing.localhost:70000",
        "purchasing=http://me@purchasing.localhost:5174",
        "purchasing=http://purchasing.localhost:5174,returns=http://b.localhost",
        "purchasing=http://purchasing.localhost:5174\n",
        "unknown=http://unknown.localhost:5174",
        "=http://purchasing.localhost:5174",
    ],
)
def test_another_address_is_refused_before_anything_starts(
    with_apps: Path,
    executor: FakeExecutor,
    monkeypatch: pytest.MonkeyPatch,
    given: str,
) -> None:
    monkeypatch.chdir(with_apps)
    result = CliRunner().invoke(app, ["dev", "up", "--app", given, "--json"])

    assert result.exit_code == 1, result.output
    assert '"field": "--app"' in result.stdout
    assert executor.calls == []


def test_two_apps_never_share_a_name_or_an_origin(with_apps: Path) -> None:
    for other in (f"purchasing={PURCHASING}1", f"returns={PURCHASING}"):
        with pytest.raises(DevError, match="once"):
            local_app_origins(with_apps, [f"purchasing={PURCHASING}", other])
