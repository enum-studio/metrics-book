"""What the page may ask while mb shell preview draws the navigation.

The project's script runs in it, so the list is short: the app's own files, the
brand's, the shell answer and the counts that answer names. The child answers who is
signed in. Everything else never reaches the api.
"""

import copy
import inspect
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from metrics_book.kit.nav_render import MANY, NONE, OWN
from metrics_book.kit.render import NAVIGATION
from metrics_book_runner import nav_preview
from metrics_book_runner.jobs import kit_preview, report_previews
from metrics_book_runner.nav_preview import PROBE, AppRequests

API = "http://api:3000"
PUBLIC = "http://localhost:31234"
SHELL = {
    "ui": {"sections": {"off": []}},
    "groups": [
        {
            "name": "Sales",
            "pages": [
                {
                    "path": "sales/orders",
                    "title": "Orders",
                    "subpages": [],
                    "badge": {"dataset": "orders", "metric": "open_orders"},
                }
            ],
        }
    ],
    "guides": [],
    "filters": [],
    "parts": {"nav": {"template": "shell/rail.js", "hide": [], "code": {"js": "x"}}},
}


class Routed:
    """A route the policy handles: what it fetched, and how it ended."""

    def __init__(
        self,
        url: str,
        method: str = "GET",
        body: object = None,
        status: int = 200,
        content_type: str = "text/html",
    ) -> None:
        self.request = SimpleNamespace(
            url=url,
            method=method,
            headers={"cookie": "session=1", "origin": PUBLIC},
            post_data=None if body is None else json.dumps(body),
        )
        self.fetched: list[dict[str, Any]] = []
        self.outcome = "held"
        self.sent: dict[str, Any] = {}
        self.status = status
        self.content_type = content_type

    def fetch(self, **options: Any) -> Any:
        self.fetched.append(options)
        return SimpleNamespace(
            status=self.status,
            headers={"content-type": self.content_type},
            json=lambda: copy.deepcopy(SHELL),
            dispose=lambda: None,
        )

    def fulfill(self, **options: Any) -> None:
        self.outcome = "fulfilled"
        self.sent = options

    def abort(self) -> None:
        self.outcome = "aborted"


def policy(tmp_path: Path, scene: str = OWN, public: str = PUBLIC) -> AppRequests:
    (tmp_path / "lock.json").write_text("[]")
    return AppRequests(API, "mb_pr_token123", tmp_path, public, scene, "dark")


def handled(requests: AppRequests, url: str, *rest: Any, **more: Any) -> Routed:
    route = Routed(url, *rest, **more)
    requests.handle(route)  # type: ignore[arg-type]
    return route


@pytest.mark.parametrize(
    ("asked", "read"),
    [
        ("/", "/app-preview"),
        ("/nav-frame", "/app-preview/nav-frame"),
        ("/assets/index-AbC_12.js", "/app-preview/assets/index-AbC_12.js"),
        ("/api/v1/shell", "/api/v1/shell"),
        ("/brand/look.css", "/brand/look.css"),
        ("/brand/mark.svg", "/brand/mark.svg"),
    ],
)
def test_the_apps_files_are_read_from_the_previews_own_routes(
    tmp_path: Path, asked: str, read: str
) -> None:
    route = handled(policy(tmp_path), PUBLIC + asked)
    assert route.outcome == "fulfilled"
    (sent,) = route.fetched
    assert sent["url"] == API + read
    assert sent["max_redirects"] == 0
    assert sent["headers"] == {"authorization": "Bearer mb_pr_token123"}


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/app-preview"),
        ("GET", "/api/v1/pages/sales/orders"),
        ("GET", "/api/v1/me/pins"),
        ("GET", "/api/v1/admin/access/roles"),
        ("GET", "/api/v1/metrics/orders.net_sales"),
        ("GET", "/api/v1/shell?as=admin"),
        ("GET", "/api/v1/%73hell"),
        ("GET", "/assets/../api/v1/me/pins"),
        ("GET", "/assets/%2e%2e/api"),
        ("GET", "/assets/index.html"),
        ("GET", "/brand/../api/v1/me.svg"),
        ("GET", "/admin/people"),
        ("POST", "/"),
        ("POST", "/api/v1/shell"),
        ("POST", "/api/v1/me"),
        ("PUT", "/api/v1/me/views/1"),
        ("DELETE", "/api/v1/me/pins"),
        ("POST", "/api/auth/sign-out"),
        ("POST", "/api/v1/query"),
    ],
)
def test_everything_else_is_left_unanswered_and_never_reaches_the_api(
    tmp_path: Path, method: str, path: str
) -> None:
    requests = policy(tmp_path)
    handled(requests, PUBLIC + "/api/v1/shell")
    route = handled(requests, PUBLIC + path, method, {"dataset": "customers"})
    assert route.fetched == []
    assert route.outcome == "held"


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com/",
        "http://localhost:31235/",
        "https://localhost:31234/",
        API + "/api/v1/shell",
        "http://localhost:31234@example.com/",
    ],
)
def test_another_origin_is_refused_and_fails_the_shot(tmp_path: Path, url: str) -> None:
    requests = policy(tmp_path)
    route = handled(requests, url)
    assert route.fetched == []
    assert route.outcome == "aborted"
    # render_page raises on the first of these, whatever the picture shows.
    assert len(requests.blocked) == 1


def test_without_a_bare_public_origin_nothing_opens(tmp_path: Path) -> None:
    route = handled(policy(tmp_path, public=PUBLIC + "/app"), PUBLIC + "/")
    assert (route.fetched, route.outcome) == ([], "aborted")


def test_only_the_counts_the_shell_names_are_read(tmp_path: Path) -> None:
    requests = policy(tmp_path)
    metric = PUBLIC + "/api/v1/metrics/orders.open_orders"
    query = (PUBLIC + "/api/v1/query", "POST")
    assert handled(requests, metric).fetched == []
    assert handled(requests, *query, {"dataset": "orders"}).fetched == []

    handled(requests, PUBLIC + "/api/v1/shell")
    assert handled(requests, metric).outcome == "fulfilled"
    assert handled(requests, *query, {"dataset": "orders"}).outcome == "fulfilled"
    for body in ({"dataset": "customers"}, {"dataset": ["orders"]}, ["orders"], None):
        assert handled(requests, *query, body).fetched == []


def test_the_child_says_who_is_signed_in_and_grants_nothing(tmp_path: Path) -> None:
    route = handled(policy(tmp_path), PUBLIC + "/api/v1/me")
    assert route.fetched == []
    person = json.loads(route.sent["body"])
    assert person["kind"] == "service_account"
    assert person["theme"] == "dark"
    assert person["may_admin"] is False and person["may_open_secrets"] is False
    viewed = handled(policy(tmp_path), PUBLIC + "/api/auth/impersonation/context")
    assert (viewed.fetched, viewed.sent["body"]) == ([], "null")


def test_the_count_of_12_000_is_answered_by_the_child_alone(tmp_path: Path) -> None:
    requests = policy(tmp_path, MANY)
    shell = handled(requests, PUBLIC + "/api/v1/shell")
    (group,) = json.loads(shell.sent["body"])["groups"]
    assert len(group["pages"]) == 40
    metric = handled(requests, PUBLIC + "/api/v1/metrics/mb_preview.entries")
    count = handled(
        requests, PUBLIC + "/api/v1/query", "POST", {"dataset": "mb_preview"}
    )
    assert metric.fetched == [] and count.fetched == []
    assert json.loads(count.sent["body"])["result"]["records"] == [[12000]]
    # The project's own counts are not in this scene, so nothing reads them.
    real = handled(requests, PUBLIC + "/api/v1/query", "POST", {"dataset": "orders"})
    assert real.fetched == []


def test_a_scene_changes_the_answer_and_keeps_the_projects_drawing(
    tmp_path: Path,
) -> None:
    requests = policy(tmp_path, NONE)
    route = handled(requests, PUBLIC + "/api/v1/shell")
    shell = json.loads(route.sent["body"])
    assert shell["groups"] == []
    assert shell["parts"]["nav"]["code"] == {"js": "x"}
    assert requests.own is True


@pytest.mark.parametrize(
    ("path", "more"),
    [
        ("/", {"status": 302}),
        ("/", {"status": 401}),
        ("/api/v1/shell", {"status": 500}),
        ("/brand/look.css", {"status": 302}),
        ("/brand/fonts/house-sans-400.woff2", {"content_type": "text/html"}),
    ],
)
def test_a_redirect_a_failure_or_a_false_font_fails_the_shot(
    tmp_path: Path, path: str, more: dict[str, Any]
) -> None:
    requests = policy(tmp_path)
    assert handled(requests, PUBLIC + path, **more).outcome == "aborted"
    # render_page raises on the first of these, whatever the picture shows.
    assert len(requests.blocked) == 1


def test_an_unknown_scene_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="preview_render_failed"):
        policy(tmp_path, "other")


def test_the_probe_is_the_images_own_and_asks_for_nothing() -> None:
    package = Path(report_previews.__file__).resolve().parent.parent
    assert package / "nav_measure.js" == PROBE
    probe = PROBE.read_text()
    for reach in ("fetch(", "XMLHttpRequest", "sendBeacon", "eval(", "import("):
        assert reach not in probe


def test_the_navigation_renders_in_the_stored_previews_child() -> None:
    assert "render_page(" in inspect.getsource(kit_preview.shoot)
    assert "launch(" not in inspect.getsource(nav_preview)
    assert kit_preview.arguments({"target": NAVIGATION})[0] == NAVIGATION


def test_a_name_read_from_the_page_loses_the_jobs_secrets_and_keeps_its_address() -> (
    None
):
    secrets = ("hunter2hunter2", "first line\nsecond line")
    for text, clean in (
        ("page:hunter2hunter2", "page:[secret]"),
        # A name's line breaks are spaces by the time it is read.
        ("Orders first line second line", "Orders [secret]"),
        ("mb_pr_token123", "[secret]"),
        ("/pages/sales/orders", "/pages/sales/orders"),
    ):
        assert kit_preview.clean_name(text, secrets) == clean
    # The worker cleans the facts before it reads a finding out of them.
    source = inspect.getsource(kit_preview.run)
    assert source.index("clean_name(") < source.index("nav_findings(")
