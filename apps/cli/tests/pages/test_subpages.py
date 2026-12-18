"""P1 of the sub pages spec: a page's sub pages are the files in the folder
named after it, listed in its subpages, one level deep."""

import json
from pathlib import Path
from typing import Any

import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.pages import load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def write(root: Path, name: str, **keys: Any) -> Path:
    path = root / "pages" / f"{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    document = {
        "page": name.rsplit("/", 1)[-1].replace("-", " ").capitalize(),
        **keys,
        "sections": [{"blocks": [{"kpi_tiles": {"metrics": ["number_of_partners"]}}]}],
    }
    path.write_text(yaml.safe_dump(document, sort_keys=False))
    return path


def findings(root: Path) -> list[Problem]:
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code.startswith("pages.subpage_")
    ]


def family(root: Path) -> None:
    write(root, "partners/overview", subpages=["by-country", "managers"])
    write(root, "partners/overview/by-country", tab="By country")
    write(root, "partners/overview/managers")


def test_listed_sub_pages_pass_and_carry_parent_and_order(page_project: Path) -> None:
    family(page_project)
    assert findings(page_project) == []
    pages = {p.path: p for p in load_pages(page_project)}
    assert pages["partners/overview"].parent is None
    assert pages["partners/overview"].subpages == (
        "partners/overview/by-country",
        "partners/overview/managers",
    )
    assert pages["partners/overview/managers"].parent == "partners/overview"
    assert pages["partners/overview/managers"].subpages == ()
    names = [p.path for p in load_pages(page_project)]
    assert names.index("partners/overview") + 1 == names.index(
        "partners/overview/by-country"
    )


def test_catalog_gives_parent_subpages_and_tab_labels(page_project: Path) -> None:
    family(page_project)
    pages = {p["path"]: p for p in json.loads(page_catalog_json(page_project))["pages"]}
    parent = pages["partners/overview"]
    assert parent["parent"] is None
    assert parent["subpages"] == [
        "partners/overview/by-country",
        "partners/overview/managers",
    ]
    assert parent["tab"] == "Overview"
    assert pages["partners/overview/by-country"]["parent"] == "partners/overview"
    assert pages["partners/overview/by-country"]["tab"] == "By country"
    assert pages["partners/overview/managers"]["tab"] == "Managers"


def test_a_page_without_sub_pages_is_its_own_tab(page_project: Path) -> None:
    write(page_project, "partners/alone")
    page = next(
        p
        for p in json.loads(page_catalog_json(page_project))["pages"]
        if p["path"] == "partners/alone"
    )
    assert (page["parent"], page["subpages"], page["tab"]) == (None, [], "Alone")


def test_refuses_a_listed_sub_page_with_no_file(page_project: Path) -> None:
    write(page_project, "partners/overview", subpages=["by-country", "by-contry"])
    write(page_project, "partners/overview/by-country")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_missing"
    assert problem.path == page_project / "pages/partners/overview.yml"
    assert problem.field == "subpages.1"
    assert problem.value == "by-contry"
    assert "pages/partners/overview/by-contry.yml" in problem.suggestion
    assert "by-country" in problem.suggestion


def test_refuses_a_file_in_the_folder_the_parent_does_not_list(
    page_project: Path,
) -> None:
    write(page_project, "partners/overview", subpages=["by-country"])
    write(page_project, "partners/overview/by-country")
    write(page_project, "partners/overview/managers")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_unlisted"
    assert problem.path == page_project / "pages/partners/overview/managers.yml"
    assert problem.value == "managers"
    assert (
        "Add managers to subpages in pages/partners/overview.yml" in problem.suggestion
    )


def test_a_folder_beside_a_page_without_subpages_is_unlisted(
    page_project: Path,
) -> None:
    write(page_project, "partners/overview")
    write(page_project, "partners/overview/managers")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_unlisted"


def test_refuses_a_sub_page_with_sub_pages(page_project: Path) -> None:
    write(page_project, "partners/overview", subpages=["managers"])
    write(page_project, "partners/overview/managers", subpages=["north"])
    write(page_project, "partners/overview/managers/north")
    problems = {(p.code, p.path.name, p.field) for p in findings(page_project)}
    assert problems == {
        ("pages.subpage_nested", "managers.yml", "subpages"),
        ("pages.subpage_nested", "north.yml", "document"),
    }
    north = next(p for p in findings(page_project) if p.path.name == "north.yml")
    assert "pages/partners/overview/north.yml" in north.suggestion


def test_page_list_json_shows_parent_and_subpages(page_project: Path) -> None:
    family(page_project)
    result = CliRunner().invoke(app, ["page", "list", "--json"])
    assert result.exit_code == 0, result.output
    pages = {p["path"]: p for p in json.loads(result.stdout)["pages"]}
    assert pages["partners/overview"]["subpages"] == [
        "partners/overview/by-country",
        "partners/overview/managers",
    ]
    assert pages["partners/overview/managers"]["parent"] == "partners/overview"
    text = CliRunner().invoke(app, ["page", "list"]).stdout
    assert "\n  partners/overview/by-country: By country" in text


def entity_family(root: Path) -> None:
    write(root, "partners/[partner]", subpages=["usage", "agreement"])
    write(root, "partners/[partner]/usage")
    write(root, "partners/[partner]/agreement")


def test_an_entity_page_has_tabs_read_for_its_entity(page_project: Path) -> None:
    entity_family(page_project)
    assert findings(page_project) == []
    pages = {p.path: p for p in load_pages(page_project)}
    assert pages["partners/[partner]"].subpages == (
        "partners/[partner]/usage",
        "partners/[partner]/agreement",
    )
    usage = pages["partners/[partner]/usage"]
    assert (usage.parent, usage.parameter) == ("partners/[partner]", "partner")
    catalog = {
        p["path"]: p for p in json.loads(page_catalog_json(page_project))["pages"]
    }
    parent = catalog["partners/[partner]"]
    for path in parent["subpages"]:
        sub = catalog[path]
        assert sub["parent"] == "partners/[partner]"
        assert sub["parameter"] == parent["parameter"] == "partner"
        assert sub["dimension"] == parent["dimension"]
        assert sub["entity_datasets"] == parent["entity_datasets"]
    result = CliRunner().invoke(app, ["page", "list", "--json"])
    listed = {p["path"]: p for p in json.loads(result.stdout)["pages"]}
    assert listed["partners/[partner]/agreement"]["parameter"] == "partner"
    assert listed["partners/[partner]"]["subpages"] == [
        "partners/[partner]/usage",
        "partners/[partner]/agreement",
    ]


def test_an_entity_pages_family_keeps_the_family_rules(page_project: Path) -> None:
    write(page_project, "partners/[partner]", subpages=["usage", "visits"])
    write(page_project, "partners/[partner]/usage", subpages=["daily"])
    write(page_project, "partners/[partner]/usage/daily")
    write(page_project, "partners/[partner]/notes")
    problems = {(p.code, p.value) for p in findings(page_project)}
    assert problems == {
        ("pages.subpage_missing", "visits"),
        ("pages.subpage_nested", "partners/[partner]/usage"),
        ("pages.subpage_nested", "partners/[partner]/usage/daily"),
        ("pages.subpage_unlisted", "notes"),
    }


def test_an_entity_tab_reads_its_entity_like_its_parent(page_project: Path) -> None:
    entity_family(page_project)
    statement = {"statement": {"label": "partners.partner"}}
    usage = page_project / "pages/partners/[partner]/usage.yml"
    usage.write_text(
        yaml.safe_dump({"page": "Usage", "sections": [{"blocks": [statement]}]})
    )
    table = {"rows": "partners.partner", "link": "partners/[partner]/usage"}
    listing = page_project / "pages/partners/list.yml"
    document = {"page": "Partners", "sections": [{"blocks": [{"table": table}]}]}
    listing.write_text(yaml.safe_dump(document))
    codes = {
        p.code
        for p in check_pages(
            page_project / "semantic", read_repo(page_project / "semantic")
        )
    }
    assert not codes & {"pages.entity_parameter", "pages.link_parameter"}, codes
    table["rows"] = "partners.country"
    listing.write_text(yaml.safe_dump(document))
    problems = check_pages(
        page_project / "semantic", read_repo(page_project / "semantic")
    )
    [problem] = [p for p in problems if p.code == "pages.link_parameter"]
    assert problem.suggestion == "partners.partner"


def test_refuses_an_entity_page_as_a_sub_page_of_an_entity_page(
    page_project: Path,
) -> None:
    write(page_project, "partners/[partner]", subpages=["[country]"])
    write(page_project, "partners/[partner]/[country]")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_entity"
    assert problem.path == page_project / "pages/partners/[partner]/[country].yml"
    assert "parameter of its own" in problem.rule
    assert problem.suggestion == (
        "Move pages/partners/[partner]/[country].yml to pages/partners/[country].yml"
    )


def test_refuses_an_entity_page_in_a_parents_folder(page_project: Path) -> None:
    write(page_project, "partners/overview", subpages=["by-country"])
    write(page_project, "partners/overview/by-country")
    write(page_project, "partners/overview/[partner]")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_entity"
    assert problem.path == page_project / "pages/partners/overview/[partner].yml"
    assert problem.value == "partners/overview/[partner]"
    assert "Add [partner] to subpages" not in problem.suggestion
    assert (
        "Move pages/partners/overview/[partner].yml to pages/partners/[partner].yml"
        in problem.suggestion
    )


def test_refuses_a_sub_page_listed_in_the_shell(page_project: Path) -> None:
    family(page_project)
    shell = page_project / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    document["groups"][0]["pages"].append("partners/overview/managers")
    shell.write_text(yaml.safe_dump(document, sort_keys=False))
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_in_shell"
    assert problem.path == shell
    assert problem.field == f"groups.0.pages.{len(document['groups'][0]['pages']) - 1}"
    assert problem.value == "partners/overview/managers"
    assert "Remove partners/overview/managers from shell.yml" in problem.suggestion
    assert "partners/overview" in problem.suggestion


def add(*argv: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["page", "add", *argv, "--json"])
    return result.exit_code, json.loads(result.output)


def test_page_add_under_a_parent_lists_it_in_the_same_change(
    page_project: Path,
) -> None:
    parent = page_project / "pages/partners/overview.yml"
    parent.write_text(
        "# Partners at a glance\npage: Partners overview\n"
        "subpages: [by-country]  # tab order\nsections: []\n"
    )
    write(page_project, "partners/overview/by-country")
    before = parent.read_text()
    code, answer = add("partners/overview/managers", "--title", "Managers", "--dry-run")
    assert code == 0, answer
    assert "+page: Managers" in answer["diff"]
    assert "-subpages: [by-country]  # tab order" in answer["diff"]
    assert "+subpages: [by-country, managers]  # tab order" in answer["diff"]
    assert parent.read_text() == before
    assert not (page_project / "pages/partners/overview/managers.yml").exists()
    code, answer = add("partners/overview/managers", "--title", "Managers")
    assert code == 0, answer
    assert set(answer["changed"]) == {
        "pages/partners/overview.yml",
        "pages/partners/overview/managers.yml",
    }
    assert parent.read_text().startswith("# Partners at a glance\n")
    assert yaml.safe_load(parent.read_text())["subpages"] == ["by-country", "managers"]
    assert findings(page_project) == []


def test_page_add_starts_a_missing_or_extends_a_block_list(
    page_project: Path,
) -> None:
    write(page_project, "partners/overview")
    code, answer = add("partners/overview/managers", "--title", "Managers")
    assert code == 0, answer
    parent = page_project / "pages/partners/overview.yml"
    assert yaml.safe_load(parent.read_text())["subpages"] == ["managers"]
    parent.write_text(
        "page: Partners overview\nsubpages:\n  - managers\nsections: []\n"
    )
    code, answer = add("partners/overview/by-country", "--title", "By country")
    assert code == 0, answer
    assert yaml.safe_load(parent.read_text())["subpages"] == ["managers", "by-country"]
    assert findings(page_project) == []


def test_page_add_leaves_a_parent_that_already_lists_the_page(
    page_project: Path,
) -> None:
    write(page_project, "partners/overview", subpages=["managers"])
    before = (page_project / "pages/partners/overview.yml").read_text()
    code, answer = add("partners/overview/managers", "--title", "Managers")
    assert code == 0, answer
    assert answer["changed"] == ["pages/partners/overview/managers.yml"]
    assert (page_project / "pages/partners/overview.yml").read_text() == before
    assert findings(page_project) == []


def test_page_add_refuses_a_sub_page_of_a_sub_page(page_project: Path) -> None:
    family(page_project)
    code, answer = add("partners/overview/managers/north", "--title", "North")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_nested"
    assert "partners/overview/north" in refusal["suggestion"]
    assert not (page_project / "pages/partners/overview/managers").exists()


def test_page_add_refuses_entity_pages_in_a_family(page_project: Path) -> None:
    family(page_project)
    code, answer = add("partners/overview/[partner]", "--title", "Partner")
    assert code == 1
    assert answer["refusals"][0]["code"] == "pages.subpage_entity"
    assert "partners/[partner]" in answer["refusals"][0]["suggestion"]
    assert not (page_project / "pages/partners/overview/[partner].yml").exists()


def test_page_add_under_an_entity_page_adds_a_tab_for_the_same_entity(
    page_project: Path,
) -> None:
    write(page_project, "partners/[partner]")
    code, answer = add("partners/[partner]/usage", "--title", "Usage")
    assert code == 0, answer
    assert set(answer["changed"]) == {
        "pages/partners/[partner].yml",
        "pages/partners/[partner]/usage.yml",
    }
    parent = yaml.safe_load((page_project / "pages/partners/[partner].yml").read_text())
    assert parent["subpages"] == ["usage"]
    assert findings(page_project) == []
    code, answer = add("partners/[partner]/[country]", "--title", "Country")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_entity"
    assert refusal["suggestion"] == "Use partners/[country]"


def nested_family(root: Path) -> None:
    write(root, "management/profit", subpages=["by-market"])
    write(root, "management/profit/by-market")


def test_an_entity_page_in_a_sub_pages_folder_is_told_to_leave_every_family(
    page_project: Path,
) -> None:
    nested_family(page_project)
    entity = write(page_project, "management/profit/by-market/[x]")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_entity"
    assert (
        "Move pages/management/profit/by-market/[x].yml to pages/management/[x].yml"
        in problem.suggestion
    )
    entity.rename(page_project / "pages/management/[x].yml")
    assert findings(page_project) == []


def test_page_add_of_an_entity_page_in_a_sub_pages_folder_suggests_a_passing_path(
    page_project: Path,
) -> None:
    nested_family(page_project)
    code, answer = add("management/profit/by-market/[x]", "--title", "X")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_entity"
    assert refusal["suggestion"] == "Use management/[x]"
    answers = ("--question", "Q?", "--decision", "D.", "--action", "A.")
    code, answer = add("management/[x]", "--title", "X", *answers)
    assert code == 0, answer
    assert findings(page_project) == []


def snapshot(root: Path) -> dict[str, str]:
    return {
        p.relative_to(root).as_posix(): p.read_text()
        for p in sorted((root / "pages").rglob("*.yml"))
    }


def test_page_add_refusals_change_neither_the_new_file_nor_the_parent(
    page_project: Path,
) -> None:
    family(page_project)
    write(page_project, "partners/[partner]")
    before = snapshot(page_project)
    code, answer = add("partners/[partner]/[country]", "--title", "Country")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_entity"
    assert refusal["suggestion"] == "Use partners/[country]"
    code, answer = add("partners/overview/managers/north", "--title", "North")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_nested"
    assert refusal["suggestion"] == (
        "Add it as a sub page of pages/partners/overview.yml: "
        "mb page add partners/overview/north"
    )
    assert snapshot(page_project) == before


def test_page_add_refuses_when_the_parent_cannot_be_rewritten(
    page_project: Path,
) -> None:
    parent = page_project / "pages/partners/overview.yml"
    parent.write_text(
        "page: Partners overview\nsubpages: &tabs [by-country]\nsections: []\n"
    )
    write(page_project, "partners/overview/by-country")
    before = snapshot(page_project)
    code, answer = add("partners/overview/managers", "--title", "Managers")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_unlisted"
    assert refusal["field"] == "pages/partners/overview.yml"
    assert refusal["suggestion"] == (
        "Add managers to subpages in pages/partners/overview.yml by hand, "
        "then rerun this command"
    )
    assert not (page_project / "pages/partners/overview/managers.yml").exists()
    assert snapshot(page_project) == before


def test_refuses_an_entity_tab_whose_entity_page_is_missing(
    page_project: Path,
) -> None:
    (page_project / "pages/partners/[partner].yml").unlink()
    write(page_project, "partners/[partner]/usage")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_orphan"
    assert problem.value == "partners/[partner]/usage"
    assert "pages/partners/[partner].yml" in problem.suggestion
    write(page_project, "partners/[partner]", subpages=["usage"])
    assert findings(page_project) == []


def test_page_add_refuses_an_entity_tab_with_no_entity_page(
    page_project: Path,
) -> None:
    (page_project / "pages/partners/[partner].yml").unlink()
    code, answer = add("partners/[partner]/usage", "--title", "Usage")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_orphan"
    assert refusal["field"] == "path"
    assert refusal["value"] == "partners/[partner]/usage"
    assert "pages/partners/[partner].yml" in refusal["suggestion"]
    assert not (page_project / "pages/partners/[partner]/usage.yml").exists()


def test_a_deeper_orphan_is_told_a_move_that_passes(page_project: Path) -> None:
    deeper = write(page_project, "partners/[partner]/usage/detail")
    [problem] = findings(page_project)
    assert problem.code == "pages.subpage_orphan"
    assert problem.suggestion == (
        "Move pages/partners/[partner]/usage/detail.yml "
        "to pages/partners/[partner]/detail.yml"
    )
    deeper.rename(page_project / "pages/partners/[partner]/detail.yml")
    write(page_project, "partners/[partner]", subpages=["detail"])
    assert findings(page_project) == []


def test_page_add_of_a_deeper_orphan_suggests_a_passing_add(
    page_project: Path,
) -> None:
    code, answer = add("partners/[partner]/usage/detail", "--title", "Detail")
    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "pages.subpage_orphan"
    assert refusal["suggestion"] == "mb page add partners/[partner]/detail"
    code, answer = add("partners/[partner]/detail", "--title", "Detail")
    assert code == 0, answer
    assert findings(page_project) == []


def refusals(root: Path) -> list[Problem]:
    return [
        p
        for p in check_pages(root / "semantic", read_repo(root / "semantic"))
        if p.code in {"pages.unknown_page", "pages.subpage_missing"}
    ]


def test_deleting_a_family_leaves_no_menu_entry_behind(page_project: Path) -> None:
    """A page and its sub pages go in one commit: the menu entry goes with them."""
    family(page_project)
    shell = page_project / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    assert "partners/overview" in document["groups"][0]["pages"]
    assert refusals(page_project) == []

    # The files go and the shell entry stays: the check refuses the entry.
    for name in ("overview", "overview/by-country", "overview/managers"):
        (page_project / "pages/partners" / f"{name}.yml").unlink()
    [problem] = refusals(page_project)
    assert problem.code == "pages.unknown_page"
    assert problem.path == shell
    assert problem.value == "partners/overview"

    # The entry goes too: nothing names the page any more.
    document["groups"][0]["pages"] = [
        entry
        for entry in document["groups"][0]["pages"]
        if entry != "partners/overview"
    ]
    shell.write_text(yaml.safe_dump(document, sort_keys=False))
    assert refusals(page_project) == []


def test_deleting_a_sub_page_file_but_not_its_tab_is_refused(
    page_project: Path,
) -> None:
    family(page_project)
    (page_project / "pages/partners/overview/managers.yml").unlink()
    [problem] = refusals(page_project)
    assert problem.code == "pages.subpage_missing"
    assert problem.value == "managers"
