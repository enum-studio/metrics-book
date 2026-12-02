"""mb help <topic>, copied from gh help: guidance that is not a command."""

import json
import re
from pathlib import Path

from typer.main import get_command
from typer.testing import CliRunner

from metrics_book import help_topics
from metrics_book.cli import app

GALLERY = "https://anfra.ai/interaction-patterns/interaction-gallery.html"
REPORTS = "stack/testkit/fixtures/reports/ecommerce"


def run(*arguments: str) -> tuple[int, str]:
    result = CliRunner().invoke(app, ["help", *arguments])
    return result.exit_code, result.stdout


def test_mb_help_lists_every_topic_file() -> None:
    exit_code, out = run()
    listed = json.loads(run("--json")[1])["topics"]
    files = Path(help_topics.__file__).parent.glob("*.md")

    assert exit_code == 0
    assert "reports" in out
    assert {each["topic"] for each in listed} == {path.stem for path in files}
    assert all(each["title"] for each in listed)
    assert all(each["topic"] in out for each in listed)


def test_ops_topic_is_discoverable_and_lists_registered_leaves() -> None:
    discovery_code, discovery = run("--json")
    topics = json.loads(discovery)["topics"]
    ops = get_command(app).commands["ops"]
    leaves = set(ops.commands)

    assert discovery_code == 0
    assert "ops" in {each["topic"] for each in topics}
    assert leaves
    exit_code, out = run("ops", "--json")
    assert exit_code == 0
    body = json.loads(out)["body"]
    assert all(f"mb ops {leaf}" in body for leaf in leaves)


def test_a_topic_prints_its_title_and_body() -> None:
    exit_code, out = run("reports")

    assert exit_code == 0
    assert out.startswith("Building reports and Data Apps\n")
    assert "build-data-app" in out


def test_json_has_the_documented_shape_and_links_the_gallery() -> None:
    exit_code, out = run("reports", "--json")
    document = json.loads(out)

    assert exit_code == 0
    assert document["ok"] is True
    assert document["topic"] == "reports"
    assert document["title"] == "Building reports and Data Apps"
    assert not document["body"].startswith("#")
    assert GALLERY in {each["url"] for each in document["links"]}
    assert all(set(each) == {"label", "url"} for each in document["links"])


def test_an_unknown_topic_is_refused_with_exit_2_and_the_topics_named() -> None:
    exit_code, out = run("nosuch", "--json")
    refusal = json.loads(out)["refusals"][0]

    assert exit_code == 2
    assert refusal["code"] == "usage.unknown_help_topic"
    assert refusal["field"] == "topic"
    assert refusal["value"] == "nosuch"
    assert "reports" in refusal["suggestion"]


def test_an_unknown_topic_without_json_names_the_topics_on_stderr() -> None:
    result = CliRunner().invoke(app, ["help", "nosuch"])

    assert result.exit_code == 2
    assert "reports" in result.stderr


def test_the_root_help_shows_the_help_topics_under_the_commands() -> None:
    result = CliRunner().invoke(app, ["--help"])

    assert result.exit_code == 0
    assert re.search(r"Help topics[\s\S]*\breports  Building", result.stdout)


def test_the_reports_topic_credits_anfra_by_holistics_and_links_both() -> None:
    document = json.loads(run("reports", "--json")[1])
    urls = [each["url"] for each in document["links"]]

    assert "anfra by Holistics" in document["body"]
    assert any("holistics" in url for url in urls)
    assert GALLERY in urls


def test_the_patterns_the_topic_names_are_the_ones_the_template_reports_use(
    repo_root: Path,
) -> None:
    """The topic says every report has the date presets, a comparison with the year
    before and one date control mapped to its queries, and that only Acquisition and
    Retention also filter on the first-order month."""
    reports = sorted((repo_root / REPORTS).glob("*/*.html"))
    cohort_reports = {
        path.stem
        for path in reports
        if 'label: "First-order month"' in path.read_text()
    }

    assert len(reports) == 8
    for path in reports:
        text = path.read_text()
        assert {"year", "ytd", "month"} <= set(re.findall(r'data-preset="(\w+)"', text))
        assert "relative_period(" in text and "interval(-1 year)" in text
        assert "app.mapControl(dates" in text
    assert cohort_reports == {"acquisition", "retention"}


def test_the_docs_page_lists_every_topic_with_its_title(repo_root: Path) -> None:
    page = repo_root / "apps/docs/src/content/docs/reference/cli/help-topics.md"
    rows = re.findall(r"^\| `(\w+)` \| (.+) \|$", page.read_text(), re.MULTILINE)

    assert dict(rows) == {each.name: each.title for each in help_topics.all_topics()}


def test_the_help_document_lists_the_help_topics_beside_the_commands() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])

    document = json.loads(result.stdout)
    assert document["help_topics"] == [
        {"topic": each.name, "title": each.title} for each in help_topics.all_topics()
    ]
    assert document["commands"]


def test_the_reports_topic_names_the_three_keys_of_ours_and_no_gallery_count() -> None:
    body = json.loads(run("reports", "--json")[1])["body"]
    schema_file = (
        Path(help_topics.__file__).parents[1] / "schemas/apps_meta.schema.json"
    )
    entry = json.loads(schema_file.read_text())["properties"]["apps"]
    ours = {"audience", "owner", "template"}

    assert ours <= set(entry["additionalProperties"]["properties"])
    assert all(f"`{key}`" in body for key in ours)
    assert "three keys of ours" in body
    assert not re.search(r"\b\d+ patterns\b", body)


def test_sync_help_explains_export_review_and_recovery() -> None:
    result = CliRunner().invoke(app, ["sync", "--help"])
    assert result.exit_code == 0
    text = re.sub(r"\s+", " ", result.stdout.lower())
    for term in (
        "recipient",
        "pinned",
        "idempot",
        "quota",
        "aborted",
        "512 kib",
        "2,000",
        "replay",
        "300 seconds",
        "resume",
        "discard",
    ):
        assert term in text
