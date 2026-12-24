import contextlib
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest


def test_preview_failure_does_not_fail_a_published_chain(
    job_project, warehouse, monkeypatch
) -> None:
    import shutil

    from metrics_book_runner.cli import execute

    source = Path(__file__).parent / "fixtures/pipelines/fixture_orders"
    shutil.copytree(source, job_project.root / "pipelines/fixture_orders")
    apps = job_project.root / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "sample.html").write_text(
        '<html><head><meta name="description" content="Sample report">'
        "</head><body>Sample</body></html>"
    )
    (apps / "_meta.yaml").write_text(
        "apps:\n  sample.html:\n    audience: [viewer]\n    owner: data@example.com\n"
    )
    monkeypatch.delenv("REPORT_PREVIEW_API_URL", raising=False)
    outcome = execute(job_project, "chain", trigger="manual", arguments={})
    assert outcome.status == "passed", outcome.error
    import os

    import psycopg

    with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
        assert connection.execute(
            "select status from run_step where run_id=%s and kind='preview'",
            (outcome.run_id,),
        ).fetchall() == [("failed",)]
        assert connection.execute(
            "select status from run_step where run_id=%s and kind='publish'",
            (outcome.run_id,),
        ).fetchall() == [("passed",)]


@pytest.mark.parametrize(
    ("brand", "shot"),
    [
        ({"modes": ["dark"]}, ["dark"]),
        ({"modes": ["light"]}, ["light"]),
        ({}, ["light", "dark"]),
    ],
)
def test_the_shooting_loop_renders_only_the_offered_modes(
    brand: dict[str, object], shot: list[str], monkeypatch, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs import report_previews

    rendered: list[str] = []
    steps: list[str] = []

    class Connection:
        def execute(self, *arguments: object) -> "Connection":
            return self

        def fetchone(self) -> tuple[str]:
            return ("a" * 40,)

        @contextlib.contextmanager
        def transaction(self):
            yield

    context = SimpleNamespace(
        project=SimpleNamespace(
            root=tmp_path,
            stack=SimpleNamespace(report_previews=True, brand=brand),
        ),
        connection=Connection(),
        run_id=1,
        git_sha="a" * 40,
        record_step=lambda name, kind, **detail: steps.append(
            f"{name}:{detail['status']}"
        ),
    )
    monkeypatch.setenv("REPORT_PREVIEW_API_URL", "http://api.example")
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://public.example")
    monkeypatch.setenv("REPORT_PREVIEW_ASSETS_URI", f"file://{tmp_path}")
    monkeypatch.setenv("REPORT_PREVIEW_PRIVATE_JWK", "{}")
    monkeypatch.setattr(
        report_previews,
        "report_catalog",
        lambda root: [{"path": "sample.html", "audience": ["viewer"], "datasets": []}],
    )
    monkeypatch.setattr(report_previews, "parse_private_jwk", lambda jwk: object())
    monkeypatch.setattr(report_previews, "confirm_api_sha", lambda *a, **k: None)
    monkeypatch.setattr(report_previews, "token_for", lambda *a: "token")
    monkeypatch.setattr(
        report_previews,
        "render_batch_child",
        lambda api, token, targets, *a, **k: (
            rendered.append(target["theme"]) or b"png" for target in targets
        ),
    )
    monkeypatch.setattr(report_previews, "report", lambda *a: None)

    report_previews.run(context)

    assert rendered == shot
    assert steps == ["report_preview:passed"] * len(shot)


def test_pages_without_the_preview_account_are_refused_by_name(
    monkeypatch, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs import report_previews

    (tmp_path / "pages").mkdir()
    (tmp_path / "access").mkdir()
    (tmp_path / "access/service_accounts.yml").write_text(
        "- name: monitoring\n  owner: ops@example.com\n  roles: [monitoring]\n"
        "  attributes: {}\n  credential_kinds: [api_key]\n"
    )
    steps: list[tuple[str, str, dict[str, object]]] = []
    context = SimpleNamespace(
        project=SimpleNamespace(
            root=tmp_path, stack=SimpleNamespace(report_previews=True, brand={})
        ),
        run_id=1,
        record_step=lambda name, kind, **detail: steps.append(
            (name, detail["status"], detail["detail"])
        ),
    )
    monkeypatch.setattr(report_previews, "report_catalog", lambda root: [])
    monkeypatch.setattr(report_previews, "report", lambda *a: None)

    report_previews.run(context)

    [(name, status, detail)] = steps
    assert (name, status) == ("report_previews", "failed")
    assert detail["code"] == "preview_account_missing"
    assert detail["field"] == "access/service_accounts.yml"
    assert detail["value"] == "report_preview"
    assert detail["rule"]
    assert "Declare report_preview in access/service_accounts.yml" in str(
        detail["suggestion"]
    )


def test_only_the_page_aborting_its_own_query_or_read_is_superseded(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    page = BrowserRequests(
        "http://api", "test-token", tmp_path, kind="page", page="sales/overview"
    )
    report = BrowserRequests("http://api", "test-token", tmp_path)
    aborted = "net::ERR_ABORTED"
    read = "http://api/api/v1/pages/sales/overview/read"
    # The page cancels a read it replaces, as it cancels a superseded query.
    assert page.superseded("POST", read, aborted)
    assert page.superseded("POST", "http://api/api/v1/query", aborted)
    assert report.superseded("POST", "http://api/api/v1/query", aborted)
    for policy, method, url, failure in (
        # The renderer's own refusals fail with ERR_FAILED, never ERR_ABORTED.
        (page, "POST", read, "net::ERR_FAILED"),
        (page, "POST", "http://api/api/v1/pages/sales/other/read", aborted),
        (page, "GET", read, aborted),
        (page, "POST", read.replace("http://api", "http://other"), aborted),
        (page, "GET", "http://api/api/v1/catalog/tree", aborted),
        (report, "POST", read, aborted),
        (report, "POST", "http://api/api/v1/query", "net::ERR_FAILED"),
    ):
        assert not policy.superseded(method, url, failure), (method, url, failure)


def test_page_preview_allowlist_is_exact(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests("http://api", "test-token", tmp_path, kind="page")
    for path in (
        "/page-preview",
        "/report-preview-frame",
        "/page-preview/assets/page-12345678.js",
        "/page-preview/assets/page-12345678.css",
        "/brand/brand.json",
        "/brand/look.css",
        "/brand/project.css",
        "/brand/palette.css",
        # A printed statement's masthead draws the project's own logo.
        "/brand/logo.svg",
        "/brand/logo.png",
        "/brand/logo-dark.svg",
        "/brand/logo-dark.png",
        "/brand/fonts/body-regular.woff2",
        "/brand/fonts/body-700.woff",
        "/brand/fonts/body-regular.ttf",
        "/brand/fonts/body-bold-italic.otf",
        "/page-preview/assets/body-12345678.woff2",
        "/api/v1/catalog/tree",
        "/api/v1/datasets/orders",
        "/api/v1/query-results/12345678-1234-1234-1234-123456789abc",
        "/api/v1/pages/sales/overview",
        "/api/v1/metrics/orders.net_sales",
        # The equation and metric card blocks read a project metric by its id.
        "/api/v1/metrics/metric:orders.net_sales",
        "/api/v1/records/annotation",
        "/api/v1/alerts",
        # A guide's bridge and drivers blocks read their metric's explanation.
        "/api/v1/metrics/orders/net_sales/bridge",
        "/api/v1/metrics/orders/net_sales/drivers",
        # A map block's streets.
        "/api/v1/map-tiles",
        "/api/v1/map-tiles/0123456789abcdef/10/487/391",
    ):
        assert policy.allowed("GET", path), path
        assert not policy.allowed("POST", path), path
    report = BrowserRequests("http://api", "test-token", tmp_path)
    assert not report.allowed("GET", "/api/v1/alerts")
    assert not policy.allowed("GET", "/api/v1/alerts/net_sales_down")
    for path in (
        "/report-preview",
        "/report-preview/assets/report-12345678.js",
        "/api/v1/reports/sales.html",
        "/api/v1/reports/sales.html/definition",
    ):
        assert report.allowed("GET", path), path
        assert not policy.allowed("GET", path), path
    assert not report.allowed("GET", "/page-preview")
    assert not report.allowed("GET", "/api/v1/catalog/tree")
    for path in (
        "/api/v1/shell",
        "/api/v1/map-tiles/0123456789abcdef",
        "/api/v1/map-tiles/0123456789abcdef/10/487/391/extra",
        "/api/v1/map-tiles/0123456789abcdef/10/487/391.pbf",
        "/api/v1/map-tiles/latest/10/487/391",
        "/api/v1/map-tiles/../me",
        "/api/v1/me",
        "/api/v1/me/preferences",
        "/api/v1/admin/people",
        "/page-preview/assets/../secret.js",
        "/api/v1/pages/a/../b",
        "/api/v1/pages/overview/preview",
        "/api/v1/pages/.",
        "/api/v1/pages/a//b",
        "/api/v1/metrics/a/values",
        "/api/v1/metrics/orders/net_sales/values",
        "/api/v1/metrics/orders/net_sales/bridge/extra",
        "/api/v1/metrics/orders.net_sales/bridge",
        "/api/v1/metrics/metric:orders.net_sales/bridge",
        "/api/v1/metrics/Orders/net_sales/drivers",
        "/api/v1/metrics/orders/net_sales/../drivers",
        "/api/v1/metrics/metric:orders.net_sales/values",
        "/api/v1/metrics/metric:orders.net_sales/owners",
        "/api/v1/metrics/metric:metric:orders.net_sales",
        "/api/v1/metrics/template:ecommerce/metric:orders.net_sales",
        "/api/v1/records/annotation/history",
        "/page-preview/extra",
        # Only the four logo files print: no other brand image, no look-alike.
        "/brand/mark.svg",
        "/brand/social.png",
        "/brand/sign-in.jpg",
        "/brand/logo.gif",
        "/brand/logo.svg/extra",
        "/brand/../logo.svg",
        "/brand/Logo.svg",
        "/brand/logo-light.svg",
    ):
        assert not policy.allowed("GET", path), path


@pytest.mark.parametrize(
    ("named", "aborted"),
    [(["orders"], False), (["orders", "margins"], True)],
)
def test_page_preview_aborts_an_alerts_answer_naming_an_undeclared_dataset(
    tmp_path: Path, named: list[str], aborted: bool
) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, ("orders",), kind="page"
    )
    calls: list[str] = []
    answer = {"alerts": [{"metric": {"metric": "n", "dataset": d}} for d in named]}
    response = SimpleNamespace(
        status=200,
        headers={},
        json=lambda: answer,
        dispose=lambda: calls.append("dispose"),
    )
    route = SimpleNamespace(
        request=SimpleNamespace(
            url="http://api/api/v1/alerts?rules=a,b",
            method="GET",
            headers={},
            post_data=None,
        ),
        fetch=lambda **_: response,
        abort=lambda: calls.append("abort"),
        fulfill=lambda **_: calls.append("fulfill"),
    )
    policy.handle(route)
    if aborted:
        assert calls == ["dispose", "abort"]
        assert policy.last_failure == "preview_dataset_undeclared"
    else:
        assert calls == ["fulfill", "dispose"]
        assert policy.last_failure is None


@pytest.mark.parametrize(
    ("path", "named", "aborted"),
    [
        ("orders/net_sales/bridge", ["orders", "margins"], False),
        ("orders/net_sales/drivers", ["orders"], False),
        # The asked metric's own dataset must be one the page declares.
        ("refunds/count/bridge", ["refunds"], True),
        # Every line the answer shows must come from a declared dataset.
        ("orders/net_sales/bridge", ["orders", "costs"], True),
        ("orders/net_sales/drivers", ["orders", "costs"], True),
    ],
)
def test_page_preview_binds_a_guide_explanation_to_declared_datasets(
    tmp_path: Path, path: str, named: list[str], aborted: bool
) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, ("orders", "margins"), kind="page"
    )
    calls: list[str] = []
    dataset = path.split("/")[0]
    shown = [
        {"visible": True, "dataset": d, "metric": "m", "short_name": "M"} for d in named
    ]
    # A metric with a short name carries it beside its label.
    answer = (
        {
            "dataset": dataset,
            "metric": "m",
            "short_name": "M",
            "lines": [*shown, {"visible": False}],
        }
        if path.endswith("/bridge")
        else {
            "dataset": dataset,
            "metric": "m",
            "short_name": "M",
            "terms": shown[:1],
            "influences": [*shown[1:], {"visible": False}],
        }
    )
    fetched: list[str] = []
    response = SimpleNamespace(
        status=200,
        headers={},
        json=lambda: answer,
        dispose=lambda: calls.append("dispose"),
    )
    route = SimpleNamespace(
        request=SimpleNamespace(
            url="http://api/api/v1/metrics/" + path + "?from=2026-01-01",
            method="GET",
            headers={},
            post_data=None,
        ),
        fetch=lambda **_: fetched.append(path) or response,
        abort=lambda: calls.append("abort"),
        fulfill=lambda **_: calls.append("fulfill"),
    )
    policy.handle(route)
    if aborted:
        assert calls[-1] == "abort"
        assert "fulfill" not in calls
        assert policy.last_failure == "preview_dataset_undeclared"
        # An undeclared asked dataset never reaches the api.
        assert fetched == ([] if dataset not in policy.datasets else [path])
    else:
        assert calls == ["fulfill", "dispose"]
        assert policy.last_failure is None


def test_page_targets_add_what_guide_blocks_read_through_the_tree(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.jobs.report_previews import guide_reads, page_targets

    semantic = tmp_path / "semantic"
    (semantic / "datasets").mkdir(parents=True)
    (semantic / "metric_tree").mkdir()
    (semantic / "metric_tree/metric_tree.yml").write_text(
        "edges:\n"
        "  - parent: profit\n"
        "    operator: sum\n"
        "    children: [{ metric: gross }, { metric: spend, sign: -1 }]\n"
        "  - parent: gross\n"
        "    operator: sum\n"
        "    children: [{ metric: sales }, { metric: cogs, sign: -1 }]\n"
        "  - parent: sales\n"
        "    operator: product\n"
        "    children: [{ metric: orders }]\n"
        "  - parent: sales\n"
        "    operator: influences\n"
        "    children: [{ metric: sessions }]\n"
    )
    for name, metrics in {
        "finance": ["profit", "gross", "cogs"],
        "marketing": ["spend"],
        "shop": ["sales", "orders"],
        "site": ["sessions"],
        "stock": ["stock_value"],
        "people": ["headcount"],
    }.items():
        fields = "".join(
            (
                "  @tag('tier:north_star')\n  @tag('importance:critical')\n"
                if metric in {"stock_value"}
                else "  @tag('tier:north_star')\n"
                if metric == "headcount"
                else ""
            )
            + f"  metric {metric} {{ definition: @aql sum(x) ;; }}\n"
            for metric in metrics
        )
        (semantic / f"datasets/{name}.dataset.aml").write_text(
            f"Dataset {name} {{\n  label: '{name}'\n  owner: 'a@example.com'\n"
            f"  data_source_name: 'mart'\n  models: []\n{fields}}}\n"
        )
    reads = guide_reads(tmp_path)

    def page(path: str, *blocks: object) -> dict[str, object]:
        return {
            "path": path,
            "parameter": None,
            "audience": "everyone",
            "sections": [{"blocks": list(blocks)}],
        }

    metric = {"metric": "profit", "dataset": "finance"}
    catalog = {
        "pages": [
            page("equation", {"equation": {"metric": metric}}),
            page("bridge", {"bridge": {"metric": metric}}),
            page(
                "drivers",
                {"drivers": {"metric": {"metric": "sales", "dataset": "shop"}}},
            ),
            page("areas", {"areas": {}}),
            page("plain", {"notice": {"metric": metric}}),
        ]
    }
    targets = {
        target["path"]: target["datasets"]
        for target in page_targets(catalog, ["viewer"], reads)
    }
    assert targets == {
        # An equation shows its metric and the terms of its sum.
        "equation": ["finance", "marketing"],
        # A bridge opens its first positive term down the tree.
        "bridge": ["finance", "marketing", "shop"],
        # Drivers show the product terms and influences.
        "drivers": ["shop", "site"],
        # Areas show each area's north star marked critical.
        "areas": ["stock"],
        "plain": ["finance"],
    }
    assert page_targets(catalog, ["viewer"])[0]["datasets"] == ["finance"]


def test_page_targets_leave_out_the_cores_own_guides() -> None:
    from metrics_book_runner.jobs.report_previews import page_targets

    def page(path: str) -> dict[str, object]:
        return {"path": path, "parameter": None, "audience": "everyone", "sections": []}

    catalog = {
        "pages": [page("overview"), page("help/connect"), page("guides/our-way")],
        "shell": {
            "guides": [
                {
                    "pages": [
                        {"path": "help/connect", "core": True, "feature": None},
                        {"path": "guides/our-way", "core": False, "feature": None},
                    ]
                }
            ]
        },
    }
    targets = page_targets(catalog, ["viewer"])
    assert [target["path"] for target in targets] == ["overview", "guides/our-way"]


def test_page_targets_name_the_datasets_the_top_of_an_entity_page_reads() -> None:
    from metrics_book_runner.jobs.report_previews import page_targets, read_datasets

    page = {
        "path": "products/[product]",
        "parameter": "product",
        "dimension": "products.product_id",
        "audience": "everyone",
        "sections": [{"blocks": [{"table": {"dataset": "stock"}}]}],
        "entity_datasets": ["returns"],
    }
    header = {
        "dataset": "catalogue",
        "facts": [
            {"dimension": "products.brand"},
            {"metric": "net_sales", "dataset": "sales"},
        ],
    }
    bare, headed = page_targets(
        {"pages": [page, {**page, "header": header}], "alert_rules": []}, ["viewer"]
    )
    # The blocks' own stay apart: a page is opened for an entity they hold.
    assert bare["datasets"] == headed["datasets"] == ["stock"]
    assert bare["top_datasets"] == ["returns"]
    assert headed["top_datasets"] == ["catalogue", "returns", "sales"]
    # What both a stored preview and `mb kit preview` let the render read.
    assert read_datasets(bare) == ["stock", "returns"]


def test_only_a_withheld_header_metric_leaves_the_render_standing() -> None:
    from metrics_book_runner.jobs.report_previews import part_failure

    error = {"status": 403, "code": "masked_field_use"}
    assert part_failure({"block": "header", "error": error, "withheld": True}) is None
    assert part_failure({"block": "header", "error": error}) == error
    # Its picture is never worth a file: the entity's initials stand there.
    assert part_failure({"block": "header", "part": "image", "error": error}) is None
    assert part_failure({"block": "0.0", "part": "image", "error": error}) == error
    assert part_failure({"block": "0.0", "error": error, "withheld": True}) == error
    assert part_failure({"block": "0.0", "answer": {}}) is None


def test_page_targets_keep_all_pages_and_only_the_accounts_roles() -> None:
    from metrics_book_runner.jobs.report_previews import entity_path, page_targets

    pages = {
        "pages": [
            {
                "path": "overview",
                "parameter": None,
                "audience": "everyone",
                "sections": [
                    {
                        "blocks": [
                            {
                                "notice": {
                                    "metric": {"metric": "sales", "dataset": "orders"}
                                }
                            },
                            {"alerts": {"rules": ["refunds_up", "unknown_rule"]}},
                            {"custom": {"script": "drawing", "datasets": ["sales"]}},
                        ]
                    }
                ],
            },
            {
                "path": "customers/[customer]",
                "parameter": "customer",
                "dimension": "customers.customer",
                "audience": ["viewer", "finance_viewer"],
                "sections": [],
            },
            {
                "path": "private",
                "parameter": None,
                "audience": ["admin"],
                "sections": [],
            },
        ],
        "alert_rules": [
            {"name": "refunds_up", "metric": {"metric": "count", "dataset": "refunds"}},
            {"name": "elsewhere", "metric": {"metric": "count", "dataset": "margins"}},
        ],
    }
    targets = page_targets(pages, ["viewer"])
    assert [(p["path"], p["audience"]) for p in targets] == [
        ("overview", ["viewer"]),
        ("customers/[customer]", ["viewer"]),
        ("private", []),
    ]
    # A rule the page names adds its dataset; a rule it does not name adds nothing.
    assert targets[0]["datasets"] == ["orders", "refunds", "sales"]
    assert targets[0]["alert_rules"] == ["refunds_up"]
    assert entity_path(targets[0], {"result": {"records": []}}) == "overview"
    assert (
        entity_path(targets[1], {"result": {"records": [["A-1"], ["Z-9"]]}})
        == "customers/A-1"
    )
    assert entity_path(targets[1], {"result": {"records": []}}) is None
    assert (
        entity_path(targets[1], {"result": {"records": [["A customer"]]}})
        == "customers/A customer"
    )


def test_sub_page_targets_render_only_roles_its_parent_admits_too() -> None:
    from metrics_book_runner.jobs.report_previews import page_targets

    def page(path: str, audience: object, parent: str | None = None) -> object:
        return {
            "path": path,
            "parent": parent,
            "parameter": None,
            "audience": audience,
            "sections": [],
        }

    catalog = {
        "pages": [
            page("profit", ["finance_viewer"]),
            page("profit/by-market", ["viewer", "finance_viewer"], "profit"),
            page("profit/bridge", "everyone", "profit"),
            page("open", "everyone"),
            page("open/detail", ["viewer"], "open"),
        ]
    }
    targets = page_targets(catalog, ["viewer", "finance_viewer"])
    assert {p["path"]: p["audience"] for p in targets} == {
        "profit": ["finance_viewer"],
        "profit/by-market": ["finance_viewer"],
        "profit/bridge": ["finance_viewer"],
        "open": ["viewer", "finance_viewer"],
        "open/detail": ["viewer"],
    }


def test_expired_page_entity_budget_refuses_before_opening_the_api() -> None:
    from metrics_book_runner.jobs.report_previews import page_entity

    with pytest.raises(ValueError, match="preview_budget_exhausted"):
        page_entity(
            "http://api.invalid",
            "test-token",
            {
                "parameter": "customer",
                "dimension": "customers.customer",
                "datasets": ["orders"],
            },
            deadline=0,
        )


@pytest.mark.parametrize(
    "value", ["a/b", "a\\b", ".", "..", "a\x00b", "a\nb", "a\x7fb", "a\x85b"]
)
def test_entity_preview_refuses_values_that_are_not_one_path_segment(
    value: str,
) -> None:
    from metrics_book_runner.jobs.report_previews import entity_path

    with pytest.raises(ValueError, match="preview_entity_invalid"):
        entity_path(
            {"path": "customers/[customer]", "parameter": "customer"},
            {"result": {"records": [[value]]}},
        )


@pytest.mark.parametrize("uses_blocks", [True, False])
def test_page_entity_uses_declared_dataset_and_requests_first_value_ascending(
    uses_blocks: bool,
) -> None:
    import threading
    import time
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from metrics_book_runner.jobs.report_previews import page_entity

    reads: list[str] = []
    queries: list[dict[str, object]] = []

    class Answer(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def do_GET(self) -> None:
            reads.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {
                        "dimensions": [{"name": "customers.customer"}]
                        if self.path.endswith("/orders")
                        else [],
                        "models": [],
                    }
                ).encode()
            )

        def do_POST(self) -> None:
            queries.append(
                json.loads(self.rfile.read(int(self.headers["content-length"])))
            )
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"result":{"records":[["A customer"]]}}')

    server = ThreadingHTTPServer(("127.0.0.1", 0), Answer)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        path = page_entity(
            f"http://127.0.0.1:{server.server_port}",
            "test-token",
            {
                "path": "customers/[customer]",
                "parameter": "customer",
                "dimension": "customers.customer",
                "datasets": ["other", "orders"] if uses_blocks else [],
                **({} if uses_blocks else {"entity_datasets": ["other", "orders"]}),
            },
            deadline=time.monotonic() + 30,
        )
        assert path == "customers/A customer"
        assert reads == ["/api/v1/datasets/other", "/api/v1/datasets/orders"]
        assert queries == [
            {
                "dataset": "orders",
                "aql": (
                    "explore { dimensions { value: customers.customer } "
                    "sorts { value asc } }"
                ),
                "limit": 1,
                "page_size": 1,
            }
        ]
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_page_targets_name_the_filters_a_page_reads_nothing_without() -> None:
    from metrics_book_runner.jobs.report_previews import page_targets

    needed = {"needed": "one", "datasets": ["orders", "visits"]}
    page = {
        "path": "customers",
        "parent": None,
        "audience": "everyone",
        "sections": [],
        "filters": ["market", "customer", "country"],
        "filter_options": {
            "market": {"show": "always"},
            "customer": needed,
            "country": needed,
        },
    }
    catalog = {
        "shell": {
            "filters": [
                {"name": "period", "kind": "period"},
                {"name": "market", "kind": "dimension", "dimension": "o.market"},
                {"name": "customer", "kind": "dimension", "dimension": "o.customer"},
                # It opens on its default, so no value is looked up.
                {
                    "name": "country",
                    "kind": "dimension",
                    "dimension": "o.country",
                    "default": "DK",
                },
            ]
        },
        "pages": [page, {**page, "path": "plain", "filter_options": {}}],
    }
    assert [p["needed_filters"] for p in page_targets(catalog, ["viewer"])] == [
        [
            {
                "name": "customer",
                "dimension": "o.customer",
                "datasets": ["orders", "visits"],
            }
        ],
        [],
    ]


def test_page_sample_chooses_a_needed_filters_first_value(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book_runner.jobs import report_previews

    records: list[list[object]] = []
    masked: list[dict[str, str]] = []
    asked: list[tuple[list[str], str, int]] = []

    def answers(api, token, datasets, dimension, *, limit, deadline):  # type: ignore[no-untyped-def]
        asked.append((list(datasets), dimension, limit))
        yield {"result": {"records": records}, "masked_fields": masked}

    monkeypatch.setattr(report_previews, "dimension_answers", answers)
    entry = {
        "path": "customers",
        "parameter": None,
        "datasets": ["orders", "refunds"],
        "needed_filters": [
            {
                "name": "customer",
                "dimension": "o.customer",
                "datasets": ["orders", "visits"],
            }
        ],
    }

    def sample(page: dict[str, object]) -> tuple[str, dict[str, object]]:
        return report_previews.page_sample("http://api", "t", page, deadline=1)

    records[:] = [[None], [""], ["Acme"], ["Globex"]]
    assert sample(entry) == ("customers", {"customer": ["Acme"]})
    # Only a dataset the page reads itself is asked, never the other that
    # holds the dimension.
    assert asked == [(["orders"], "o.customer", 5)]
    records[:] = [[True]]
    assert sample(entry)[1] == {"customer": ["true"]}
    # One the preview's address has no room for is passed over.
    records[:] = [["\u00e6" * 200], ["\u00c6ble"]]
    assert sample(entry)[1] == {"customer": ["\u00c6ble"]}
    # Several share that room.
    records[:] = [['"' * 100], ["Acme"]]
    one = {"name": "a", "dimension": "o.customer", "datasets": ["orders"]}
    assert sample(entry)[1] == {"customer": ['"' * 100]}
    assert sample({**entry, "needed_filters": [one, {**one, "name": "b"}]})[1] == {
        "a": ["Acme"],
        "b": ["Acme"],
    }
    records[:] = [[None]]
    with pytest.raises(ValueError, match="preview_filter_empty"):
        sample(entry)
    # A role that sees the values masked gets no picture: the api refuses a
    # filter on a masked field.
    records[:] = [["h_0123456789abcdef"]]
    masked[:] = [{"field": "value", "tag": "pii", "mask": "sha256"}]
    with pytest.raises(ValueError, match="preview_filter_empty"):
        sample(entry)
    assert sample({**entry, "needed_filters": []}) == ("customers", {})


def test_template_funnel_renders_through_the_preview_renderer(
    preview_stack, image_render_child, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs.report_previews import decoded_png, token_for

    origin = str(preview_stack["origin"])
    root = Path(__file__).resolve().parents[4]
    png = image_render_child(
        origin,
        token_for(origin, origin, preview_stack["key"], "viewer"),
        "fixtures/ecommerce/site/funnel.html",
        "light",
        root / ".metrics_book/state/preview-assets",
        datasets=("ecommerce_site",),
    )
    decoded_png(png)
    (tmp_path / "funnel.png").write_bytes(png)


def test_custom_page_preview_admits_only_the_existing_constant_frame(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests("http://api", "test-token", tmp_path, kind="page")
    assert policy.allowed("GET", "/report-preview-frame")
    for path in ("/report-frame", "/report-preview", "/api/v1/actions/add_note"):
        assert not policy.allowed("GET", path)
        assert not policy.allowed("POST", path)


@pytest.mark.parametrize(
    "payload", [b"", b"null", b"[]", b'{"code":[]}', b'{"code":"unknown"}']
)
def test_batch_frame_refuses_invalid_child_results(
    payload: bytes, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs.report_previews import frame_result

    with pytest.raises(ValueError, match="preview_render_failed"):
        frame_result(payload, "synthetic-token", "http://api", tmp_path)


def test_batch_frames_decode_each_png_and_redact_blocked_tokens(tmp_path: Path) -> None:
    import io

    from PIL import Image

    from metrics_book_runner.jobs.report_previews import (
        BlockedRequestError,
        frame_result,
    )

    (tmp_path / "lock.json").write_text("[]")
    output = io.BytesIO()
    Image.new("RGB", (1280, 800), "white").save(output, format="PNG")
    png = output.getvalue()
    assert frame_result(png, "synthetic-token", "http://api", tmp_path) == png
    with pytest.raises(ValueError, match="preview_png_trailing_bytes"):
        frame_result(png + b"trailing", "synthetic-token", "http://api", tmp_path)
    refused = frame_result(
        json.dumps({"blocked_url": "https://blocked.invalid/synthetic-token"}).encode(),
        "synthetic-token",
        "http://api",
        tmp_path,
    )
    assert isinstance(refused, BlockedRequestError)
    assert refused.url == "https://blocked.invalid/[redacted]"
    assert "synthetic-token" not in str(refused)


def test_image_renderer_blocked_answer_is_digested_on_the_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import hashlib
    import shutil

    from jobs import preview_support

    # The image's /opt/preview-assets is absent on the host; its lock is not.
    shutil.copyfile(
        preview_support.ROOT / "stack/runner/preview_assets.lock.json",
        tmp_path / "lock.json",
    )
    monkeypatch.setattr(preview_support, "HOST_ASSETS", tmp_path)
    served, api = "http://host.docker.internal:42631", "http://127.0.0.1:42631"
    refused = preview_support.blocked_request(
        served + "/api/v1/records/orders?id=1", served, api, Path("/opt/preview-assets")
    )
    assert refused.url == api + "/api/v1/records/orders?id=1"
    digest = hashlib.sha256(b"/api/v1/records/orders?id=1").hexdigest()
    assert str(refused) == f"preview_request_blocked: {api}/sha256:{digest}"


@pytest.mark.parametrize("output_format", ["pdf", "pptx"])
def test_single_export_result_preserves_binary_format_validation(
    tmp_path: Path, output_format: str
) -> None:
    import io
    import zipfile

    from metrics_book_runner.jobs.report_previews import frame_result

    if output_format == "pdf":
        output = b"%PDF-1.7\n%%EOF\n"
        invalid = b"%PDF-1.7\ntruncated"
    else:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("[Content_Types].xml", "types")
            archive.writestr("ppt/presentation.xml", "presentation")
        output = buffer.getvalue()
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            archive.writestr("[Content_Types].xml", "types")
        invalid = buffer.getvalue()
    assert (
        frame_result(output, "synthetic-token", "http://api", tmp_path, output_format)
        == output
    )
    with pytest.raises(ValueError, match="preview_render_failed"):
        frame_result(invalid, "synthetic-token", "http://api", tmp_path, output_format)
    with pytest.raises(ValueError, match="preview_render_failed"):
        frame_result(output, "synthetic-token", "http://api", tmp_path)


def test_a_block_picture_keeps_its_own_size_within_bounds(tmp_path: Path) -> None:
    import io

    from PIL import Image

    from metrics_book_runner.jobs.report_previews import (
        BLOCK_PNG_MAX_SIZE,
        checked_output,
        frame_result,
    )

    def png(size: tuple[int, int]) -> bytes:
        buffer = io.BytesIO()
        Image.new("RGB", size, (255, 0, 0)).save(buffer, format="PNG")
        return buffer.getvalue()

    block = png((600, 240))
    assert frame_result(block, "token", "http://api", tmp_path, "png", "0.1") == block
    # A stored preview is the window's 1280 by 800, whatever a block measures.
    with pytest.raises(ValueError, match="preview_png_dimensions"):
        frame_result(block, "token", "http://api", tmp_path, "png")
    # The limit itself passes, and one pixel past it on either side does not.
    widest, tallest = BLOCK_PNG_MAX_SIZE
    for size in ((widest, 1), (1, tallest)):
        checked_output(png(size), "png", block="0.1")
    for size in ((widest + 1, 1), (1, tallest + 1)):
        with pytest.raises(ValueError, match="preview_png_dimensions"):
            checked_output(png(size), "png", block="0.1")
    with pytest.raises(ValueError, match="preview_png_trailing_bytes"):
        checked_output(block + b"x", "png", block="0.1")


@pytest.mark.parametrize(
    ("block", "width", "window_width"),
    [
        ("0.1", None, 1280),
        (None, 900, None),
        (None, None, 1280),
        ("0.1", 159, 1280),
        ("0.1", 2001, 1280),
        ("0.1", True, 1280),
        ("0.1", 343.5, 1280),
        ("0.1", 343, None),
        ("0.1", 343, 319),
        ("0.1", 343, 4001),
        ("0.1", 343, True),
    ],
)
def test_a_block_picture_needs_a_block_a_width_and_a_window_in_range(
    block: str | None, width: int | None, window_width: int | None, tmp_path: Path
) -> None:
    from metrics_book_runner.jobs.report_previews import render

    with pytest.raises(ValueError, match="preview_render_failed"):
        render(
            "http://api",
            "token",
            "sales/overview",
            "light",
            tmp_path,
            (),
            "page",
            "png",
            block=block,
            width=width,
            window_width=window_width,
        )


def test_offscreen_drawings_restore_scroll_after_paint_and_timeout() -> None:
    from playwright.sync_api import TimeoutError as BrowserTimeout
    from playwright.sync_api import sync_playwright

    from metrics_book_runner.jobs.report_previews import expose_page_drawings

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        try:
            for complete in (True, False):
                page = browser.new_page(viewport={"width": 640, "height": 480})
                page.set_content(
                    '<body style="height:3000px"><div id="drawings" '
                    'style="margin-top:800px;height:250px;overflow:auto"></div></body>'
                )
                page.evaluate(
                    """complete => {
                      window.painted = [];
                      const host = document.querySelector("#drawings");
                      const frames = [];
                      addEventListener("message", event => {
                        const id = frames.findIndex(
                          f => f.contentWindow === event.source
                        );
                        if (id < 0 || event.data !== "painted") return;
                        window.painted.push(id);
                        if (id === 0 || complete)
                          frames[id].dataset.customSettled = "passed";
                        if (frames.every(f => f.dataset.customSettled === "passed"))
                          document.body.dataset.pageSettled = "passed";
                      });
                      for (let i=0; i<2; i++) {
                        const frame = document.createElement("iframe");
                        frame.style.cssText =
                          "display:block;margin-top:650px;height:100px";
                        frame.dataset.customSettled = "pending";
                        frame.sandbox = "allow-scripts";
                        frame.srcdoc = "<script>onload=()=>{" +
                          "const raf = requestAnimationFrame; " +
                          "raf(()=>raf(()=>parent.postMessage('painted','*')))" +
                          "}</script>";
                        frames.push(frame);
                        host.append(frame);
                      }
                      window.scrollTo(0, 27);
                      host.scrollTop = 38;
                    }""",
                    complete,
                )
                scroll = "() => [scrollY, document.querySelector('body>div').scrollTop]"
                assert page.evaluate(scroll) == [27, 38]
                with (
                    contextlib.nullcontext()
                    if complete
                    else pytest.raises(BrowserTimeout),
                    expose_page_drawings(page),
                ):
                    page.locator('body[data-page-settled="passed"]').wait_for(
                        timeout=3000
                    )
                assert page.evaluate("window.painted") == [0, 1]
                assert page.evaluate(scroll) == [27, 38]
                page.close()
        finally:
            browser.close()


def test_batch_child_reuses_browser_and_isolates_contexts(tmp_path: Path) -> None:
    import sys
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from urllib.parse import parse_qs, urlsplit

    from playwright.sync_api import Browser, BrowserContext, BrowserType

    from metrics_book_runner.jobs.report_previews import frame_result, render_targets

    (tmp_path / "lock.json").write_text("[]")
    observations: list[str] = []
    lifecycle: list[str] = []
    watched = {
        BrowserType.launch.__code__: "launch",
        Browser.new_context.__code__: "context",
        BrowserContext.close.__code__: "close",
    }

    def observe(frame, event, argument):
        if event == "call" and frame.f_code in watched:
            lifecycle.append(watched[frame.f_code])

    class Host(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def do_GET(self) -> None:
            path = parse_qs(urlsplit(self.path).query)["path"][0]
            observations.append(path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(
                (
                    '<body><script>const clean=!localStorage.getItem("previous") '
                    '&& !sessionStorage.getItem("previous") && !document.cookie;'
                    'localStorage.setItem("previous","yes");'
                    'sessionStorage.setItem("previous","yes");document.cookie="previous=yes";'
                    'document.body.dataset.pageSettled=clean?"passed":"failed";'
                    + ('throw new Error("page failure");' if path == "failed" else "")
                    + "</script></body>"
                ).encode()
            )

    server = ThreadingHTTPServer(("127.0.0.1", 0), Host)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    previous_profile = sys.getprofile()
    try:
        sys.setprofile(observe)
        with contextlib.closing(
            render_targets(
                f"http://127.0.0.1:{server.server_port}",
                "synthetic-token",
                [
                    {"path": path, "theme": "light", "datasets": [], "kind": "page"}
                    for path in ("first", "failed", "last", "again")
                ],
                tmp_path,
            )
        ) as results:
            answers = [
                frame_result(
                    result,
                    "synthetic-token",
                    f"http://127.0.0.1:{server.server_port}",
                    tmp_path,
                )
                for result in results
            ]
        assert len(answers) == 4
        assert isinstance(answers[0], bytes)
        assert str(answers[1]) == "preview_script_failed"
        assert all(isinstance(answer, bytes) for answer in answers[2:])
        assert observations == ["first", "failed", "last", "again"]
        assert lifecycle == ["launch"] + ["context", "close"] * 4
    finally:
        sys.setprofile(previous_profile)
        server.shutdown()
        thread.join()
        server.server_close()


def test_role_batch_keeps_rendering_after_a_failed_target(
    preview_stack, image_render_child
) -> None:
    from metrics_book_runner.jobs.report_previews import render_batch_child, token_for

    origin = str(preview_stack["origin"])
    token = token_for(origin, origin, preview_stack["key"], "viewer")
    allowed = ["ecommerce_customers", "ecommerce_profit", "ecommerce_sales"]
    targets = [
        {
            "path": "management/overview",
            "theme": theme,
            "kind": "page",
            "datasets": datasets,
            "alert_rules": ["net_sales_down"],
        }
        for theme, datasets in (
            ("light", allowed),
            ("dark", []),
            ("dark", allowed),
            ("light", allowed),
        )
    ]
    with contextlib.closing(
        render_batch_child(
            origin,
            token,
            targets,
            Path("/opt/preview-assets"),
            timeout_seconds=180,
        )
    ) as results:
        answers = list(results)
    assert len(answers) == 4
    assert isinstance(answers[0], bytes)
    assert str(answers[1]) == "preview_dataset_undeclared"
    assert all(isinstance(answer, bytes) for answer in answers[2:])


@pytest.mark.parametrize("size", [0, 5 * 1024 * 1024 + 1025, 2**32 - 1])
def test_batch_frame_rejects_lengths_before_reading_payload(size: int) -> None:
    from metrics_book_runner.jobs.report_previews import frame_length

    with pytest.raises(
        ValueError, match=r"preview_render_failed|preview_output_too_large"
    ):
        frame_length(size.to_bytes(4, "big"))


def test_batch_frame_limit_applies_to_each_result() -> None:
    from metrics_book_runner.jobs.report_previews import OUTPUT_MAX_BYTES, frame_length

    for size in (1, OUTPUT_MAX_BYTES, OUTPUT_MAX_BYTES):
        assert frame_length(size.to_bytes(4, "big")) == size


def test_empty_role_batch_starts_no_renderer(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import render_batch_child

    assert (
        list(
            render_batch_child(
                "http://api.invalid", "synthetic-token", [], tmp_path, timeout_seconds=0
            )
        )
        == []
    )


@pytest.mark.parametrize(
    "attack", ["entry_count", "directory_bytes", "false_count", "zip64"]
)
def test_powerpoint_refuses_unbounded_zip_index(attack: str) -> None:
    import io
    import struct
    import zipfile

    from metrics_book_runner.jobs.report_previews import checked_output

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("[Content_Types].xml", "types")
        archive.writestr("ppt/presentation.xml", "presentation")
        if attack in {"entry_count", "false_count"}:
            for index in range(4096):
                archive.writestr(f"part{index}", b"")
        elif attack == "directory_bytes":
            for index in range(17):
                archive.writestr(f"{index}" + "x" * 65530, b"")
    data = bytearray(buffer.getvalue())
    if attack == "false_count":
        struct.pack_into("<HH", data, len(data) - 14, 2, 2)
    elif attack == "zip64":
        struct.pack_into("<HH", data, len(data) - 14, 65535, 65535)
    with pytest.raises(
        ValueError, match=r"preview_output_too_large|preview_render_failed"
    ):
        checked_output(bytes(data), "pptx")


def test_powerpoint_refuses_zip64_end_record_with_ordinary_classic_counts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import io
    import struct
    import zipfile

    from metrics_book_runner.jobs.report_previews import checked_output

    buffer = io.BytesIO()
    monkeypatch.setattr(zipfile, "ZIP_FILECOUNT_LIMIT", 1)
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("[Content_Types].xml", "types")
        archive.writestr("ppt/presentation.xml", "presentation")
    data = bytearray(buffer.getvalue())
    assert data[-42:-38] == b"PK\x06\x07"
    struct.pack_into("<HH", data, len(data) - 14, 2, 2)
    with pytest.raises(ValueError, match="preview_render_failed"):
        checked_output(bytes(data), "pptx")


@pytest.mark.parametrize("metadata", ["unicode_name", "malformed"])
def test_powerpoint_refuses_unreviewed_member_metadata(metadata: str) -> None:
    import io
    import struct
    import zipfile
    import zlib

    from metrics_book_runner.jobs.report_previews import checked_output

    member = zipfile.ZipInfo("ppt/presentation.xml")
    replacement = b"renamed.xml"
    payload = (
        b"\x01" + struct.pack("<I", zlib.crc32(member.filename.encode())) + replacement
    )
    member.extra = (
        struct.pack("<HH", 0x7075, len(payload)) + payload
        if metadata == "unicode_name"
        else b"\x75\x70\xff\xff"
    )
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("[Content_Types].xml", "types")
        archive.writestr(member, "presentation")
    with pytest.raises(ValueError, match="preview_render_failed"):
        checked_output(buffer.getvalue(), "pptx")


def explain_route(url: str, status: int, answer: Any, calls: list[str]) -> Any:
    response = SimpleNamespace(
        status=status,
        headers={},
        json=lambda: answer,
        dispose=lambda: calls.append("dispose"),
    )
    return SimpleNamespace(
        request=SimpleNamespace(
            url="http://api" + url, method="GET", headers={}, post_data=None
        ),
        fetch=lambda **_: response,
        abort=lambda: calls.append("abort"),
        fulfill=lambda **_: calls.append("fulfill"),
    )


@pytest.mark.parametrize(
    ("answer", "status", "aborted"),
    [
        (
            {"dataset": "orders", "metric": "m", "lines": [{"visible": False}]},
            200,
            False,
        ),
        # A hidden entry that carries data is not hidden.
        (
            {
                "dataset": "orders",
                "metric": "m",
                "lines": [{"visible": False, "dataset": "costs", "value": "1"}],
            },
            200,
            True,
        ),
        (
            {
                "dataset": "orders",
                "metric": "m",
                "terms": [{"visible": False, "value": "1"}],
            },
            200,
            True,
        ),
        # A key outside the answer schema is refused.
        ({"dataset": "orders", "metric": "m", "extra": "x"}, 200, True),
        # Every 2xx answer is checked, not only 200.
        (
            {"dataset": "orders", "metric": "m", "lines": [{"dataset": "costs"}]},
            203,
            True,
        ),
        (
            {"dataset": "orders", "metric": "m", "lines": [{"dataset": "orders"}]},
            203,
            False,
        ),
    ],
)
def test_page_preview_refuses_an_explanation_answer_that_is_not_the_schema(
    tmp_path: Path, answer: dict[str, Any], status: int, aborted: bool
) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, ("orders",), kind="page"
    )
    calls: list[str] = []
    policy.handle(
        explain_route("/api/v1/metrics/orders/m/bridge", status, answer, calls)
    )
    assert (calls[-1] == "abort") is aborted
    assert (policy.last_failure == "preview_dataset_undeclared") is aborted


def test_page_preview_alerts_answer_is_checked_on_any_2xx(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import BrowserRequests

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, ("orders",), kind="page"
    )
    calls: list[str] = []
    answer = {"alerts": [{"metric": {"metric": "n", "dataset": "margins"}}]}
    policy.handle(explain_route("/api/v1/alerts?rules=a", 203, answer, calls))
    assert calls == ["dispose", "abort"]


def test_a_failed_page_plan_names_its_route_status_and_code(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import (
        BrowserRequests,
        PreviewFailureError,
        checked_cause,
        child_diagnostic,
        frame_result,
    )

    (tmp_path / "lock.json").write_text("[]")
    path = "guides/reading-a-metric-name"
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, kind="page", page=path
    )
    calls: list[str] = []
    plan = SimpleNamespace(
        status=404,
        body=lambda: b'{"error":"page_not_found","message":"guides/secret"}',
        dispose=lambda: calls.append("dispose"),
    )
    route = SimpleNamespace(
        request=SimpleNamespace(
            url=f"http://api/api/v1/pages/{path}/read",
            method="POST",
            headers={},
            post_data='{"filters":{}}',
        ),
        fetch=lambda **_: plan,
        abort=lambda: calls.append("abort"),
    )
    policy.handle(route)
    assert calls == ["dispose", "abort"]
    assert policy.last_failure == "preview_query_failed"
    error = policy.failure()
    assert checked_cause(error.cause) == (
        "POST /api/v1/pages/{path}/read plan 404 page_not_found"
    )
    # The cause crosses the child's pipe and reaches the worker unchanged.
    returned = frame_result(
        json.dumps(child_diagnostic(error)).encode(),
        "test-token",
        "http://api",
        tmp_path,
    )
    assert isinstance(returned, PreviewFailureError)
    assert str(returned) == "preview_query_failed"
    assert checked_cause(returned.cause) == checked_cause(error.cause)


@pytest.mark.parametrize(
    "cause",
    [
        "POST /api/v1/pages/{path}/read plan 404",
        {"route": "POST /api/v1/pages/guides/secret/read", "stage": "plan"},
        {"route": "POST /api/v1/pages/{path}/read", "stage": "free text"},
        {"route": "POST /api/v1/pages/{path}/read", "stage": "plan", "status": 999},
        {"route": "POST /api/v1/pages/{path}/read", "stage": "plan", "status": True},
        {"route": "POST /api/v1/pages/{path}/read", "stage": "plan", "error": "x y"},
        {"route": "POST /api/v1/pages/{path}/read", "stage": "plan", "error": []},
        {"route": "POST /api/v1/query", "stage": "answer", "body": "row data"},
    ],
)
def test_a_cause_outside_the_allowlists_is_dropped(cause: Any, tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import (
        PreviewFailureError,
        checked_cause,
        frame_result,
    )

    assert checked_cause(cause) is None
    returned = frame_result(
        json.dumps({"code": "preview_query_failed", "cause": cause}).encode(),
        "test-token",
        "http://api",
        tmp_path,
    )
    assert not isinstance(returned, PreviewFailureError)
    assert isinstance(returned, ValueError)
    assert str(returned) == "preview_query_failed"


def test_a_cause_keeps_only_allowlisted_codes_and_routes(tmp_path: Path) -> None:
    from metrics_book_runner.jobs.report_previews import (
        BrowserRequests,
        checked_cause,
    )

    (tmp_path / "lock.json").write_text("[]")
    policy = BrowserRequests(
        "http://api", "test-token", tmp_path, kind="page", page="p"
    )
    # An API code outside the allowlist is left out; the status stays.
    policy.fail("preview_query_failed", "POST", "/api/v1/query", "answer", 400, "x")
    assert checked_cause(policy.cause) == "POST /api/v1/query answer 400"
    # A route outside the allowlist sets the failure but names no cause.
    policy.fail("preview_dataset_undeclared", "GET", "/api/v1/datasets/secret")
    assert policy.last_failure == "preview_dataset_undeclared"
    assert policy.cause is None


def test_a_block_still_loading_crosses_the_pipe_named_by_place_and_kind_only(
    tmp_path: Path,
) -> None:
    from metrics_book_runner.jobs.report_previews import (
        BlockNotDrawnError,
        child_diagnostic,
        frame_result,
    )

    def framed(message: object) -> Exception | bytes:
        return frame_result(
            json.dumps(message).encode(), "test-token", "http://api", tmp_path
        )

    sent = BlockNotDrawnError(["1.0 map", "page", "1.0 map", "2.3 custom"])
    returned = framed(child_diagnostic(sent))
    assert isinstance(returned, BlockNotDrawnError)
    assert str(returned) == "preview_block_not_drawn"
    assert returned.blocks == ("1.0 map", "page", "2.3 custom")
    # The child is untrusted: a name holding data or of any other shape is
    # named "unnamed_block", keeping a strict place, and a ninth block is left out;
    # the code alone still fails the render.
    hostile = framed(
        {
            "code": "preview_block_not_drawn",
            "blocks": [
                "customer@example.com map",
                "1.0 Map",
                "1.0 map extra",
                "\u0663.\u0663 map",
                1,
                *(f"{index}.0 map" for index in range(10)),
            ],
        }
    )
    assert isinstance(hostile, BlockNotDrawnError)
    assert hostile.blocks == (
        "unnamed_block",
        "1.0 unnamed_block",
        *(f"{index}.0 map" for index in range(6)),
    )
    for blocks in ("1.0 map", None, {"1.0": "map"}):
        dropped = framed({"code": "preview_block_not_drawn", "blocks": blocks})
        assert isinstance(dropped, BlockNotDrawnError)
        assert dropped.blocks == ("unnamed_block",)


class LoadingPage:
    """A page whose loading query answers as given, recording its bound."""

    def __init__(self, answer: object) -> None:
        self.answer = answer
        self.timeouts: list[float] = []

    def wait_for_function(self, script: str, *, arg: object, timeout: float) -> Any:
        self.timeouts.append(timeout)
        if isinstance(self.answer, BaseException):
            raise self.answer
        answer = self.answer
        return SimpleNamespace(json_value=lambda: answer, dispose=lambda: None)


@pytest.mark.parametrize(
    "name",
    [
        "1000.0 map",
        "1.1000 map",
        "1.0 Sales_funnel",
        "1.0 9lives",
        "1.0 " + "a" * 65,
        "1.0 sales_funnel",
        "Sales",
    ],
)
def test_an_export_fails_when_its_only_loading_block_has_a_refused_name(
    name: str,
) -> None:
    from metrics_book_runner.jobs.report_previews import (
        BlockNotDrawnError,
        refuse_loading,
    )

    # The count decides, not the names kept, so a name the detail refuses
    # still fails the export, named "unnamed_block" with its place when that is strict.
    page = LoadingPage({"count": 1, "names": [name]})
    with pytest.raises(BlockNotDrawnError) as raised:
        refuse_loading(page, 5000)  # type: ignore[arg-type]
    assert raised.value.blocks in {("unnamed_block",), ("1.0 unnamed_block",)}
    assert page.timeouts == [5000]


@pytest.mark.parametrize(
    "answer",
    [
        {"count": 3, "names": []},
        {"count": 2},
        {"count": "0", "names": []},
        {"count": -1, "names": []},
        {"count": True, "names": []},
        None,
        [],
    ],
)
def test_a_loading_count_of_any_other_shape_fails_the_export(answer: object) -> None:
    from metrics_book_runner.jobs.report_previews import (
        BlockNotDrawnError,
        refuse_loading,
    )

    with pytest.raises(BlockNotDrawnError):
        refuse_loading(LoadingPage(answer), 5000)  # type: ignore[arg-type]


def test_a_page_with_no_rendered_loading_state_prints() -> None:
    from metrics_book_runner.jobs.report_previews import refuse_loading

    # The page script counts only rendered loading states: a hidden one
    # would not print, so the count it answers is 0.
    refuse_loading(LoadingPage({"count": 0, "names": []}), 5000)  # type: ignore[arg-type]


def test_a_page_too_busy_to_answer_never_counts_as_drawn() -> None:
    from playwright.sync_api import TimeoutError as BrowserTimeout

    from metrics_book_runner.jobs.report_previews import (
        LOADING_SCRIPT,
        refuse_loading,
    )

    # The query is bounded, and its timeout reaches the render's failure
    # path rather than a count of none.
    page = LoadingPage(BrowserTimeout("busy"))
    with pytest.raises(BrowserTimeout):
        refuse_loading(page, 1234)  # type: ignore[arg-type]
    assert page.timeouts == [1234]
    assert "checkVisibility" in LOADING_SCRIPT


def test_block_kinds_match_the_web_registry() -> None:
    import re

    from metrics_book_runner.jobs.report_previews import BLOCK_KINDS

    root = Path(__file__).resolve().parents[4]
    registry = (root / "apps/web/src/pages/blocks/registry.ts").read_text()
    body = registry.split("export const pageBlocks", 1)[1].split("});", 1)[0]
    kinds = set(re.findall(r"^\s+([a-z_]+)(?::|,)", body, re.MULTILINE))
    assert kinds
    assert kinds == BLOCK_KINDS


def test_the_fonts_wait_settles_on_a_page_whose_policy_allows_no_script() -> None:
    # A busy host still loads the sign-in page's fonts when the shooter starts
    # waiting for them. A string predicate then polls through eval, which the
    # page's policy refuses (#320); the wait must settle without it.
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from playwright.sync_api import sync_playwright

    from metrics_book_runner.jobs.report_previews import wait_for_fonts

    release = threading.Event()
    page_html = (
        b"<!doctype html><style>@font-face{font-family:Late;"
        b"src:url(/late.woff2) format('woff2')}"
        b"p{animation:late 0s .2s forwards}"
        b"@keyframes late{to{font-family:Late,serif}}</style><p>Sign in</p>"
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_: object) -> None:
            pass

        def do_GET(self) -> None:
            body = page_html
            if self.path == "/late.woff2":
                release.wait(30)
                body = b"wOF2"
            self.send_response(200)
            self.send_header(
                "content-security-policy",
                "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'",
            )
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch()
            try:
                page = browser.new_page()
                refused: list[str] = []
                page.on("console", lambda m: refused.append(m.text))
                page.goto(f"http://127.0.0.1:{server.server_port}/")
                page.wait_for_load_state("load")
                for _ in range(100):
                    if page.evaluate("document.fonts.status") == "loading":
                        break
                    page.wait_for_timeout(50)
                assert page.evaluate("document.fonts.status") == "loading"
                threading.Timer(0.5, release.set).start()
                wait_for_fonts(page, 10000)
                assert page.evaluate("document.fonts.status") == "loaded"
                assert not [line for line in refused if "script-src" in line]
            finally:
                browser.close()
    finally:
        release.set()
        server.shutdown()
