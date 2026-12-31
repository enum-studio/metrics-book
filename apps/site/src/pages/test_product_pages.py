"""Check the product pages and Pricing after the site build.

The pages are Build, Read, Ask, Govern and Plan with its Budgets and Notes, built by
`pnpm --filter @metrics-book/site build`. Every link leads somewhere real,
the repository stays unlinked while it is private, the header reaches every
product page, the files beside the screenshots exist in the sample project,
every line Build and Govern quote is in its file and on the page, and
Pricing sends enquiries to Enum Studio's contact page without an email
address.
"""

import re
from html import unescape
from pathlib import Path

import pytest
import yaml
from editions_support import last_pages

SITE = Path(__file__).parents[2]
ROOT = SITE.parents[1]
DIST = SITE / "dist"
SAMPLE = ROOT / "examples/ecommerce"
SALES = SAMPLE / "semantic/datasets/templates/ecommerce/ecommerce_sales.dataset.aml"
GOVERN = ("access", "audit", "masking", "server")
PAGES = {
    name: (DIST / path / "index.html").read_text()
    for name, path in [
        ("read", "read"),
        ("data-apps", "read/data-apps"),
        ("goals", "read/goals"),
        ("catalog", "read/catalog"),
        ("guides", "read/guides"),
        ("ask", "ask"),
        ("pricing", "pricing"),
        ("plan", "plan"),
        ("budgets", "plan/budgets"),
        ("notes", "plan/notes"),
    ]
}
BUILT = {
    "home": (DIST / "index.html").read_text(),
    "build": (DIST / "build/index.html").read_text(),
    "govern": (DIST / "govern/index.html").read_text(),
    **{
        f"govern/{item}": (DIST / "govern" / item / "index.html").read_text()
        for item in GOVERN
    },
    **PAGES,
}
SOURCE = (SITE / "src/links.ts").read_text()
[PUBLIC] = re.findall(r"export const REPOSITORY_PUBLIC = (true|false);", SOURCE)
CONTACT = "https://enumstudio.com/contact"


def text(html: str) -> str:
    html = re.sub(r"<(script|style)\b.*?</\1>", "", html, flags=re.S)
    return " ".join(unescape(re.sub(r"<[^>]+>", "", html)).split())


def section(html: str, anchor: str) -> str:
    """The element with this id: a section, or a card inside one."""
    rest = html.split(f'id="{anchor}"')[1]
    ends = [rest.find(tag) for tag in ("</article>", "</section>") if tag in rest]
    return rest[: min(ends)]


def header(html: str) -> str:
    return html.split('<header class="top"')[1].split("</header>")[0]


@pytest.mark.parametrize("name", PAGES)
def test_links_go_somewhere_real(name: str) -> None:
    html = PAGES[name]
    ids = re.findall(r'\bid="([^"]+)"', html)
    assert len(ids) == len(set(ids))
    for href in re.findall(r'href="([^"]+)"', html):
        if href.startswith("#"):
            assert href[1:] in ids, href
        elif href.startswith("/") and not href.startswith(("/docs/", "/_astro/")):
            page, _, anchor = href.partition("#")
            target = (
                DIST / page.lstrip("/") / "index.html"
                if page.endswith("/")
                else DIST / page.lstrip("/")
            )
            assert target.exists(), href
            if anchor:
                assert f'id="{anchor}"' in target.read_text(), href
    if PUBLIC == "false":
        assert "enum-studio/metrics-book" not in html
        assert "See the code on GitHub" not in html


@pytest.mark.parametrize("name", PAGES)
def test_the_closing_panel_says_nothing_stale(name: str) -> None:
    # Releases have shipped since 0.1, so no page may say the first is missing.
    words = text(PAGES[name])
    assert "Open to anyone, with no sign-in and nothing to install." in words
    assert "isn't out yet" not in words
    assert "pip install" not in words
    assert not re.search(r"sign up|log in", words, re.I)


@pytest.mark.parametrize("name", BUILT)
def test_the_header_reaches_every_product_page(name: str) -> None:
    top = header(BUILT[name])
    titles = dict(
        (label.strip(), href)
        for href, label in re.findall(
            r'<a class="title"[^>]*href="([^"]+)"[^>]*>([^<]+)</a>', top
        )
    )
    assert titles == {
        "Build": "/build/",
        "Read": "/read/",
        "Ask": "/ask/",
        "Govern": "/govern/",
        "Plan": "/plan/",
    }
    plain = re.findall(r'<a class="plain"[^>]*href="([^"]+)"[^>]*>([^<]+)</a>', top)
    assert [(href, label.strip()) for href, label in plain][:2] == [
        ("/pricing/", "Pricing"),
        ("/docs/", "Docs"),
    ]
    hrefs = re.findall(r'href="([^"]+)"', top)
    for item in ("data-apps", "goals", "catalog", "guides"):
        assert f"/read/{item}/" in hrefs
    # Each Ask item has a page of its own (test_ask_pages.py holds them).
    for item in ("mcp", "cli", "api", "frontend", "syncs"):
        assert f"/ask/{item}/" in hrefs
    for href in ("/plan/budgets/", "/plan/notes/"):
        assert href in hrefs
    # Cost and open source stay in Resources.
    assert "/docs/cost/" in hrefs and "/#oss" in hrefs


def test_the_front_page_buttons_lead_to_read_and_ask() -> None:
    for label, path in [
        ("See what your team reads", "/read/"),
        ("See every way to ask", "/ask/"),
    ]:
        hrefs = re.findall(
            rf'<a\b[^>]*href="([^"]+)"[^>]*>\s*{label}\s*</a>', BUILT["home"]
        )
        assert hrefs and set(hrefs) == {path}, label


def test_each_read_item_shows_its_file_beside_its_screenshot() -> None:
    for name, shot, file, sizes in [
        (
            "goals",
            "goals",
            "goals/2026.yml",
            ("1280.webp", "2560.avif", "phone-390.webp"),
        ),
        (
            "catalog",
            "catalog",
            "semantic/datasets/templates/ecommerce/ecommerce_sales.dataset.aml",
            ("1280.webp", "2560.avif", "phone-780.avif"),
        ),
        (
            "guides",
            "guide",
            "pages/guides/how-the-shop-makes-money.yml",
            ("1280.webp", "phone-390.webp"),
        ),
    ]:
        html = PAGES[name]
        assert f"{file}, shortened" in text(html), name
        assert (SAMPLE / file).exists(), file
        for size in sizes:
            assert f"/shots/{shot}-{size}" in html, (name, size)
            assert (SITE / "public/shots" / f"{shot}-{size}").exists(), (shot, size)
    for size in ("460.webp", "920.avif"):
        assert f"/shots/stepchart-{size}" in PAGES["data-apps"], size
    assert "blocks/step_chart.js" in text(PAGES["data-apps"])
    assert (SAMPLE / "blocks/step_chart.js").exists()
    # The overview leads to each item's own page.
    rows = re.findall(r'data-item="([^"]+)"', PAGES["read"])
    assert rows == [
        "/read/data-apps/",
        "/read/goals/",
        "/read/catalog/",
        "/read/guides/",
    ]
    alert = (SAMPLE / "alerts/net_sales_down.yml").read_text()
    assert 'when: { change: "-10%", against: prior_period }' in alert
    assert "notify: [owner]" in alert


def test_product_pages_follow_one_metric_and_answer_questions() -> None:
    eyebrows = {
        "read": "Read",
        "data-apps": "Data apps",
        "goals": "Goals",
        "catalog": "Metric catalog",
        "guides": "Guides",
        "ask": "Ask",
        "build": "Build",
        "plan": "Plan",
        "budgets": "Budgets",
        "notes": "Notes",
        "govern/access": "Access",
        "govern/audit": "Audit log",
        "govern/masking": "Masking",
        "govern/server": "Your server",
    }
    for name, eyebrow in eyebrows.items():
        html = BUILT[name]
        follow = re.findall(r'<p class="thread follow">(.*?)</p>', html, re.S)
        # An overview is its rows; it names the metric in a file it shows.
        if name in ("read", "plan"):
            assert "total_net_sales_excl_vat" in text(html), name
        else:
            assert follow and "total_net_sales_excl_vat" in text(follow[0]), name
        assert re.search(r'<p class="eyebrow"[^>]*>\s*' + eyebrow, html), name
        assert len(re.findall(r"<details\b", section(html, "faq"))) >= 4, name
        # One primary button per view: the hero has one.
        hero = html.split('class="hero"')[1].split("</section>")[0]
        assert len(re.findall(r'class="btn btn-primary"', hero)) == 1, name


def test_read_items_quote_the_project_and_the_code() -> None:
    """Each Read item shows only what ships: every quoted line is in its file
    and on the page, and the commands and tools it names exist."""
    pages = SAMPLE / "pages"
    quoted = {
        "data-apps": {
            SAMPLE / "shell.yml": [
                "- { name: period, kind: period, default: year_to_date }",
                "- { name: compare, kind: compare, default: prior_year }",
                "dimension: fct_orders_base__orders.channel",
            ],
            pages / "operations/orders.yml": [
                "rows: fct_orders_base__orders.order",
                "- record: order_note",
                "show: latest",
                "link: operations/[order]",
                "- add_order_note",
            ],
        },
        "goals": {
            SAMPLE / "goals/2026.yml": [
                "title: 2026 plan",
                "root: total_expected_contribution_profit_excl_vat",
                "guardrails: [return_rate_value, on_time_delivery_rate,"
                " complaint_rate]",
                "average_order_value_excl_vat: 89",
                "number_of_sessions: 0.10",
                "status: { at_risk: 0.98, off_track: 0.93 }",
            ],
            SAMPLE / "goals/2026/marketing.yml": [
                "title: 2026 marketing plan",
                "root: total_marketing_spend_excl_vat",
                "- number_of_new_customers",
            ],
        },
        "catalog": {
            SALES: [
                "@tag('owner:commercial')",
                "@tag('importance:critical')",
                "**Definition:** What customers paid for items, after sale prices,"
                " discounts and refunds.",
                "- [Checkout total](/catalog/metrics/ecommerce_sales/"
                "total_order_value_incl_vat): what customers paid at"
                " checkout, with shipping and VAT",
            ],
            SAMPLE / "terms/templates/ecommerce/attribution.md": [
                "name: Attribution",
                "aliases: [Marketing attribution, Channel attribution]",
                "group: marketing",
                "owner: data@example.com",
            ],
        },
        "guides": {
            pages / "guides/how-the-shop-makes-money.yml": [
                "kind: guide",
                "filters: []",
                "- bridge:",
                "- drivers:",
                "metric: total_net_sales_before_refunds_excl_vat",
                "- title: Read recent weeks with care",
            ],
            SAMPLE / "semantic/areas/sales.yml": [
                "label: Sales",
                "line: Revenue, orders and price cuts",
            ],
        },
    }
    for name, files in quoted.items():
        shown = squash(text(PAGES[name]))
        for path, lines in files.items():
            source = squash(path.read_text())
            for line in lines:
                assert squash(line) in source, (path, line)
                assert squash(line) in shown, (name, line)
    # The pace levels the Goals page states are the ones the plan sets.
    assert "Below 98% of pace" in text(PAGES["goals"])
    assert "below 93% it is off track" in text(PAGES["goals"])
    # The commands and tools the pages name exist with the options shown.
    commands = ROOT / "apps/cli/src/metrics_book/commands"
    goals = (commands / "goals.py").read_text()
    assert "Plan numbers are never spread over a breakdown." in goals
    api = ROOT / "apps/api/src/mcp/tools"
    for tool, file in [
        ("get_goals", "get-goals.ts"),
        ("get_page", "get-page.ts"),
        ("get_metric", "get-metric.ts"),
        ("search", "search.ts"),
        ("get_term", "get-term.ts"),
        ("trace_lineage", "trace-lineage.ts"),
    ]:
        assert f'"{tool}"' in (api / file).read_text(), tool
    reading = (ROOT / "apps/cli/src/metrics_book/reading_time.py").read_text()
    assert "BOOK_LIMIT_MINUTES = 11" in reading
    assert "over 11 minutes" in text(PAGES["guides"])


def test_the_data_apps_page_shows_the_jobs_the_sample_pages_state() -> None:
    cards = PAGES["data-apps"].split('id="jobs"')[1].split("</section>")[0]
    shown = re.findall(r"<dd[^>]*>(.*?)</dd>", cards, re.S)
    stated = []
    for name in ("operations/orders", "products/inventory", "operations/[order]"):
        about = yaml.safe_load((SAMPLE / f"pages/{name}.yml").read_text())["about"]
        stated += [about[0][key] for key in ("question", "decision", "action")]
    assert [text(line) for line in shown] == stated


def test_the_data_apps_page_quotes_an_html_app() -> None:
    reports = ROOT / "stack/testkit/fixtures/reports/ecommerce/executive"
    flash = (reports / "flash.html").read_text()
    shown = squash(text(section(PAGES["data-apps"], "html")))
    for line in (
        'const app = Anfra.createApp({ title: "Executive flash" });',
        'const netSalesByMonth = app.createQuery("netSalesByMonth", {',
        "period: dim_ecommerce_high_level__dates.calendar_date | month()",
        "value: total_net_sales_excl_vat,",
        "plan: plan_total_net_sales_excl_vat,",
    ):
        assert line in flash, line
        assert squash(line) in shown, line


def test_the_old_addresses_lead_to_data_apps() -> None:
    """Both old pages are gone, and nginx sends each to the new one for good."""
    conf = (SITE / "nginx.conf").read_text()
    [(pattern, target)] = re.findall(
        r"location ~ (\S*dashboards\S*) \{\s*return 301 (/[^$;]+)", conf
    )
    assert (DIST / target.strip("/") / "index.html").exists()
    for old in ("/read/dashboards", "/ask/apps"):
        assert re.fullmatch(pattern.strip("^$"), old + "/"), old
        assert re.fullmatch(pattern.strip("^$"), old), old
        assert not (DIST / old.strip("/")).exists(), old


def test_our_own_product_is_never_called_a_dashboard() -> None:
    """The word stays where the Data apps page compares the two, in its search
    description, and where the manifesto describes the tools people use today.
    The comparisons and the blog write about other tools' dashboards, so they
    are left out here, and so are the front page's cards for three posts."""
    allowed = {
        "read/data-apps/index.html": [
            text("<p" + section(PAGES["data-apps"], "dashboard")),
            "See how it differs from a dashboard.",
        ],
        "manifesto/index.html": ["draws the dashboards, and everyone else clicks"],
    }
    for place, page in last_pages().items():
        name = place.relative_to(DIST).as_posix()
        if name.startswith(("docs/", "compare/", "blog/")):
            continue
        html = re.sub(
            r'<section class="posts".*?</section>', "", page.read_text(), flags=re.S
        )
        said = re.findall(r'(?:content|alt|aria-label)="([^"]*)"', html)
        words = " ".join([text(html), *map(unescape, said)])
        for phrase in allowed.get(name, []):
            assert phrase in words, (name, phrase)
            words = words.replace(phrase, "")
        assert "dashboard" not in words.lower(), name


# The Ask item pages' limits and sync wording: test_ask_pages.py.


def test_pricing_is_free_and_sends_enquiries_to_the_contact_page() -> None:
    html = PAGES["pricing"]
    words = text(html)
    assert "Apache 2.0" in words
    assert (ROOT / "LICENSE").read_text().lstrip().startswith("Apache License")
    assert "no paid tier and no feature gates" in words
    contact = re.findall(
        rf'<a\b[^>]*href="{re.escape(CONTACT)}"[^>]*>\s*([^<]+?)\s*</a>', html
    )
    assert contact == ["Contact Enum Studio"]
    # Each package has a name, a price and one button; the cost is a link in
    # the bullet that names it, not a button.
    card = html.split('id="open-source"', 1)[1].split('id="implementation"', 1)[0]
    buttons = re.findall(r'<a\b[^>]*class="btn[^"]*"[^>]*href="([^"]+)"', card)
    assert buttons == ["/docs/quickstart/"]
    names = re.findall(r"<h2\b[^>]*>([^<]+)</h2>", html.split('class="plans"', 1)[1])
    assert names[:2] == ["Open Source", "Implementation"]
    assert "Everything in Open Source, plus:" in words
    assert re.findall(
        r'<li\b[^>]*>\s*<span\b[^>]*>[^<]*embeddings[^<]*<a\b[^>]*href="/docs/cost/"',
        card,
    )
    # No email address on the page, as text or as a link.
    assert "mailto:" not in html
    assert not re.search(r"[\w.+-]+@[\w-]+\.[\w.]+", words)
    cards = re.findall(r'class="panel plan"', html)
    assert len(cards) == 2


def squash(words: str) -> str:
    """Drop every space and line break, so a line rewrapped to fit a phone
    still matches the file it quotes."""
    return "".join(words.split())


def test_build_and_govern_files_quote_the_project() -> None:
    template = ROOT / "templates/ecommerce"
    quoted = {
        "build": {
            SAMPLE / "stack.yml": [
                "warehouse: type: duckdb",
                "- job: chain",
                'cron: "0 * * * *"',
                "max_wait_seconds: 600",
            ],
            template / "transform/models/base_packages/orders_base/marts/marts.yml": [
                "- name: fct_orders_base__order_lines",
                "contract: enforced: true",
                "- name: order_line_id",
                "data_tests: [unique, not_null]",
                "- relationships:",
                "- accepted_values:",
            ],
            template / "semantic/datasets/ecommerce_sales.dataset.aml": [
                "@tag('owner:commercial')",
                "metric total_net_sales_excl_vat {",
                "label: 'Total net sales excl VAT'",
                "**Definition:** What customers paid for items, after sale prices,"
                " discounts and refunds.",
                "definition: @aql fct_orders_base__order_lines"
                ".total_net_sales_excl_vat ;;",
            ],
        },
        "govern/access": {
            SAMPLE / "access/policies/dataset_readers.yaml": [
                "derivedRoles: name: dataset_readers definitions:",
                "- name: open_reader parentRoles: [viewer]",
                "R.attr.restricted == false",
                '- name: domain_reader parentRoles: ["*"]',
                'R.attr.domain + "_viewer" in P.roles',
            ],
            SAMPLE / "access/service_accounts.yml": [
                "- name: report_preview",
                "roles: [viewer]",
                "credential_kinds: [key_pair]",
                "max_key_age_days: 90",
            ],
        },
        "govern/masking": {
            template / "access/policy_tags.yml": [
                "pii: description: > Identifies or contacts a single person,",
                "examples: - email, phone,",
                "mask: sha256 aggregates: count_only",
            ],
        },
    }
    for name, files in quoted.items():
        shown = squash(text(BUILT[name]))
        for path, lines in files.items():
            source = squash(path.read_text())
            for line in lines:
                # The line is in the file, and the page shows it.
                assert squash(line) in source, (path, line)
                assert squash(line) in shown, (name, line)
        assert "/shots/" in BUILT[name]
    # Each hero shows its own capture of the demo, at every size the page asks for.
    for name, shot in (
        ("build", "tests"),
        ("govern", "access"),
        ("govern/access", "access"),
        ("govern/masking", "access"),
    ):
        hero = BUILT[name].split('class="hero"')[1].split("</section>")[0]
        for size in ("1280.webp", "2560.avif", "phone-390.webp", "phone-780.avif"):
            assert f"/shots/{shot}-{size}" in hero, (name, size)
            assert (SITE / "public/shots" / f"{shot}-{size}").exists(), (shot, size)


def test_plan_pages_quote_the_project_and_the_code() -> None:
    """Budgets and Notes show only what ships: each quoted line is in its file
    and on the page, and the routes, tool and options they name exist."""
    quoted = {
        "budgets": {
            SAMPLE / "records/budget.yml": [
                "total_net_sales_excl_vat,",
                "date: period",
                "grains: [month, quarter, year]",
                "total_net_sales_excl_vat: [country, channel]",
                "- { name: value, type: number, required: true, scale: 2 }",
                "- { name: comment, type: text, max: 280 }",
                "edit: owner",
                "owners_from: [budget]",
                "publish: true",
            ],
            SALES: [
                "@tag('owner:commercial')",
                "@tag('budget:finance')",
                "metric total_net_sales_excl_vat {",
            ],
        },
        "notes": {
            SAMPLE / "records/annotation.yml": [
                "metrics: any",
                "date: range",
                "fct_orders_base__orders.channel,",
                "fct_orders_base__orders.shipping_country_code,",
                "- { name: text, type: text, min: 1, max: 280, required: true }",
                "roles: [admin, sales_viewer]",
            ],
            SAMPLE / "alerts/net_sales_down.yml": [
                "metric: total_net_sales_excl_vat",
                'when: { change: "-10%", against: prior_period }',
                "follow_up: { records: metric_follow_up, assign: owner }",
            ],
            SAMPLE / "actions/close_metric_follow_up.yml": [
                "label: Explain and close follow-up",
                "target: { records: metric_follow_up, explanation: annotation }",
            ],
            SAMPLE / "pages/products/merchandising.yml": [
                "- title: Sales and pricing",
                "- trend:",
                "grain: month",
            ],
        },
    }
    for name, files in quoted.items():
        shown = squash(text(PAGES[name]))
        for path, lines in files.items():
            source = squash(path.read_text())
            for line in lines:
                assert squash(line) in source, (path, line)
                assert squash(line) in shown, (name, line)
    # The budget owners' tag and role are the ones the policy derives.
    owners = (SAMPLE / "access/policies/record_owners.yaml").read_text()
    assert "budget_owner" in owners
    # mb budgets set takes the command and CSV the page shows.
    budgets = (ROOT / "apps/cli/src/metrics_book/commands/budgets.py").read_text()
    assert "period,DK,SE,NO then 2027-01,120000,118000,90000" in budgets
    for option in ('"--by"', '"--file"', "dry_run: DryRunOption"):
        assert option in budgets, option
    words = text(PAGES["budgets"])
    assert "period,DK,SE,NO 2027-01,120000,118000,90000" in words
    assert "--by country --file budget.csv --dry-run" in words
    # Notes are read over MCP by my_metrics and from GET /api/v1/records/{type}.
    api = ROOT / "apps/api/src"
    assert '"my_metrics"' in (api / "mcp/tools/my-metrics.ts").read_text()
    assert '"/records/:type"' in (api / "rest/records.ts").read_text()
    notes = text(PAGES["notes"])
    assert "my_metrics" in notes and "/api/v1/records/annotation" in notes
    # Neither page claims a screen capture it does not have.
    for name in ("budgets", "notes"):
        hero = PAGES[name].split('class="hero"')[1].split("</section>")[0]
        assert "/shots/" not in hero, name
