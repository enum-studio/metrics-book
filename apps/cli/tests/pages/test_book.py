"""The Metrics Book: guide blocks, `book: true`, reading time, its two budgets,
and `mb book coverage` (docs/specs/2026-11-30-metrics-book-guides.md)."""

import json
from pathlib import Path

import pytest
import yaml
from cli_support import read_aml
from typer.testing import CliRunner

from metrics_book import reading_time
from metrics_book.cli import app
from metrics_book.commands.book import named_metrics
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem


def problems(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def write_guide(root: Path, name: str, blocks: list[dict[str, object]]) -> None:
    path = root / "pages/guides" / f"{name}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.safe_dump(
            {
                "page": name,
                "kind": "guide",
                "filters": [],
                "sections": [{"blocks": blocks}],
            }
        )
    )


def write_shell(root: Path, groups: list[dict[str, object]]) -> None:
    shell = yaml.safe_load((root / "shell.yml").read_text())
    shell["groups"] = groups
    (root / "shell.yml").write_text(yaml.safe_dump(shell))


def prose(words: int) -> dict[str, object]:
    return {"prose": {"text": " ".join(["word"] * words)}}


def metrics_aml(fields: dict[str, list[str]]) -> str:
    """A dataset whose metrics carry the given tags."""
    body = "".join(
        "".join(f"@tag('{tag}') " for tag in tags)
        + f"metric {name} {{ type: 'number' }}\n"
        for name, tags in fields.items()
    )
    return (
        "Model partners { dimension partner_id { type: 'text' primary_key: true } }\n"
        f"Dataset sales {{ models: [partners]\n{body}}}"
    )


def blocks_of(tmp_path: Path, fields: dict[str, list[str]]) -> tuple[AmlBlock, ...]:
    path = tmp_path / "tags.aml"
    path.write_text(metrics_aml(fields))
    return read_aml(path)


@pytest.mark.parametrize("name", ["bridge", "drivers"])
def test_guide_blocks_take_the_equation_inputs(page_project: Path, name: str) -> None:
    write_guide(
        page_project,
        "start",
        [{name: {"metric": "number_of_partners", "width": "half", "exports": ["pdf"]}}],
    )
    load_project(page_project)
    assert problems(page_project) == []
    write_guide(
        page_project, "start", [{name: {"metric": "number_of_partners", "x": 1}}]
    )
    with pytest.raises(ProjectError):
        load_project(page_project)
    write_guide(page_project, "start", [{name: {}}])
    with pytest.raises(ProjectError):
        load_project(page_project)


@pytest.mark.parametrize(
    "name,operator,code",
    [
        ("bridge", "product", "pages.bridge_needs_sum"),
        ("drivers", "sum", "pages.drivers_needs_product"),
    ],
)
def test_bridge_and_drivers_need_their_tree_edge(
    page_project: Path, name: str, operator: str, code: str
) -> None:
    tree = page_project / "semantic/metric_tree/sales/metric_tree.yml"
    tree.write_text(
        "roots: [number_of_partners]\nedges:\n"
        f"  - parent: number_of_partners\n    operator: {operator}\n"
        "    children: [{ metric: a }, { metric: b }]\n"
    )
    write_guide(page_project, "start", [{name: {"metric": "number_of_partners"}}])

    found = [p for p in problems(page_project) if p.code == code]

    assert len(found) == 1
    assert found[0].value == "number_of_partners"
    assert found[0].field.endswith("metric")
    assert "edge" in found[0].rule
    assert found[0].suggestion


@pytest.mark.parametrize(
    "name,operator,code",
    [
        ("bridge", "product", "pages.bridge_needs_sum"),
        ("drivers", "sum", "pages.drivers_needs_product"),
    ],
)
def test_prefixed_metric_needs_its_tree_edge_too(
    page_project: Path, name: str, operator: str, code: str
) -> None:
    tree = page_project / "semantic/metric_tree/sales/metric_tree.yml"
    tree.write_text(
        "roots: [number_of_partners]\nedges:\n"
        f"  - parent: number_of_partners\n    operator: {operator}\n"
        "    children: [{ metric: a }, { metric: b }]\n"
    )
    for metric in ("number_of_partners", "sales.number_of_partners"):
        write_guide(page_project, "start", [{name: {"metric": metric}}])

        found = [p for p in problems(page_project) if p.code == code]

        assert [p.value for p in found] == [metric]
        assert found[0].suggestion


def test_book_is_one_group(page_project: Path) -> None:
    write_guide(page_project, "start", [prose(10)])
    write_shell(
        page_project,
        [
            {"name": "Metrics Book", "book": True, "pages": ["guides/start"]},
            {"name": "More", "book": True, "pages": ["partners/overview"]},
        ],
    )

    found = [p for p in problems(page_project) if p.code == "pages.book_group_repeated"]

    assert [(p.field, p.value) for p in found] == [("groups.1.book", "More")]
    assert "Metrics Book" in found[0].suggestion
    write_shell(
        page_project,
        [{"name": "Metrics Book", "book": "yes", "pages": ["guides/start"]}],
    )
    with pytest.raises(ProjectError):
        load_project(page_project)


def test_reading_time_arithmetic() -> None:
    def guide(*blocks: dict[str, object]) -> dict[str, object]:
        return {"sections": [{"blocks": list(blocks)}]}

    def minutes(*blocks: dict[str, object], cards: int = 0) -> int:
        return reading_time.guide_minutes(guide(*blocks), lambda area: cards)

    assert minutes(prose(200)) == 1
    assert minutes(prose(201)) == 2
    assert minutes(prose(0)) == 0
    # 20 + 40 + 40 + 60 + 60 + 60 = 280 seconds, rounded up.
    fixed: list[dict[str, object]] = [
        {"equation": {"metric": "m"}},
        {"bridge": {"metric": "m"}},
        {"drivers": {"metric": "m"}},
        {"areas": {}},
        {"metric_card": {"metric": "m"}},
        {"naming": {}},
    ]
    assert minutes(*fixed) == 5
    assert minutes(*fixed[:4]) == 3
    # Prose and blocks add before they round: 100 words is 30 s, plus 20 s.
    assert minutes(prose(100), {"equation": {"metric": "m"}}) == 1
    assert minutes(prose(200), {"equation": {"metric": "m"}}) == 2
    # 10 s a card shown, never more than the area has.
    assert minutes({"metrics": {"area": "sales", "show": 6}}, cards=10) == 1
    assert minutes({"metrics": {"area": "sales", "show": 7}}, cards=10) == 2
    assert minutes({"metrics": {"area": "sales", "show": 7}}, cards=2) == 1
    assert minutes({"metrics": {"area": "sales"}}, cards=10) == 1
    assert minutes({"kpi_tiles": {"metrics": ["m"]}}) == 0


def test_area_cards_count_six_drivers_and_four_of_each_other_tier(
    tmp_path: Path,
) -> None:
    domain = "domain:sales.orders"
    fields = {f"driver_{i}": [domain, "tier:driver"] for i in range(8)}
    fields |= {f"guard_{i}": [domain, "tier:guardrail"] for i in range(5)}
    fields |= {"star": [domain, "tier:north_star"], "diag": [domain, "tier:diagnostic"]}
    fields |= {
        "plan_driver": [domain, "tier:driver"],
        "brick": [domain, "tier:driver", "role:building_block"],
        "elsewhere": ["domain:returns", "tier:driver"],
    }
    blocks = blocks_of(tmp_path, fields)

    assert reading_time.area_cards(blocks, "sales") == 6 + 4 + 1 + 1
    assert reading_time.metrics_in_area(blocks, "sales") == 15
    assert reading_time.metrics_in_area(blocks, "returns") == 1


def test_area_minutes() -> None:
    # 30 s for the question and 20 s for the sum, then 10 s a card.
    assert reading_time.area_minutes(0) == 1
    assert reading_time.area_minutes(19) == 4
    assert reading_time.area_minutes(20) == 5
    # The caps give at most 6 + 3 * 4 cards, so the largest area still fits.
    assert reading_time.area_minutes(18) <= reading_time.AREA_LIMIT_MINUTES


def test_book_budget_passes_and_refuses(page_project: Path) -> None:
    write_guide(page_project, "start", [prose(1400)])
    write_guide(page_project, "second", [prose(800), {"naming": {}}])
    group = {"name": "Metrics Book", "book": True}

    write_shell(page_project, [{**group, "pages": ["guides/start", "guides/second"]}])
    found = [p for p in problems(page_project) if p.code == "pages.book_too_long"]

    assert len(found) == 1
    assert found[0].field == "groups.0.pages"
    assert found[0].value == {
        "total_minutes": 12.0,
        "guides": {"guides/start": 7.0, "guides/second": 5.0},
    }
    assert "11 minutes" in found[0].rule
    assert "Cut 1 minute: guides/start takes 7 minutes" in found[0].suggestion

    write_shell(page_project, [{**group, "pages": ["guides/start"]}])
    assert not [p for p in problems(page_project) if p.code == "pages.book_too_long"]
    # Another group's guides are not the book, and a dashboard is not a guide.
    write_shell(
        page_project,
        [
            {**group, "pages": ["guides/start"]},
            {"name": "More", "pages": ["guides/second"]},
        ],
    )
    assert not [p for p in problems(page_project) if p.code == "pages.book_too_long"]


def book_of(page_project: Path, first: int, second: int) -> list[Problem]:
    """Two guides of `first` and `second` seconds of prose, as the whole book."""
    write_guide(page_project, "start", [prose(first * 10 // 3)])
    write_guide(page_project, "second", [prose(second * 10 // 3)])
    write_shell(
        page_project,
        [
            {
                "name": "Metrics Book",
                "book": True,
                "pages": ["guides/start", "guides/second"],
            }
        ],
    )
    return [p for p in problems(page_project) if p.code == "pages.book_too_long"]


def test_book_budget_totals_exact_time_not_rounded_guides(
    page_project: Path,
) -> None:
    # 7.2 and 3.2 minutes are 10.4 together; rounded up one by one they were 12.
    assert book_of(page_project, 432, 192) == []

    # 7.8 and 3.4 minutes are 11.2 together, so 0.2 minutes over.
    found = book_of(page_project, 468, 204)

    assert len(found) == 1
    assert found[0].value == {
        "total_minutes": 11.2,
        "guides": {"guides/start": 7.8, "guides/second": 3.4},
    }
    assert "Cut 0.2 minutes: guides/start takes 7.8 minutes" in found[0].suggestion
    # The stored minutes still round up.
    catalog = json.loads(page_catalog_json(page_project))
    stored = {p["path"]: p.get("reading_minutes") for p in catalog["pages"]}
    assert (stored["guides/start"], stored["guides/second"]) == (8, 4)


def test_area_budget_passes_and_refuses(
    page_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    area = page_project / "semantic/areas/sales.yml"
    area.parent.mkdir(exist_ok=True)
    area.write_text("label: Sales\nquestion: Demand?\n")
    aml = page_project / "semantic/models/partners.aml"
    tags = "@tag('domain:sales.partners') @tag('tier:driver') "
    aml.write_text(
        aml.read_text().replace(
            "@tag('domain:sales.partners') metric number_of_partners { type: "
            "'number' }",
            f"{tags}metric second_partners {{ type: 'number' }} "
            f"{tags}metric number_of_partners {{ type: 'number' }}",
        )
    )
    assert "second_partners" in aml.read_text()
    assert not [p for p in problems(page_project) if p.code == "pages.area_too_long"]

    monkeypatch.setattr(reading_time, "AREA_LIMIT_MINUTES", 1)
    found = [p for p in problems(page_project) if p.code == "pages.area_too_long"]

    assert len(found) == 1
    assert found[0].path == area
    assert found[0].value == {"sales": 2}
    assert found[0].suggestion == "Show 1 card in the sales area instead of 2"


def test_area_budget_runs_without_a_shell(
    page_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (page_project / "shell.yml").unlink()
    area = page_project / "semantic/areas/sales.yml"
    area.parent.mkdir(exist_ok=True)
    area.write_text("label: Sales\nquestion: Demand?\n")
    aml = page_project / "semantic/models/partners.aml"
    tags = "@tag('domain:sales.partners') @tag('tier:driver') "
    aml.write_text(
        aml.read_text().replace(
            "@tag('domain:sales.partners') metric number_of_partners { type: "
            "'number' }",
            f"{tags}metric second_partners {{ type: 'number' }} "
            f"{tags}metric number_of_partners {{ type: 'number' }}",
        )
    )
    monkeypatch.setattr(reading_time, "AREA_LIMIT_MINUTES", 1)

    found = [p for p in problems(page_project) if p.code == "pages.area_too_long"]

    assert [p.value for p in found] == [{"sales": 2}]
    assert found[0].suggestion == "Show 1 card in the sales area instead of 2"


def test_catalog_carries_book_and_reading_minutes(page_project: Path) -> None:
    write_guide(
        page_project,
        "start",
        [prose(400), {"equation": {"metric": "number_of_partners"}}],
    )
    write_shell(
        page_project,
        [
            {"name": "Metrics Book", "book": True, "pages": ["guides/start"]},
            {"name": "Partners", "pages": ["partners/overview"]},
        ],
    )
    area = page_project / "semantic/areas/sales.yml"
    area.parent.mkdir(exist_ok=True)
    area.write_text("label: Sales\nquestion: Demand?\n")

    catalog = json.loads(page_catalog_json(page_project))

    assert [g.get("book") for g in catalog["shell"]["groups"]] == [True, None]
    pages = {page["path"]: page for page in catalog["pages"]}
    assert pages["guides/start"]["reading_minutes"] == 3
    assert "reading_minutes" not in pages["partners/overview"]
    assert [(a["name"], a["reading_minutes"]) for a in catalog["areas"]] == [
        ("sales", 1)
    ]


def test_catalog_refuses_a_second_book_group(page_project: Path) -> None:
    from metrics_book.output.refusal import RefusalError

    write_guide(page_project, "start", [prose(10)])
    write_shell(
        page_project,
        [
            {"name": "A", "book": True, "pages": ["guides/start"]},
            {"name": "B", "book": True, "pages": ["partners/overview"]},
        ],
    )

    with pytest.raises(RefusalError) as error:
        page_catalog_json(page_project)

    assert error.value.refusals[0].code == "pages.book_group_repeated"


def test_coverage_lists_what_no_guide_names(page_project: Path) -> None:
    (page_project / "semantic/models/partners.aml").write_text(
        metrics_aml(
            {
                "named_by_block": ["domain:sales.partners", "importance:high"],
                "named_in_prose": ["domain:sales.partners", "importance:low"],
                "high_gap": ["domain:sales.partners", "importance:high"],
                "critical_gap": ["domain:sales.partners", "importance:critical"],
                "plain_gap": ["domain:sales.partners"],
                "returns_gap": ["domain:returns.items", "importance:medium"],
                "plan_budget": ["domain:sales.partners", "importance:high"],
                "brick": ["domain:sales.partners", "role:building_block"],
            }
        )
    )
    write_guide(
        page_project,
        "start",
        [
            {"metric_card": {"metric": "named_by_block"}},
            {
                "prose": {
                    "text": "Read [it](/catalog/metrics/sales/named_in_prose) too."
                }
            },
        ],
    )
    write_shell(
        page_project,
        [{"name": "Metrics Book", "book": True, "pages": ["guides/start"]}],
    )

    result = CliRunner().invoke(app, ["book", "coverage", "--json"])

    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    assert document["ok"] is True
    assert document["book_group"] == "Metrics Book"
    assert document["guides"] == ["guides/start"]
    assert (document["metrics"], document["named"], document["unnamed"]) == (
        6,
        2,
        4,
    )
    assert document["areas"] == [
        {
            "area": "returns",
            "metrics": [{"metric": "returns_gap", "importance": "medium"}],
        },
        {
            "area": "sales",
            "metrics": [
                {"metric": "critical_gap", "importance": "critical"},
                {"metric": "high_gap", "importance": "high"},
                {"metric": "plain_gap", "importance": "none"},
            ],
        },
    ]


def test_coverage_reads_no_setting_of_a_custom_block_as_a_metric() -> None:
    settings = {
        "metric": "orders",
        "columns": ["profit"],
        "text": "[Margin](/catalog/metrics/sales/margin)",
    }
    assert named_metrics({"custom": {"metric": "sales", "settings": settings}}) == {
        "sales"
    }


def test_coverage_without_a_book_group_reports_every_metric(
    page_project: Path,
) -> None:
    result = CliRunner().invoke(app, ["book", "coverage", "--json"])

    assert result.exit_code == 0, result.output
    document = json.loads(result.output)
    assert document["book_group"] is None
    assert document["unnamed"] == document["metrics"] == 1
    assert "book: true" in document["suggestion"]


def test_coverage_refuses_a_malformed_tree_as_an_unusable_project(
    page_project: Path,
) -> None:
    tree = page_project / "semantic/metric_tree/sales/metric_tree.yml"
    tree.parent.mkdir(parents=True, exist_ok=True)
    tree.write_text("edges:\n  - parent: a\n    operator: sum\n")

    result = CliRunner().invoke(app, ["book", "coverage", "--json"])

    assert result.exit_code == 2, result.output
    assert json.loads(result.output)["refusals"][0]["code"] == "project.unusable"
    assert "metric_tree.yml" in result.output


def test_book_help_documents_coverage_and_the_budgets() -> None:
    result = CliRunner().invoke(app, ["book", "--help"])
    page = CliRunner().invoke(app, ["page", "--help"])

    assert "coverage" in result.output
    assert "pages.book_too_long" in result.output.replace("\n", "")
    flat = " ".join(page.output.split())
    for word in (
        "book: true",
        "bridge",
        "drivers",
        "pages.area_too_long",
        "11 minutes",
    ):
        assert word in flat


def test_coverage_counts_what_equation_bridge_and_drivers_show(
    page_project: Path,
) -> None:
    names = [
        "number_of_partners",
        "new_partners",
        "lost_partners",
        "sub_lost",
        "partner_groups",
        "partners_per_group",
        "partner_traffic",
        "untouched",
    ]
    (page_project / "semantic/models/partners.aml").write_text(
        metrics_aml({name: ["domain:sales.partners"] for name in names})
    )
    (page_project / "semantic/metric_tree/sales/metric_tree.yml").write_text(
        "roots: [number_of_partners]\n"
        "edges:\n"
        "  - parent: number_of_partners\n    operator: sum\n"
        "    children: [{ metric: new_partners }, { metric: lost_partners }]\n"
        "  - parent: lost_partners\n    operator: sum\n"
        "    children: [{ metric: sub_lost }]\n"
        "  - parent: number_of_partners\n    operator: product\n"
        "    children: [{ metric: partner_groups }, { metric: partners_per_group }]\n"
        "  - parent: number_of_partners\n    operator: influences\n"
        "    children: [{ metric: partner_traffic }]\n"
    )

    def unnamed(block: dict[str, object]) -> set[str]:
        write_guide(page_project, "start", [block])
        write_shell(
            page_project,
            [{"name": "Metrics Book", "book": True, "pages": ["guides/start"]}],
        )
        result = CliRunner().invoke(app, ["book", "coverage", "--json"])
        assert result.exit_code == 0, result.output
        return {
            m["metric"]
            for area in json.loads(result.output)["areas"]
            for m in area["metrics"]
        }

    everything = set(names)
    assert unnamed({"equation": {"metric": "sales.number_of_partners"}}) == (
        everything
        - {
            "number_of_partners",
            "new_partners",
            "lost_partners",
        }
    )
    # A bridge opens only its first positive term, so sub_lost under the
    # second term is not drawn and stays unnamed.
    assert unnamed({"bridge": {"metric": "number_of_partners"}}) == (
        everything - {"number_of_partners", "new_partners", "lost_partners"}
    )
    assert unnamed({"drivers": {"metric": "number_of_partners"}}) == (
        everything
        - {
            "number_of_partners",
            "partner_groups",
            "partners_per_group",
            "partner_traffic",
        }
    )


@pytest.mark.parametrize(
    ("path", "reserved"),
    [
        ("book", True),
        ("book/areas/sales", True),
        ("book/areas/sales_and_more", True),
        ("book/other", False),
        ("book/areas/Sales", False),
        ("guides/book", False),
    ],
)
def test_the_book_paths_are_reserved(
    page_project: Path, path: str, reserved: bool
) -> None:
    page = page_project / "pages" / f"{path}.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text("page: Mine\nsections: []\n")

    found = [p for p in problems(page_project) if p.code == "pages.reserved_path"]

    if not reserved:
        assert found == []
        return
    assert [(p.field, p.value) for p in found] == [("page", path)]
    assert "the app's own: the Metrics Book and Guides" in found[0].rule
    assert "guides/" in found[0].suggestion
