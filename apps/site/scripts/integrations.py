"""Write the dlt half of src/data/integrations.json from the pinned dlt itself.

    uv run python apps/site/scripts/integrations.py

A person runs this by hand, with network, after every dlt upgrade:
src/pages/test_integrations.py fails until the file's dlt version matches the
pin. Nothing in the build or mb check runs it.

Sources and destinations come from the functions `dlt init --list-sources`
runs, in the dlt the workspace pins (apps/cli/pyproject.toml): dlt's core
sources, its verified sources and `dlt.destinations`. Those functions live in
dlt's private `dlt._workspace.cli._init_command`, so an upgrade breaks this
script there first; read that module's list functions again and follow them.

dlt itself clones dlt-hub/verified-sources at its newest commit. This script
clones it at VERIFIED_SOURCES_SHA instead, the last commit before the pinned
dlt was released, so the list matches that dlt; move the SHA with the pin.
The commit recorded in the file is read from that clone.

Each name and docs page comes from dlt's own docs at the pinned version's tag.
The category and the one line on each card are ours, in SOURCES and
DESTINATIONS below: when dlt adds an entry, the script stops and names it, so
nothing reaches the page unsorted. The file's "ours" block is written by hand
and kept as it is.
"""

import json
import os
import re
import subprocess
import tempfile
import tomllib
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
OUTPUT = ROOT / "apps/site/src/data/integrations.json"
DOCS_RAW = "https://raw.githubusercontent.com/dlt-hub/dlt/{tag}/docs/website/docs/dlt-ecosystem/{path}"
DOCS_PAGE = "https://dlthub.com/docs/dlt-ecosystem/{path}"
VERIFIED_SOURCES = "https://github.com/dlt-hub/verified-sources.git"
# dlt-hub/verified-sources' last commit before dlt 1.34.0 was released
# (2026-12-22): "feat(salesforce): download bulk result chunks ..." of 2026-11-23.
VERIFIED_SOURCES_SHA = "77333016a2037bc9a95d54942cdf46ed2a117133"
VERIFIED_TREE = "https://github.com/dlt-hub/verified-sources/tree/{sha}/sources/{name}"

# dlt's telemetry stays off while the script lists sources.
os.environ["RUNTIME__DLTHUB_TELEMETRY"] = "false"


@dataclass(frozen=True)
class Card:
    """Our category and line for one dlt entry; `docs` names its page when the
    page's file name differs from dlt's name, `name` stands in when dlt has no
    page or its title reads wrong on a card."""

    category: str
    line: str
    docs: str | None = None
    name: str | None = None


CORE = "APIs, databases and files"
MARKETING = "Marketing and analytics"
COMMERCE = "Commerce and payments"
SALES = "Sales and support"
WORK = "Work and collaboration"
PEOPLE = "People and hiring"
STREAMS = "Databases and streams"
CONTENT = "Content and the web"

SOURCES: dict[str, Card] = {
    "rest_api": Card(
        CORE, "Any REST API, described in a few lines of config.", "rest_api"
    ),
    "sql_database": Card(
        CORE, "Postgres, MySQL, SQL Server and 30 more, table by table.", "sql_database"
    ),
    "filesystem": Card(
        CORE, "CSV, Parquet and JSON files from S3, GCS, Azure or disk.", "filesystem"
    ),
    "facebook_ads": Card(MARKETING, "Campaigns, ad sets, ads and insights from Meta."),
    "google_ads": Card(MARKETING, "Campaigns, ad groups and spend from Google Ads."),
    "google_analytics": Card(
        MARKETING, "Reports and dimensions from Google Analytics 4."
    ),
    "bing_webmaster": Card(
        MARKETING,
        "Organic search traffic from Bing Webmaster Tools.",
        name="Bing Webmaster Tools",
    ),
    "matomo": Card(MARKETING, "Reports and raw visits from Matomo."),
    "shopify_dlt": Card(
        COMMERCE, "Orders, products and customers from Shopify.", "shopify"
    ),
    "stripe_analytics": Card(
        COMMERCE, "Customers, subscriptions and events from Stripe.", "stripe"
    ),
    "hubspot": Card(
        SALES, "Contacts, companies and deals from HubSpot.", name="HubSpot"
    ),
    "pipedrive": Card(SALES, "Deals, persons and activities from Pipedrive."),
    "salesforce": Card(SALES, "Salesforce objects through the Bulk API."),
    "freshdesk": Card(SALES, "Tickets, agents and companies from Freshdesk."),
    "zendesk": Card(SALES, "Tickets, chats and calls from Zendesk."),
    "servicenow": Card(SALES, "Incidents, requests and other tables from ServiceNow."),
    "airtable": Card(WORK, "Tables from Airtable bases."),
    "asana_dlt": Card(WORK, "Projects, tasks and teams from Asana.", "asana"),
    "google_sheets": Card(WORK, "Tabs and named ranges from Google Sheets."),
    "notion": Card(WORK, "Databases and pages from Notion."),
    "slack": Card(WORK, "Channels and message history from Slack."),
    "sharepoint": Card(WORK, "Lists and document library files from SharePoint."),
    "jira": Card(WORK, "Issues, users and projects from Jira."),
    "github": Card(WORK, "Issues, pull requests and reactions from GitHub."),
    "inbox": Card(WORK, "Messages and attachments from an email inbox over IMAP."),
    "personio": Card(PEOPLE, "Employees, absences and attendance from Personio."),
    "workable": Card(PEOPLE, "Candidates, jobs and events from Workable."),
    "mongodb": Card(STREAMS, "Collections from MongoDB, loaded incrementally."),
    "pg_replication": Card(STREAMS, "Postgres changes through logical replication."),
    "kafka": Card(STREAMS, "Messages from Kafka topics."),
    "kinesis": Card(STREAMS, "Records from Amazon Kinesis streams.", "amazon_kinesis"),
    "mux": Card(CONTENT, "Video views from Mux."),
    "strapi": Card(CONTENT, "Content types from Strapi."),
    "scraping": Card(CONTENT, "Pages crawled with Scrapy.", "scrapy"),
    "unstructured_data": Card(
        CONTENT,
        "Structured fields read out of documents and files.",
        name="Unstructured data",
    ),
    "chess": Card(CONTENT, "Player profiles and games from Chess.com."),
}

# dlt's own example source and its stand-in for tests are no integration.
SKIPPED_SOURCES = {"pokemon": "dlt's example source for writing a new one"}
SKIPPED_DESTINATIONS = {"dummy": "dlt's stand-in destination for tests"}

WAREHOUSES = "Warehouses and databases"
LAKES = "Lakes and files"
VECTORS = "Vector databases"
CODE = "Your own code"

DESTINATIONS: dict[str, Card] = {
    "postgres": Card(WAREHOUSES, "Postgres tables."),
    "duckdb": Card(WAREHOUSES, "A DuckDB database file."),
    "motherduck": Card(WAREHOUSES, "Hosted DuckDB and DuckLake on MotherDuck."),
    "bigquery": Card(WAREHOUSES, "Google BigQuery datasets."),
    "snowflake": Card(WAREHOUSES, "Snowflake tables."),
    "redshift": Card(WAREHOUSES, "Amazon Redshift tables."),
    "databricks": Card(WAREHOUSES, "Delta tables in Databricks."),
    "synapse": Card(WAREHOUSES, "Azure Synapse Analytics."),
    "fabric": Card(WAREHOUSES, "A Microsoft Fabric warehouse."),
    "mssql": Card(WAREHOUSES, "Microsoft SQL Server tables."),
    "clickhouse": Card(WAREHOUSES, "ClickHouse tables."),
    "dremio": Card(WAREHOUSES, "Dremio, over object storage."),
    "athena": Card(WAREHOUSES, "Amazon Athena tables over S3."),
    "sqlalchemy": Card(WAREHOUSES, "Any database with an SQLAlchemy dialect."),
    "filesystem": Card(
        LAKES, "Parquet, CSV, Delta or Iceberg files in a bucket or on disk."
    ),
    "ducklake": Card(LAKES, "A DuckLake catalog over files you own."),
    "qdrant": Card(VECTORS, "Qdrant collections with embeddings."),
    "weaviate": Card(VECTORS, "Weaviate classes with embeddings."),
    "lancedb": Card(VECTORS, "LanceDB tables with embeddings."),
    "lance": Card(VECTORS, "Lance datasets on disk or in a bucket."),
    "destination": Card(
        CODE,
        "A Python function that receives each batch, for reverse ETL.",
        name="Custom destination",
    ),
}


def pinned_dlt() -> str:
    pyproject = tomllib.loads((ROOT / "apps/cli/pyproject.toml").read_text())
    for requirement in pyproject["project"]["dependencies"]:
        found = re.fullmatch(r"dlt(\[[^\]]*\])?==(\S+)", requirement)
        if found:
            return found.group(2)
    raise SystemExit("apps/cli/pyproject.toml pins no dlt; this script reads that pin.")


def fetch(url: str) -> str | None:
    request = urllib.request.Request(url, headers={"User-Agent": "metricsbook-site"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body: bytes = response.read()
            return body.decode()
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise


def docs_title(tag: str, folder: str, page: str) -> tuple[str, str] | None:
    """The title in the front matter of dlt's docs page and the page's address,
    or None when dlt's docs have no such page at this tag."""
    for path in (f"{folder}/{page}.md", f"{folder}/{page}/index.md"):
        text = fetch(DOCS_RAW.format(tag=tag, path=path))
        if text is None:
            continue
        found = re.search(r"^title:\s*(.+)$", text, re.M)
        if found is None:
            raise SystemExit(f"dlt's docs page {path} at {tag} has no title.")
        return found.group(1).strip().strip("\"'"), DOCS_PAGE.format(
            path=f"{folder}/{page}"
        )
    return None


def entry(
    tag: str, folder: str, name: str, card: Card, fallback: str
) -> dict[str, str]:
    found = docs_title(tag, folder, card.docs or name)
    if found is None and card.name is None:
        raise SystemExit(
            f"dlt's docs at {tag} have no page for {name}; give its Card a name."
        )
    title, href = found if found else (card.name or name, fallback)
    return {
        "id": name,
        "name": card.name or title,
        "category": card.category,
        "line": card.line,
        "href": href,
    }


def missing(
    kind: str, listed: set[str], known: dict[str, Card], skipped: dict[str, str]
) -> None:
    new = sorted(listed - known.keys() - skipped.keys())
    if new:
        raise SystemExit(
            f"dlt lists {kind} with no category here: {', '.join(new)}. "
            f"Add each to {kind.upper()} in {Path(__file__).name} and run it again."
        )


def main() -> None:
    import dlt
    from dlt._workspace.cli import _init_command as init

    version = pinned_dlt()
    if dlt.__version__ != version:
        raise SystemExit(
            f"dlt {dlt.__version__} is installed and {version} pinned; run uv sync."
        )

    core = init._list_core_sources()
    with tempfile.TemporaryDirectory() as folder:
        clone = Path(folder) / "verified-sources"
        git = ("git", "-C", str(clone))
        subprocess.run(("git", "init", "-q", str(clone)), check=True)
        subprocess.run(
            (
                *git,
                "fetch",
                "-q",
                "--depth",
                "1",
                VERIFIED_SOURCES,
                VERIFIED_SOURCES_SHA,
            ),
            check=True,
        )
        subprocess.run((*git, "branch", "-q", "pinned", "FETCH_HEAD"), check=True)
        subprocess.run((*git, "checkout", "-q", "pinned"), check=True)
        sha = subprocess.run(
            (*git, "rev-parse", "HEAD"), check=True, capture_output=True, text=True
        ).stdout.strip()
        if sha != VERIFIED_SOURCES_SHA:
            raise SystemExit(f"The clone is at {sha}, not {VERIFIED_SOURCES_SHA}.")
        # dlt clones from the local copy, so it reads the pinned commit.
        storage = init._clone_and_get_verified_sources_storage(str(clone), "pinned")
        verified = init._list_verified_sources(storage)
    destinations = set(init._list_core_destinations())

    # A verified source dlt has since moved into its core is listed once, as core.
    verified_only = {
        name: config for name, config in verified.items() if name not in core
    }
    left_out = [
        {
            "id": name,
            "reason": f"needs {config.requirements.dlt_requirement_base}",
        }
        for name, config in sorted(verified_only.items())
        if not config.requirements.is_installed_dlt_compatible()
    ]
    usable = {
        name
        for name, config in verified_only.items()
        if config.requirements.is_installed_dlt_compatible()
    }
    left_out += [
        {"id": name, "reason": reason}
        for name, reason in SKIPPED_SOURCES.items()
        if name in usable
    ]
    left_out += [
        {"id": name, "reason": reason}
        for name, reason in SKIPPED_DESTINATIONS.items()
        if name in destinations
    ]

    missing("sources", set(core) | set(verified_only), SOURCES, SKIPPED_SOURCES)
    missing("destinations", destinations, DESTINATIONS, SKIPPED_DESTINATIONS)

    tag = version
    sources = [
        {**entry(tag, "verified-sources", name, SOURCES[name], ""), "kind": "core"}
        for name in sorted(core)
    ] + [
        {
            **entry(
                tag,
                "verified-sources",
                name,
                SOURCES[name],
                VERIFIED_TREE.format(sha=sha, name=name),
            ),
            "kind": "verified",
        }
        for name in sorted(usable - SKIPPED_SOURCES.keys())
    ]
    written = [
        entry(tag, "destinations", name, DESTINATIONS[name], "")
        for name in sorted(destinations - SKIPPED_DESTINATIONS.keys())
    ]
    order = {
        category: index
        for index, category in enumerate(
            dict.fromkeys(card.category for card in SOURCES.values())
        )
    }
    sources.sort(key=lambda source: (order[source["category"]], source["name"].lower()))
    destination_order = {
        category: index
        for index, category in enumerate(
            dict.fromkeys(card.category for card in DESTINATIONS.values())
        )
    }
    written.sort(
        key=lambda item: (destination_order[item["category"]], item["name"].lower())
    )

    current = json.loads(OUTPUT.read_text()) if OUTPUT.exists() else {}
    data = {
        "dlt": {
            "version": version,
            "read": datetime.now(UTC).date().isoformat(),
            "source": f"https://github.com/dlt-hub/dlt/tree/{tag}",
            "verified_sources": f"https://github.com/dlt-hub/verified-sources/tree/{sha}",
            "docs": DOCS_PAGE.format(path="verified-sources/"),
            "sources": sources,
            "destinations": written,
            "left_out": left_out,
        },
        "ours": current.get("ours", {}),
    }
    OUTPUT.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    print(
        json.dumps(
            {
                "dlt": version,
                "sources": len(sources),
                "destinations": len(written),
                "left_out": left_out,
            }
        )
    )


if __name__ == "__main__":
    main()
