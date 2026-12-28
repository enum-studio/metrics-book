"""A page's hints, and the project setting that keeps prose on its guides."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import load_conventions
from metrics_book.layouts import resolve_layout
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

PAGE = "pages/partners/overview.yml"
TILES: dict[str, Any] = {"kpi_tiles": {"metrics": ["number_of_partners"]}}


def write(root: Path, **page: Any) -> None:
    document = {"page": "Partners", "sections": [{"blocks": [TILES]}], **page}
    (root / PAGE).write_text(yaml.safe_dump(document, sort_keys=False))


def findings(root: Path) -> list[Problem]:
    loaded = load_conventions(root)
    if loaded is None:
        return check_pages(root / "semantic", read_repo(root / "semantic"))
    return check_pages(
        root / "semantic",
        read_repo(root / "semantic"),
        conventions=loaded.conventions,
        exceptions=Exceptions(loaded.exceptions),
    )


def compiled(root: Path) -> dict[str, Any]:
    catalog = json.loads(page_catalog_json(root))
    return next(p for p in catalog["pages"] if p["path"] == "partners/overview")


def tiles(**inputs: Any) -> dict[str, Any]:
    return {"kpi_tiles": {**TILES["kpi_tiles"], **inputs}}


PARTNERS = "[partners](/catalog/metrics/sales/number_of_partners)"


def test_hints_compile_with_the_metrics_they_link(page_project: Path) -> None:
    write(
        page_project,
        hint=f"Read {PARTNERS} first.",
        sections=[
            {
                "title": "Partners",
                "hint": "**Active** partners only.",
                "blocks": [tiles(hint=f"Counts {PARTNERS}.")],
            }
        ],
    )
    assert findings(page_project) == []
    page = compiled(page_project)
    linked = [{"metric": "number_of_partners", "dataset": "sales"}]
    assert page["hint"] == f"Read {PARTNERS} first."
    assert page["hint_metrics"] == linked
    [section] = page["sections"]
    assert section["hint"] == "**Active** partners only."
    assert "hint_metrics" not in section
    block = section["blocks"][0]["kpi_tiles"]
    assert block["hint"] == f"Counts {PARTNERS}."
    assert block["hint_metrics"] == linked
    # The block's own metrics stay its own.
    assert block["metrics"] == linked


def test_a_page_without_a_hint_compiles_as_it_did(page_project: Path) -> None:
    write(page_project)
    page = compiled(page_project)
    # Every page carries its layout, which names where a hint would be drawn.
    assert page.pop("layout_definition") == resolve_layout("standard")
    assert "hint" not in json.dumps(page)


def test_a_hint_holds_400_characters(page_project: Path) -> None:
    write(page_project, hint="å" * 400)
    assert findings(page_project) == []
    write(page_project, hint="å" * 412)
    [problem] = findings(page_project)
    assert (problem.code, problem.field, problem.value) == (
        "pages.hint_too_long",
        "hint",
        "412 characters",
    )
    assert "12 characters" in problem.suggestion and "guide" in problem.suggestion
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert refused.value.refusals[0].code == "pages.hint_too_long"


def test_a_section_hint_needs_a_title_to_sit_beside(page_project: Path) -> None:
    write(page_project, sections=[{"hint": "Why.", "blocks": [TILES]}])
    [problem] = findings(page_project)
    assert (problem.code, problem.field) == (
        "pages.hint_needs_title",
        "sections.0.hint",
    )
    assert "title" in problem.suggestion


@pytest.mark.parametrize("hint", ["", "  \n", 3, ["Why."]])
def test_a_hint_is_text(page_project: Path, hint: object) -> None:
    write(page_project, hint=hint)
    with pytest.raises(ProjectError, match=r"overview\.yml: hint"):
        load_pages(page_project)


def test_only_blocks_that_stand_alone_take_a_hint(page_project: Path) -> None:
    write(
        page_project,
        sections=[{"blocks": [{"prose": {"text": "Text.", "hint": "Why."}}]}],
    )
    with pytest.raises(ProjectError, match="unknown key"):
        load_pages(page_project)


@pytest.mark.parametrize(
    ("hint", "code", "suggestion"),
    [
        ("<b>Bold</b>", "semantic_rule", "Use Markdown instead of raw HTML"),
        ("[Go](javascript:alert%281%29)", "semantic_rule", "Use an http"),
        (
            "Read [partners](/catalog/metrics/sales/number_of_partner).",
            "pages.unknown_metric",
            "/catalog/metrics/sales/number_of_partners)",
        ),
        (
            "Read [partners](/catalog/metrics/stock/number_of_partners).",
            "pages.unknown_metric",
            "[partners](/catalog/metrics/sales/number_of_partners)",
        ),
        (
            "Read [[number_of_partners]].",
            "pages.link_spelling",
            "/catalog/metrics/sales/number_of_partners)",
        ),
        (
            "Read `[partners](/catalog/metrics/sales/number_of_partners)`.",
            "pages.link_spelling",
            "/catalog/metrics/sales/number_of_partners)",
        ),
        ("[Word](/catalog/terms/nope)", "semantic_document", ""),
    ],
)
@pytest.mark.parametrize("place", ["page", "section", "block"])
def test_a_hint_follows_the_prose_rules(
    page_project: Path, hint: str, code: str, suggestion: str, place: str
) -> None:
    section: dict[str, Any] = {"title": "Partners", "blocks": [TILES]}
    if place == "section":
        section["hint"] = hint
    if place == "block":
        section["blocks"] = [tiles(hint=hint)]
    write(
        page_project,
        **({"hint": hint} if place == "page" else {}),
        sections=[section],
    )
    [problem] = findings(page_project)
    assert problem.code == code
    assert problem.field.endswith("hint")
    assert suggestion in problem.suggestion


@pytest.mark.parametrize(
    "text",
    [
        "Leaves out [[{}]], see [orders](https://example.com/?a%5B0%5D=1).",
        r"Leaves out [[{}]] \[draft\].",
        "Leaves out [[{}]] &#91;a&#93;.",
        "Leaves out `[[{}]]`.",
        "Leaves out [[{0}]].\n\n[{0}]: https://example.com",
        "Leaves out [partners](/catalog/metrics/sales/{}).",
        "Leaves out `[partners](/catalog/metrics/sales/{})`.",
        "Leaves out [partners](/catalog/metrics/sales/{} 'all').",
        "Leaves out [partners][p].\n\n[p]: /catalog/metrics/sales/{}",
    ],
)
def test_no_spelling_hides_a_link_from_the_list_the_api_decides_by(
    page_project: Path, text: str
) -> None:
    """The api shows a hint without linked metrics to everyone who may open the
    page, so a link this list misses would name a metric they may not see."""
    write(page_project, hint=text.format("number_of_partners"))
    linked = [{"metric": "number_of_partners", "dataset": "sales"}]
    assert compiled(page_project)["hint_metrics"] == linked

    write(page_project, hint=text.format("not_a_metric"))
    # An unknown metric is refused by its name, or by a spelling no reader takes.
    assert {each.code for each in findings(page_project)} & {
        "pages.unknown_metric",
        "pages.link_spelling",
    }


PROSE = {"prose": {"text": "This page explains itself."}}


def test_prose_on_a_dashboard_is_refused_only_when_the_project_says_so(
    page_project: Path,
) -> None:
    sections = [
        {"title": "Partners", "blocks": [TILES, PROSE]},
        {"blocks": [PROSE]},
    ]
    write(page_project, sections=sections)
    assert findings(page_project) == []
    style = page_project / "conventions.yml"
    style.write_text("format: 1\npages: {prose_blocks: anywhere}\n")
    assert findings(page_project) == []

    style.write_text("format: 1\npages: {prose_blocks: guides_only}\n")
    titled, untitled = findings(page_project)
    assert titled.code == untitled.code == "pages.prose_block"
    assert titled.field == "sections.0.blocks.1.prose"
    assert titled.value == f'{PAGE}: section "Partners"'
    assert "hint: on this section" in titled.suggestion
    assert untitled.value == f"{PAGE}: sections[1], untitled"
    assert "on the page or on the block" in untitled.suggestion

    write(page_project, kind="guide", sections=sections)
    assert findings(page_project) == []


def test_a_page_keeps_its_prose_through_an_exception(
    page_project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def printed() -> list[dict[str, Any]]:
        main([str(page_project / PAGE)])
        return [json.loads(line) for line in capsys.readouterr().out.splitlines()]

    write(page_project, sections=[{"blocks": [PROSE]}])
    style = page_project / "conventions.yml"
    style.write_text("format: 1\npages: {prose_blocks: guides_only}\n")
    # The record mb conventions apply --baseline writes an exception from.
    [record] = [r for r in printed() if r.get("rule_id") == "pages.prose_blocks"]
    assert record["path"] == PAGE
    assert "name" not in record

    style.write_text(
        "format: 1\npages: {prose_blocks: guides_only}\n"
        "exceptions:\n  - rule: pages.prose_blocks\n"
        f"    path: {PAGE}\n    reason: The yearly letter is text.\n"
    )
    records = printed()
    assert not any(r.get("rule_id") == "pages.prose_blocks" for r in records)
    matched = {"rule": "pages.prose_blocks", "path": PAGE}
    assert {"exception_matched": matched} in records
