"""Hold the Ask pages to the code they describe, after the site build.

/ask/ is an overview with one row for each item page: /ask/mcp/, /ask/cli/,
/ask/api/, /ask/apps/, /ask/frontend/ and /ask/syncs/. Each item page names
its part in the eyebrow and leads with the quickstart and its docs page. What
each page quotes is read from the code here: the connector's tools and refusal
text, the CLI's options and refusal, the API's route count, the data app's
lines, the headless contract and the sync caps. While the core ships no sync
adapter, the pages say so; once it ships one, they must stop.
"""

import re
from html import unescape
from pathlib import Path

import pytest

SITE = Path(__file__).parents[2]
ROOT = SITE.parents[1]
DIST = SITE / "dist"
ITEMS = ["mcp", "cli", "api", "apps", "frontend", "syncs"]
OVERVIEW = (DIST / "ask/index.html").read_text()
PAGES = {item: (DIST / "ask" / item / "index.html").read_text() for item in ITEMS}
EYEBROWS = {
    "mcp": "MCP connector",
    "cli": "CLI",
    "api": "API",
    "apps": "Data apps",
    "frontend": "Own frontend",
    "syncs": "Syncs",
}
ADAPTERS = (ROOT / "apps/cli/src/metrics_book/project/sync_adapters.py").read_text()
NO_ADAPTER = bool(
    re.search(r"^ADAPTERS: tuple\[AdapterDescriptor, \.\.\.\] = \(\)$", ADAPTERS, re.M)
)


def text(html: str) -> str:
    html = re.sub(r"<(script|style)\b.*?</\1>", "", html, flags=re.S)
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def hero(html: str) -> str:
    return html.split('class="hero"')[1].split("</section>")[0]


def test_the_overview_links_every_item_page_once() -> None:
    rows = re.findall(r'data-item="(/ask/[a-z]+/)"', OVERVIEW)
    assert rows == [f"/ask/{item}/" for item in ITEMS]


@pytest.mark.parametrize("item", ITEMS)
def test_an_item_page_names_itself_and_leads_to_the_docs(item: str) -> None:
    top = hero(PAGES[item])
    assert re.search(
        r'<p class="eyebrow"[^>]*>\s*' + re.escape(EYEBROWS[item]) + r"\s*<", top
    )
    assert len(re.findall(r'class="btn btn-primary"', top)) == 1
    assert 'href="/docs/quickstart/"' in top
    docs = re.findall(r'href="(/docs/[^"]+)"', top)
    assert any(link != "/docs/quickstart/" for link in docs), docs
    assert len(re.findall(r"<details\b", PAGES[item].split('id="faq"')[1])) >= 4


def test_the_connector_shows_only_registered_tools() -> None:
    tools = ROOT / "apps/api/src/mcp/tools"
    registered = set(
        re.findall(
            r'registerTool\(\s*server,\s*context,\s*"(\w+)"',
            "".join(path.read_text() for path in tools.glob("*.ts")),
        )
    )
    assert {"search", "get_metric", "query", "get_goals"} <= registered
    page = PAGES["mcp"]
    rows = page.split('id="tools"')[1]
    shown = set(re.findall(r"<code[^>]*>([a-z_]+)</code>", rows))
    assert shown and shown <= registered, shown - registered
    for call in re.findall(r"<b[^>]*>([a-z_]+)</b> \{", page):
        assert call in registered, call


def test_refusals_quote_the_code() -> None:
    codes = (ROOT / "apps/api/src/services/codes.ts").read_text()
    for line in (
        "No dataset by that name is available to you.",
        "List the datasets you can use, then ask",
    ):
        assert line in codes, line
        for item in ("mcp", "api"):
            assert line in text(PAGES[item]), (item, line)
    cli = "".join(
        path.read_text() for path in (ROOT / "apps/cli/src/metrics_book").rglob("*.py")
    )
    for line in ("Supply exactly one AQL input.", "exactly one."):
        assert line in cli, line
        assert line in text(PAGES["cli"]), line


def test_the_cli_states_the_limits_the_code_has() -> None:
    query = (ROOT / "apps/cli/src/metrics_book/commands/query.py").read_text()
    assert "Rows: 1..50,000; API default 1,000." in query
    assert "Rows per page: 1..1,000; default 100." in query
    words = text(PAGES["cli"])
    assert "1 to 50,000 rows; 1,000 by default" in words
    assert "1 to 1,000 rows a page; 100 by default" in words


def test_the_connector_token_lasts_an_hour() -> None:
    oauth = (ROOT / "apps/api/src/auth/oauth.ts").read_text()
    assert "export const ACCESS_TOKEN_SECONDS = 60 * 60;" in oauth
    assert "one hour, bound to the connector" in text(PAGES["mcp"])


def test_the_api_counts_its_paths() -> None:
    spec = (ROOT / "apps/api/openapi.json").read_text()
    paths = re.findall(r'^    "(/api/v1/[^"]*)": \{', spec, re.M)
    assert f"describes {len(paths)} paths under /api/v1" in text(PAGES["api"])
    shown = r"<code[^>]*>(?:GET|POST) (/api/v1/[^<]+)</code>"
    for route in re.findall(shown, PAGES["api"]):
        assert route in paths, route


def test_the_data_app_quotes_its_report() -> None:
    reports = ROOT / "stack/testkit/fixtures/reports/ecommerce/executive"
    flash = (reports / "flash.html").read_text()
    meta = (reports / "_meta.yaml").read_text()
    page = unescape(PAGES["apps"])
    for line in (
        'const app = Anfra.createApp({ title: "Executive flash" });',
        'const netSalesByMonth = app.createQuery("netSalesByMonth", {',
        "period: dim_ecommerce_high_level__dates.calendar_date | month()",
        "value: total_net_sales_excl_vat,",
        "plan: plan_total_net_sales_excl_vat,",
    ):
        assert line in flash, line
        assert line in re.sub(r"<[^>]+>", "", page), line
    for line in ("name: Executive flash", "audience: [viewer]", "order: 1"):
        assert line in meta and line in page, line
    queries = re.findall(r'createQuery\("(\w+)", \{\s*dataset: "(\w+)"', flash)
    assert len(queries) == 10 and "The flash report's ten queries" in text(page)
    for name, dataset in queries:
        assert re.search(rf"<code[^>]*>{name}</code>", page), name
        assert dataset in page, dataset


def test_the_frontend_page_says_what_the_headless_code_does() -> None:
    page = PAGES["frontend"]
    words = text(page)
    spec = (ROOT / "apps/api/openapi.json").read_text()
    for route in re.findall(r"<code[^>]*>(?:GET|POST) (/api/v1/[^<]+)</code>", page):
        assert f'"{route}": {{' in spec, route
    for route in ("/api/v1/openapi.json", "/api/v1/brand.schema.json", "/api/v1/shell"):
        assert route in words, route
    # The sections and the refusal codes are the ones the schema and the CLI own.
    schema = (ROOT / "apps/cli/src/metrics_book/schemas/shell.schema.json").read_text()
    sections = [
        "home",
        "catalog",
        "search",
        "inbox",
        "goals",
        "saved",
        "questions",
        "reports",
        "pages",
        "book",
        "settings",
        "admin",
    ]
    for section in sections:
        assert f'"{section}"' in schema, section
        assert section in words, section
    codes = (ROOT / "apps/cli/src/metrics_book/output/codes.py").read_text()
    shown = re.findall(r"<code[^>]*>(shell\.[a-z_]+)</code>", page)
    assert len(shown) == 5
    for code in shown:
        assert f'"{code}"' in codes, code
    commands = (ROOT / "apps/cli/src/metrics_book/commands/shell.py").read_text()
    for command in ("ui", "sections", "links"):
        assert f'"{command}"' in commands or f"{command}_app" in commands, command
    engine = (ROOT / "apps/api/src/semantic/engine.ts").read_text()
    assert "ROW_CAP = { default: 1000, max: 50000 }" in engine
    assert "1,000 by default and 50,000 at most" in words


def test_the_frontend_page_claims_only_what_has_shipped() -> None:
    words = text(PAGES["frontend"]) + text(OVERVIEW)
    # Per-person sign-in for third-party apps is planned: the page may say it is
    # coming, never that it works. The npm packages are undecided: not named.
    assert "each person's own access is coming" in words
    assert "It is coming." in words
    for claim in (
        "npm",
        "@metrics-book/client",
        "@metrics-book/tokens",
        "access/apps.yml",
    ):
        assert claim not in words, claim
    # Examples use the reserved example domain, never a real one.
    hosts = set(re.findall(r"https://([a-z0-9.-]+)/", text(PAGES["frontend"])))
    assert hosts <= {"portal.example.com"}, hosts


def test_syncs_say_only_what_the_adapters_allow() -> None:
    sync = (ROOT / "apps/docs/src/content/docs/reference/cli/sync.md").read_text()
    assert "hard caps of\n512 KiB, 2,000 rows and 32 requests" in sync
    words = text(PAGES["syncs"])
    for cap in ("2,000", "512 KiB", "32"):
        assert cap in words, cap
    pages = [text(OVERVIEW), words]
    assert all("CRM" not in page for page in pages)
    if NO_ADAPTER:
        assert "The core ships no destination adapter yet" in words
        assert "No adapter ships yet." in text(OVERVIEW)
        codes = ROOT / "apps/cli/src/metrics_book/output/codes.py"
        assert '"sync.adapter_unregistered"' in codes.read_text()
        assert "sync.adapter_unregistered" in words
    else:
        # Once the core ships an adapter, the pages must stop saying it has none.
        for page in pages:
            assert "no destination adapter" not in page
            assert "No adapter ships yet" not in page


def test_the_sync_entry_is_the_demo_catalog_s() -> None:
    assets = ROOT / "apps/cli/src/metrics_book/assets"
    demo = (assets / "demo_sync_examples.yml").read_text()
    page = unescape(re.sub(r"<[^>]+>", "", PAGES["syncs"]))
    for line in (
        "- name: inventory_snapshots",
        "principal: sync_inventory_snapshots",
        "model: model.ecommerce_example.fct_ecommerce_high_level__variant_days",
        "primary_key: [variant_day_sk]",
        "secret_names: [DESTINATION__INVENTORY_SNAPSHOTS__TOKEN]",
    ):
        assert line in demo and line in page, line
    # No third-party tool is named as a sync's destination.
    for name in ("braze", "salesforce"):
        assert name not in page.lower()
