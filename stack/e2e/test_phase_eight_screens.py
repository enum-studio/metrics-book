"""Prove the person, browser and CLI flows on each disposable warehouse stack."""

import json
import os
import re
import select
import subprocess
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest
import yaml
from e2e_support import (
    CORE_ROOT,
    MB,
    SAMPLE_ENVIRONMENT,
    E2eStack,
    group_stack,
    run,
    shared_chain,
)
from playwright.sync_api import Browser, Page, Response, expect, sync_playwright

METRIC = "ecommerce_sales.total_net_sales_excl_vat"
REPORT = "fixtures/ecommerce/executive/flash.html"
MEMBER = "screens@metrics-book.test"
PNG = b"\x89PNG\r\n\x1a\n"


def test_template_bootstraps_dev_access_without_a_git_assignment(
    screens: E2eStack,
) -> None:
    assert not (screens.root / "access/assignments.yml").exists()
    preview = screens.root / ".metrics_book/state/dev/monitoring/report_preview.env"
    assert preview.stat().st_mode & 0o777 == 0o600
    with httpx.Client(
        base_url=screens.url, headers={"Origin": screens.url}, timeout=600
    ) as admin:
        signed = admin.post(
            "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
        )
        assert signed.status_code == 200
        assert admin.get("/api/v1/admin/people").status_code == 200
    logs = run([str(MB), "dev", "logs", "jobs"], cwd=screens.root)
    assert "Traceback" not in logs


def prepare(root: Path) -> None:
    from testkit.reports import install_reports

    install_reports(root)
    compose_file = root / "compose.yml"
    compose = yaml.safe_load(compose_file.read_text())
    compose["services"]["jobs"]["environment"].update(SAMPLE_ENVIRONMENT)
    compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))
    # Keep test alerts on this machine, without a real receiver: alertmanager
    # takes plain http only to host.docker.internal, where port 9 refuses.
    receiver = root / ".metrics_book/state/dev/receiver.env"
    receiver.parent.mkdir(parents=True, mode=0o700)
    receiver.write_text("ALERT_WEBHOOK_URL=http://host.docker.internal:9/\n")
    receiver.chmod(0o600)


@pytest.fixture(scope="module")
def screens(request: pytest.FixtureRequest) -> E2eStack:
    stack = group_stack(request)
    with httpx.Client(
        base_url=stack.url, headers={"Origin": stack.url}, timeout=600
    ) as admin:
        signed = admin.post(
            "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
        )
        assert signed.status_code == 200
        created = admin.post(
            "/api/v1/admin/access/changes",
            json={
                "kind": "create",
                "email": MEMBER,
                "provider": "dev",
                "roles": ["viewer", "marketing"],
                "attributes": {},
            },
        )
        assert created.status_code == 200
    # The renderer requires the worker identity; compose exec runs as root.
    chain = shared_chain(request, stack)
    assert (chain.status, chain.error) == ("passed", None)
    previews = [step for step in stack.steps(chain.id) if step["kind"] == "preview"]
    assert previews and all(s["status"] == "passed" for s in previews), "\n".join(
        f"{s['detail'].get('report')}:{s['detail'].get('code')}"
        for s in previews
        if s["status"] != "passed"
    )
    return stack


@pytest.fixture(scope="module")
def browser() -> Iterator[Browser]:
    expect.set_options(timeout=60_000)
    with sync_playwright() as playwright, playwright.chromium.launch() as browser:
        yield browser


@pytest.fixture
def cli_home() -> Iterator[Path]:
    with tempfile.TemporaryDirectory(prefix=f"mb_{CORE_ROOT.name}_cli_") as home:
        yield Path(home).resolve()


def sign_in(page: Page, email: str) -> None:
    page.goto("/sign-in")
    # A stack with no provider shows the plain development form alone.
    page.get_by_label("Email", exact=True).fill(email)
    page.get_by_role("button", name="Sign in", exact=True).click()
    # The app opens on the person's home.
    expect(page).to_have_url("/")


def login(page: Page, stack: E2eStack, home: Path) -> dict[str, str]:
    environment = {"HOME": str(home), "PATH": os.defpath, "MB_URL": stack.url}
    child = subprocess.Popen(
        [str(MB), "login", "--url", stack.url, "--json"],
        cwd=home,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert child.stderr is not None
        assert select.select([child.stderr], [], [], 30)[0], "No device challenge"
        code = child.stderr.readline().removeprefix("Code: ").strip()
        page.goto("/device")
        page.get_by_label("The code your terminal shows").fill(code)
        page.get_by_role("button", name="Continue", exact=True).click()
        expect(
            page.get_by_text("Anyone who sent you this code", exact=False)
        ).to_be_visible()
        page.get_by_role("button", name="Approve", exact=True).click()
        expect(
            page.get_by_role("heading", name="The command line is signed in")
        ).to_be_visible()
        output, error_output = child.communicate(timeout=30)
        assert child.returncode == 0, error_output
        result = json.loads(output)
        assert result["ok"] is True
        assert set(result["data"]["scope"].split()) == {
            "metrics:read",
            "offline_access",
        }
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=10)
    return environment


def cli(
    stack: E2eStack, environment: dict[str, str], *arguments: str
) -> dict[str, Any]:
    child = subprocess.run(
        [str(MB), *arguments, "--url", stack.url, "--json"],
        cwd=environment["HOME"],
        env=environment,
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )
    assert child.returncode == 0, child.stdout[-3000:] + child.stderr[-3000:]
    result: dict[str, Any] = json.loads(child.stdout)
    assert result["ok"] is True
    return result


def seven_days(page: Page) -> Response:
    page.goto("/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values")
    expect(page.get_by_role("heading", level=1)).to_have_text(
        "Total net sales excl VAT"
    )
    with page.expect_response(
        lambda reply: "/values?" in reply.url and "period=7d" in reply.url
    ) as changed:
        page.get_by_label("Date range", exact=True).select_option("7d")
    assert changed.value.status == 200
    assert changed.value.json()["period"] == "7d"
    return changed.value


def test_values_report_preview_and_operations(
    screens: E2eStack, browser: Browser
) -> None:
    with browser.new_context(base_url=screens.url) as context:
        context.set_default_timeout(60_000)
        page = context.new_page()
        sign_in(page, MEMBER)
        seven_days(page)
        expect(page).to_have_url(re.compile(r"period=7d"))
        expect(page.get_by_label("Date range", exact=True)).to_have_value("7d")
        expect(page.locator("[data-headline-value]")).to_have_text(re.compile(r"\S"))
        expect(page.locator("[data-values-chart] svg")).to_be_visible()
        expect(page.get_by_role("alert")).to_have_count(0)
        preview = context.request.get(f"/api/v1/reports/{REPORT}/preview?theme=light")
        assert preview.status == 200
        assert preview.headers["content-type"] == "image/png"
        assert preview.body().startswith(PNG)
        page.goto(f"/reports/{REPORT}")
        host = page.frame_locator('iframe[title="Report host"]')
        expect(host.locator('[data-report-settled="passed"]')).to_be_attached(
            timeout=120_000
        )
        expect(host.locator("iframe")).to_have_attribute("sandbox", "allow-scripts")
    with browser.new_context(base_url=screens.url) as context:
        context.set_default_timeout(60_000)
        page = context.new_page()
        sign_in(page, "dev@metrics-book.test")
        with page.expect_response(
            lambda reply: "/api/v1/ops/usage?" in reply.url
        ) as usage:
            page.goto("/admin/ops")
        assert usage.value.status == 200
        payload = usage.value.json()
        assert payload["range"] == "24h"
        assert any(
            point["value"] is not None
            for series in (*payload["cpu"], *payload["memory"])
            for point in series["points"]
        ) or any(
            point["value"] is not None
            for points in (
                payload["disk"]["used"],
                payload["queries"],
                payload["p95_ms"],
            )
            for point in points
        )
        expect(
            page.get_by_role("heading", name="Server load", exact=True)
        ).to_be_visible()
        expect(
            page.get_by_role("img", name=re.compile("over the last"))
            .locator("svg")
            .first
        ).to_be_visible()
        expect(page.get_by_role("alert")).to_have_count(0)


def test_device_cli_values_match_the_screen(
    screens: E2eStack, browser: Browser, cli_home: Path
) -> None:
    with browser.new_context(base_url=screens.url) as context:
        context.set_default_timeout(60_000)
        page = context.new_page()
        sign_in(page, MEMBER)
        changed = seven_days(page)
        shown = changed.json()
        environment = login(page, screens, cli_home)
    assert any(
        point["value"] is not None
        for series in shown["series"]
        for point in series["points"]
    )
    # The CLI asks what the screen asked: one option per query parameter.
    asked = [
        part
        for key, value in parse_qsl(urlsplit(changed.url).query)
        for part in (f"--{key}", value)
    ]
    answered = cli(screens, environment, "metric", "values", METRIC, *asked)["data"]
    # Each read stores its own result, so only the CSV link differs.
    assert {**answered, "csv_url": None} == {**shown, "csv_url": None}
    chart = cli_home / "values.png"
    cli(screens, environment, "metric", "values", METRIC, *asked, "--png", str(chart))
    assert chart.read_bytes().startswith(PNG)


def test_device_cli_preview_matches_the_screen(
    screens: E2eStack, browser: Browser, cli_home: Path
) -> None:
    with browser.new_context(base_url=screens.url) as context:
        context.set_default_timeout(60_000)
        page = context.new_page()
        sign_in(page, MEMBER)
        served = context.request.get(f"/api/v1/reports/{REPORT}/preview?theme=dark")
        assert served.status == 200
        role, image = served.headers["x-report-role"], served.body()
        environment = login(page, screens, cli_home)
    assert image.startswith(PNG)
    saved = cli_home / "flash-dark.png"
    preview = ("reports", "preview", REPORT, "--theme", "dark", "--out", str(saved))
    result = cli(screens, environment, *preview)
    assert result["role"] == role == "viewer"
    assert saved.read_bytes() == image


@pytest.mark.parametrize("theme", ["light", "dark"])
@pytest.mark.parametrize("width", [900, 343])
def test_device_cli_block_picture_has_its_width_theme_and_header(
    screens: E2eStack,
    browser: Browser,
    cli_home: Path,
    width: int,
    theme: str,
) -> None:
    """The sample shop's table of where sales grow and fall, as a picture.

    It is the block's own width at twice the scale, in the reader's theme, and
    holds what a reader needs to read it alone. The pictures are kept in
    MB_E2E_PICTURES when it names a folder, to be looked at."""
    from PIL import Image

    with browser.new_context(base_url=screens.url) as context:
        context.set_default_timeout(60_000)
        page = context.new_page()
        # The development admin reads every page of the sample shop.
        sign_in(page, "dev@metrics-book.test")
        read = context.request.get("/api/v1/pages/management/overview")
        if read.status != 200:
            shown = re.findall(
                r'"path":"([^"]+)"', context.request.get("/api/v1/shell").text()
            )
            pytest.fail(
                f"page read {read.status}; "
                f"project has pages: {(screens.root / 'pages').is_dir()}; "
                f"shell lists {len(shown)} pages: {' '.join(shown)}"
            )
        environment = login(page, screens, cli_home)
    saved = cli_home / f"table-{width}-{theme}.png"
    result = cli(
        screens,
        environment,
        "page",
        "export",
        "management/overview",
        "--png",
        "--block",
        "3.0",
        "--width",
        str(width),
        "--theme",
        theme,
        "--out",
        str(saved),
    )
    assert result["changed"] == [str(saved)]
    image = saved.read_bytes()
    assert image.startswith(PNG)
    with Image.open(saved) as picture:
        # Twice the block's own width, which fills its window.
        assert picture.width == 2 * width
        assert picture.height > 2 * 100
    kept = os.environ.get("MB_E2E_PICTURES")
    if kept:
        Path(kept).mkdir(parents=True, exist_ok=True)
        (Path(kept) / saved.name).write_bytes(image)


def test_team_home_matches_person_cli(
    screens: E2eStack, browser: Browser, cli_home: Path
) -> None:
    with browser.new_context(base_url=screens.url) as admin:
        admin.set_default_timeout(60_000)
        page = admin.new_page()
        sign_in(page, "dev@metrics-book.test")
        page.goto("/admin/curation?team=marketing")
        page.get_by_label("Heading", exact=True).fill("Our sample team")
        page.get_by_label("Item kind").select_option("metric")
        page.get_by_label("Target", exact=True).fill(METRIC)
        page.get_by_role("button", name="Add item", exact=True).click()
        page.get_by_role("button", name="Save", exact=True).click()
        # The shell keeps an empty command notice region, also a status.
        expect(page.get_by_role("status").filter(has_text="Saved")).to_be_visible()
    with browser.new_context(base_url=screens.url) as member:
        member.set_default_timeout(60_000)
        page = member.new_page()
        sign_in(page, MEMBER)
        expect(page.get_by_role("heading", name="Our sample team")).to_be_visible()
        home = member.request.get("/api/v1/me/home")
        assert home.status == 200
        (section,) = home.json()["sections"]
        assert section["role"] == "marketing"
        assert [item["target_name"] for item in section["items"]] == [METRIC]
        page.goto("/catalog")
        expect(page.get_by_role("heading", name="Our sample team")).to_have_count(0)
        catalog = member.request.get("/api/v1/catalog/tree").json()
        assert len(catalog["datasets"]) > 1
        expect(page.get_by_role("heading", name="Catalog", exact=True)).to_be_visible()
        for dataset in catalog["datasets"]:
            expect(
                page.locator(f'main a[href="/catalog/datasets/{dataset["name"]}"]')
            ).to_be_visible()
        environment = login(page, screens, cli_home)
        assert cli(screens, environment, "curation", "home")["data"] == home.json()


def test_service_curation_write_is_refused(screens: E2eStack) -> None:
    with httpx.Client(
        base_url=screens.url, headers={"Origin": screens.url}, timeout=600
    ) as admin:
        assert (
            admin.post(
                "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
            ).status_code
            == 200
        )
        issued = admin.post(
            "/api/v1/admin/service-accounts/e2e_connector/api-keys",
            json={"expires_in_days": 1},
        )
        assert issued.status_code == 201
        keys = "/api/v1/admin/service-accounts/e2e_connector/api-keys/"
        try:
            refused = httpx.post(
                screens.url + "/api/v1/curation/changes",
                headers={"Authorization": "Bearer " + issued.json()["key"]},
                json={"kind": "clear", "role": "viewer", "revision": "1"},
                timeout=600,
            )
        finally:
            # Later modules on the shared stack make keys for the same account.
            revoked = admin.delete(keys + issued.json()["id"])
        assert revoked.status_code == 200, revoked.text
        assert refused.status_code == 403
        assert refused.json()["error"] == "access.person_required"
