"""mb shell: edit the ui block of shell.yml and nothing else."""

import json
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.project import parse_yaml

SHELL = """# The sidebar.
groups:
  # template:demo@1.0.0 shell groups begin
  - { name: Sales, pages: [sales/overview] }
  # template:demo@1.0.0 shell groups end
filters:
  # prettier-ignore
  - { name: period, kind: period, default: month_to_date }

# Where the web app goes.
ui:
  # keep this note
  sections:
    off: [reports]
  links:
    metric: "https://bi.example.com/m/{dataset}/{name}"
home:
  metrics: []
"""
PLAIN = SHELL.split("# Where the web app goes.")[0] + "home:\n  metrics: []\n"
METRIC = "https://bi.example.com/m/{dataset}/{name}"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text("format: 2\n")
    (tmp_path / "shell.yml").write_text(PLAIN)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["shell", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)


def ui_of(project: Path) -> Any:
    return parse_yaml("shell.yml", (project / "shell.yml").read_text()).get("ui")


NO_PAGES = PLAIN.replace("  - { name: Sales, pages: [sales/overview] }\n", "").replace(
    "groups:\n", "groups: []\n", 1
)


def served_nowhere(project: Path) -> str:
    """A shell with no group pages and the two links an off web app needs."""
    (project / "shell.yml").write_text(NO_PAGES)
    assert run("links", "set", "metric", METRIC)[0] == 0
    assert run("links", "set", "question", "--none")[0] == 0
    return NO_PAGES


def test_ui_off_writes_enabled_false_and_keeps_the_rest_byte_for_byte(
    project: Path,
) -> None:
    text = served_nowhere(project)

    code, out = run("ui", "off")

    assert code == 0
    assert out["changed"] == ["shell.yml"]
    assert out["file"] == "shell.yml"
    assert out["before"]["links"]["question"] is None
    assert out["after"]["enabled"] is False
    new = (project / "shell.yml").read_text()
    assert new.startswith(text)
    assert "ui:\n  enabled: false\n  links:\n" in new
    assert "# template:demo@1.0.0 shell groups begin" in new
    assert "# prettier-ignore" in new


def test_ui_on_removes_an_empty_block(project: Path) -> None:
    (project / "shell.yml").write_text(NO_PAGES + "ui:\n  enabled: false\n")

    code, out = run("ui", "on")

    assert code == 0
    assert out["after"] is None
    assert (project / "shell.yml").read_text() == NO_PAGES


def test_ui_on_for_a_default_project_changes_nothing(project: Path) -> None:
    code, out = run("ui", "on")

    assert code == 0
    assert out["changed"] == []
    assert (project / "shell.yml").read_text() == PLAIN


def test_ui_off_keeps_groups_and_needs_no_link(project: Path) -> None:
    """Groups are navigation data the API still serves, and with no template
    a link into an off section is simply absent."""
    code, out = run("ui", "off")

    assert code == 0
    assert out["after"] == {"enabled": False}
    assert (project / "shell.yml").read_text() == PLAIN + "ui:\n  enabled: false\n"


def test_ui_off_with_sections_listed_off_is_refused(project: Path) -> None:
    (project / "shell.yml").write_text(SHELL)
    before = (project / "shell.yml").read_bytes()

    code, out = run("ui", "off")

    assert code == 1
    assert out["refusals"][0]["code"] == "shell.sections_without_ui"
    assert out["refusals"][0]["field"] == "ui.sections"
    assert out["refusals"][0]["suggestion"]
    assert out["changed"] == []
    assert (project / "shell.yml").read_bytes() == before


def test_sections_off_lists_them_in_navigation_order(project: Path) -> None:
    code, out = run("sections", "off", "saved", "reports", "saved")

    assert code == 0
    assert out["after"] == {"sections": {"off": ["saved", "reports"]}}
    assert (
        (project / "shell.yml")
        .read_text()
        .endswith("ui:\n  sections:\n    off: [saved, reports]\n")
    )


def test_sections_on_removes_one_and_the_last_removes_sections_and_the_block(
    project: Path,
) -> None:
    run("sections", "off", "saved", "reports")

    code, out = run("sections", "on", "saved")
    assert code == 0
    assert out["after"] == {"sections": {"off": ["reports"]}}

    code, out = run("sections", "on", "reports")
    assert code == 0
    assert out["after"] is None
    assert (project / "shell.yml").read_text() == PLAIN


def test_an_unknown_section_is_refused_with_the_nearest(project: Path) -> None:
    code, out = run("sections", "off", "catalogue")

    assert code == 1
    assert out["refusals"][0]["code"] == "shell.section_unknown"
    assert out["refusals"][0]["value"] == "catalogue"
    assert out["refusals"][0]["suggestion"] == "catalog"
    assert (project / "shell.yml").read_text() == PLAIN


def test_a_section_a_group_names_can_be_turned_off(project: Path) -> None:
    (project / "shell.yml").write_text(PLAIN.replace("sales/overview", "{app: goals}"))

    assert run("sections", "off", "goals")[0] == 0
    assert run("sections", "off", "catalog")[0] == 0
    assert ui_of(project)["sections"] == {"off": ["catalog", "goals"]}


def test_a_comment_at_column_zero_inside_the_block_stays_valid(
    project: Path,
) -> None:
    """A comment between the block's keys does not end the block, so the
    old keys are replaced, not left below the new block."""
    text = (
        PLAIN
        + "ui:\n  enabled: false\n# why\n  links:\n    metric: null\n"
        + "# about the next key\ncsv: true\n"
    )
    (project / "shell.yml").write_text(text)

    code, out = run("links", "set", "question", "--none")

    assert code == 0, out
    new = (project / "shell.yml").read_text()
    assert parse_yaml("shell.yml", new)["ui"] == {
        "enabled": False,
        "links": {"metric": None, "question": None},
    }
    assert parse_yaml("shell.yml", new)["csv"] is True
    assert new.count("metric: null") == 1
    assert "ui:\n# why\n  enabled: false\n" in new
    assert new.endswith("# about the next key\ncsv: true\n")


def test_links_set_writes_a_quoted_template_and_none_writes_null(
    project: Path,
) -> None:
    code, out = run("links", "set", "metric", METRIC)
    assert code == 0
    assert out["after"] == {"links": {"metric": METRIC}}

    code, out = run("links", "set", "question", "--none")
    assert code == 0
    assert out["after"]["links"] == {"metric": METRIC, "question": None}
    assert (
        (project / "shell.yml")
        .read_text()
        .endswith(f'ui:\n  links:\n    metric: "{METRIC}"\n    question: null\n')
    )


@pytest.mark.parametrize(
    ("template", "code"),
    [
        ("http://bi.example.com/{dataset}/{name}", "shell.link_not_https"),
        ("https://bi.example.com/{name}", "shell.link_placeholder"),
        ("https://bi.example.com/{dataset}/{name}/{x}", "shell.link_placeholder"),
    ],
)
def test_a_bad_template_is_refused_and_writes_nothing(
    project: Path, template: str, code: str
) -> None:
    exit_code, out = run("links", "set", "metric", template)

    assert exit_code == 1
    assert code in {each["code"] for each in out["refusals"]}
    assert out["refusals"][0]["rule"]
    assert out["refusals"][0]["suggestion"]
    assert (project / "shell.yml").read_text() == PLAIN


def test_an_unknown_link_kind_is_refused(project: Path) -> None:
    code, out = run("links", "set", "metrik", METRIC)
    assert code == 1
    assert out["refusals"][0]["code"] == "shell.link_kind_unknown"
    assert out["refusals"][0]["suggestion"] == "metric"

    code, out = run("links", "unset", "metrik")
    assert code == 1
    assert out["refusals"][0]["code"] == "shell.link_kind_unknown"
    assert (project / "shell.yml").read_text() == PLAIN


def test_links_unset_removes_one_and_the_last_removes_links(project: Path) -> None:
    run("links", "set", "report", "https://bi.example.com/r/{path}")
    run("links", "set", "page", "https://bi.example.com/p/{path}")

    code, out = run("links", "unset", "report")
    assert code == 0
    assert list(out["after"]["links"]) == ["page"]

    code, out = run("links", "unset", "page")
    assert code == 0
    assert out["after"] is None
    assert (project / "shell.yml").read_text() == PLAIN


def test_an_existing_block_is_edited_in_place_with_comments_kept(
    project: Path,
) -> None:
    (project / "shell.yml").write_text(SHELL)

    code, _ = run("sections", "off", "saved")

    assert code == 0
    text = (project / "shell.yml").read_text()
    assert text.startswith(SHELL.split("ui:")[0])
    assert text.endswith("home:\n  metrics: []\n")
    assert "# Where the web app goes.\nui:\n  # keep this note\n" in text
    assert "off: [saved, reports]" in text
    assert "# template:demo@1.0.0 shell groups end" in text
    assert ui_of(project)["sections"] == {"off": ["saved", "reports"]}
    assert ui_of(project)["links"] == {"metric": METRIC}


def test_a_flow_style_block_is_rewritten_as_a_block(project: Path) -> None:
    (project / "shell.yml").write_text(
        "groups: []\nui: {sections: {off: [reports]}}  # for now\n"
        "home:\n  metrics: []\n"
    )

    code, _ = run("sections", "off", "saved")

    assert code == 0
    assert (project / "shell.yml").read_text() == (
        "groups: []\nui: # for now\n  sections:\n    off: [saved, reports]\n"
        "home:\n  metrics: []\n"
    )


def test_dry_run_prints_a_diff_and_writes_nothing(project: Path) -> None:
    code, out = run("sections", "off", "reports", "--dry-run")

    assert code == 0
    assert out["dry_run"] is True
    assert out["changed"] == []
    assert "+    off: [reports]" in out["diff"]
    assert out["diff"].startswith("--- shell.yml\n+++ shell.yml\n")
    assert (project / "shell.yml").read_text() == PLAIN


def test_the_text_output_of_a_dry_run_is_the_diff(project: Path) -> None:
    served_nowhere(project)

    result = CliRunner().invoke(app, ["shell", "ui", "off", "--dry-run"])

    assert result.exit_code == 0
    assert "+  enabled: false" in result.stdout


def test_a_missing_shell_yml_is_created(project: Path) -> None:
    (project / "shell.yml").unlink()

    code, _ = run("sections", "off", "reports")

    assert code == 0
    assert (project / "shell.yml").read_text() == (
        "ui:\n  sections:\n    off: [reports]\n"
    )


def test_misuse_exits_2(project: Path) -> None:
    assert run("ui", "maybe")[0] == 2
    assert run("links", "set", "metric")[0] == 2
    assert run("links", "set", "metric", METRIC, "--none")[0] == 2
    assert (project / "shell.yml").read_text() == PLAIN


def test_outside_a_project_exits_2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)

    code, out = run("ui", "off")

    assert code == 2
    assert out["refusals"][0]["code"] == "project.unusable"


def test_the_help_names_sections_kinds_and_an_example() -> None:
    for argv in (["shell"], ["shell", "sections", "off"], ["shell", "links", "set"]):
        result = CliRunner().invoke(app, [*argv, "--help"])
        assert result.exit_code == 0
        assert "Example" in result.stdout or "example" in result.stdout.lower()
    top = CliRunner().invoke(app, ["shell", "--help"]).stdout
    assert "catalog" in top
    assert "{dataset}" in top
