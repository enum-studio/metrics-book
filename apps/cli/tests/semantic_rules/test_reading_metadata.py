import json
from pathlib import Path

import pytest

from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem, check_aml, section_warnings

from .semantic_rules_support import project_root

ORDERS = "[Orders](/catalog/metrics/sales/number_of_orders)"
RETURNS = "[Returns](/catalog/metrics/sales/number_of_returns)"
MISSING = "[Missing](/catalog/metrics/sales/missing)"
SHAPE = (
    "**Definition:** Orders placed.\n**Question:** To see demand.\n"
    "**Formula:** Count orders."
)


def findings(
    tmp_path: Path,
    extra: str = "",
    tags: str = "",
    *,
    conventions: Conventions = DEFAULTS,
) -> list[Problem]:
    root = tmp_path / "semantic"
    root.mkdir(exist_ok=True)
    (root / "sales.aml").write_text(
        "Model orders { dimension channel { label: 'Channel' type: 'text' } }\n"
        "Dataset sales { models: [orders]\n"
        "@tag('domain:sales.orders') @tag('unit:count') @tag('tier:driver') "
        "@tag('direction:neutral') @tag('rollup:sum') "
        + tags
        + "metric number_of_orders { label: 'Number of orders' type: 'number' "
        f"description: {json.dumps(SHAPE + extra, ensure_ascii=False)} "
        "definition: @aql 1 ;; } }"
    )
    return check_aml(root, read_repo(root), conventions=conventions)


def test_importance_required_and_convention_can_disable_it(tmp_path: Path) -> None:
    found = findings(tmp_path)
    assert [p.code for p in found] == ["semantic.importance_required"]
    assert found[0].rule_id == "metrics.importance"
    assert not findings(tmp_path, conventions=Conventions(off=("metrics.importance",)))
    assert not findings(tmp_path, tags="@tag('role:building_block') ")


@pytest.mark.parametrize("tags", ["importance:urgent", "owner:bad.team", "role:helper"])
def test_reading_tags_refuse_bad_values(tmp_path: Path, tags: str) -> None:
    found = findings(tmp_path, tags=f"@tag('importance:high') @tag('{tags}') ")
    assert any(p.code == "semantic.tag_value" and p.value == tags for p in found)
    assert all(p.field and p.rule and p.suggestion for p in found)


@pytest.mark.parametrize(
    "tag", ["importance:high", "owner:finance", "role:building_block"]
)
def test_reading_tags_appear_at_most_once(tmp_path: Path, tag: str) -> None:
    found = findings(tmp_path, tags=f"@tag('{tag}') @tag('{tag}') ")
    assert any(p.code == "semantic.tag_count" for p in found)


@pytest.mark.parametrize(
    "extra,code",
    [
        ("\n**Who may see it:** Everyone.", "semantic.section_generated"),
        ("\n**Where it sits:** Sales.", "semantic.section_generated"),
        ("\n**Watch out:**", "semantic.section_form"),
        ("\n**Left out:**", "semantic.section_form"),
        ("\n**Also called:** Orders\n**Watch out:** A.", "semantic.section_form"),
        ("\n**Watch out:** A.\n**Watch out:** B.", "semantic.section_form"),
        (
            f"\n**Left out:** {ORDERS}",
            "semantic.left_out_form",
        ),
        ("\n**Left out:** shipping,\nVAT", "semantic.left_out_form"),
        ("\n**Also called:** Orders,, Purchases", "semantic.section_aliases"),
        (
            f"\n**Also called:** {ORDERS}",
            "semantic.section_aliases",
        ),
        ("\n**Short name:** ~~Sales~~", "semantic.section_short_name"),
        ("\n**Short name:** ~Sales~", "semantic.section_short_name"),
        ("\n**Short name:** _Sales_", "semantic.section_short_name"),
        ("\n**Short name:** `Sales`", "semantic.section_short_name"),
        ("\n**Short name:** Orders, Buys", "semantic.section_short_name"),
        (
            f"\n**Short name:** {ORDERS}",
            "semantic.section_short_name",
        ),
        (f"\n**Short name:** {'O' * 31}", "semantic.section_short_name"),
        # The api refuses a label with a character nobody sees.
        ("\n**Short name:** Or\u00adders", "semantic.section_short_name"),
        ("\n**Also called:** Buys\n**Short name:** Orders", "semantic.section_form"),
        ("\n**Use instead:** Something else.", "semantic.section_comparison"),
        (
            f"\n**Use instead:** {MISSING}",
            "semantic.section_comparison",
        ),
        (
            f"\n**When it moves:** {MISSING}: upwards, a",
            "semantic.moves_with_form",
        ),
        # A second line would be cut off from the metric it is about.
        (
            f"\n**When it moves:**\n- {MISSING}: same way, more of them\n  are made",
            "semantic.moves_with_form",
        ),
        (
            f"\n**When it moves:**\n- {MISSING}: same way, more of them\nare made",
            "semantic.moves_with_form",
        ),
        ("\n**Read it by:** chanel", "semantic.read_it_by_unknown"),
        (
            "\n**Watch out:** [Channel](/catalog/terms/dimension:orders.chanel)",
            "semantic.section_link_unknown",
        ),
        (
            "\n**Watch out:** [Cohort](/catalog/terms/term:cohrt)",
            "semantic.section_link_unknown",
        ),
    ],
)
def test_optional_section_refusals(tmp_path: Path, extra: str, code: str) -> None:
    found = findings(tmp_path, extra, "@tag('importance:high') ")
    assert code in [p.code for p in found]
    if code == "semantic.read_it_by_unknown":
        assert next(p for p in found if p.code == code).suggestion == "channel"


def test_reading_sections_and_dataset_dimensions_pass(tmp_path: Path) -> None:
    assert not findings(
        tmp_path,
        "\n**Decision:** Demand.\n**Left out:** returns, test orders"
        "\n**Watch out:** Counts only."
        f"\n**Short name:** {'O' * 30}"
        "\n**Also called:** Orders, Purchases"
        "\n**Read it by:** channel",
        "@tag('importance:high') @tag('owner:finance') ",
    )


def test_project_short_name_section_keeps_its_order_and_rich_text(
    tmp_path: Path,
) -> None:
    assert not findings(
        tmp_path,
        "\n**Also called:** Orders"
        "\n**Short name:** A **long** note about the team's terminology.",
        "@tag('importance:high') ",
        conventions=Conventions(metric_labels=("Short name",)),
    )


def test_short_name_keeps_plain_punctuation_and_internal_underscores(
    tmp_path: Path,
) -> None:
    assert not findings(
        tmp_path, "\n**Short name:** Net_sales (~10%)", "@tag('importance:high') "
    )


def two_metrics(tmp_path: Path, extra: str, other: str = "") -> list[Problem]:
    """number_of_orders described with extra, beside number_of_returns, which
    other describes."""
    findings(tmp_path, extra, "@tag('importance:high') ")
    path = tmp_path / "semantic/sales.aml"
    original = path.read_text()
    second = original[original.index("@tag('domain:") :].rsplit("}", 1)[0]
    second = second.replace(
        json.dumps(SHAPE + extra, ensure_ascii=False),
        json.dumps(SHAPE + other, ensure_ascii=False),
    )
    second = second.replace("number_of_orders {", "number_of_returns {")
    second = second.replace("Number of orders", "Number of returns")
    path.write_text(original[:-1] + second + "}")
    return check_aml(path.parent, read_repo(path.parent))


USE_RETURNS = f"\n**Use instead:** {RETURNS}: what came back"
USE_ORDERS = f"\n**Use instead:** {ORDERS}: what was bought"


def test_when_it_moves_takes_what_to_check_before_its_lines(tmp_path: Path) -> None:
    moves = (
        "\n**When it moves:** Check the channel first."
        f"\n- {RETURNS}: opposite way, fewer are kept."
    )
    assert not two_metrics(tmp_path, USE_RETURNS + moves, USE_ORDERS)


def test_use_instead_names_each_metric_once(tmp_path: Path) -> None:
    lines = (
        f"\n**Use instead:**\n- {RETURNS}: what came back\n- {RETURNS}: the same again"
    )
    (found,) = two_metrics(tmp_path, lines, USE_ORDERS)

    assert found.code == "semantic.section_comparison"
    assert found.suggestion == "Keep one line for number_of_returns"


def test_moves_with_pair_is_written_once(tmp_path: Path) -> None:
    found = two_metrics(
        tmp_path,
        USE_RETURNS + f"\n**When it moves:** {RETURNS}: same way, volume",
        USE_ORDERS + f"\n**When it moves:** {ORDERS}: same way, volume",
    )
    assert [p.code for p in found] == ["semantic.moves_with_twice"]


def test_section_form_puts_the_fix_in_the_suggestion(tmp_path: Path) -> None:
    found = findings(tmp_path, "\n**Aliases:** Orders", "@tag('importance:high') ")
    problem = next(p for p in found if p.code == "semantic.section_form")
    assert problem.suggestion == "move the content into **Also called:**"
    assert problem.value == "Orders"
    assert "Aliases" not in problem.rule
    found = findings(
        tmp_path,
        "\n**Watch out:** A.\n**Decision:** B.",
        "@tag('importance:high') ",
    )
    problem = next(p for p in found if p.code == "semantic.section_form")
    assert "Formula must be last" not in problem.suggestion
    assert "Decision" in problem.suggestion
    assert problem.rule == (
        "A description holds the three required sections, then the optional "
        "ones once each, in order, with text"
    )


def test_moves_with_names_each_metric_once(tmp_path: Path) -> None:
    found = findings(
        tmp_path,
        f"\n**When it moves:** {ORDERS}: same way, volume\n{ORDERS}: either way, again",
        "@tag('importance:high') ",
    )
    codes = [p.code for p in found]
    assert codes.count("semantic.moves_with_repeated") == 1
    assert "semantic.moves_with_twice" not in codes


def test_metric_in_a_model_block_does_not_crash_read_it_by(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "sales.aml").write_text(
        "Model orders { dimension channel { label: 'Channel' type: 'text' }\n"
        "@tag('importance:high')\n"
        "metric number_of_orders { label: 'Number of orders' type: 'number' "
        f"description: {SHAPE + chr(10) + '**Read it by:** nothing'!r} "
        "definition: @aql 1 ;; } }"
    )
    check_aml(root, read_repo(root), conventions=DEFAULTS)


WRITTEN = (
    "\n**Decision:** Staffing.\n**Watch out:** Late orders arrive later."
    "\n**When it moves:** After a sale."
    f"\n- {ORDERS}: same way, itself."
)


def section_findings(tmp_path: Path, extra: str, tags: str) -> list[Problem]:
    findings(tmp_path, extra, tags)
    root = tmp_path / "semantic"
    return list(section_warnings(root, read_repo(root)))


@pytest.mark.parametrize("importance", ["critical", "high"])
def test_section_missing_warns_for_a_critical_or_high_metric(
    tmp_path: Path, importance: str
) -> None:
    found = section_findings(tmp_path, "", f"@tag('importance:{importance}') ")

    assert [p.code for p in found] == ["semantic.section_missing"]
    assert found[0].severity == "warning"
    assert found[0].field == "description"
    assert found[0].value == ["Decision", "Watch out", "When it moves"]
    assert found[0].rule and found[0].suggestion
    assert found[0].name == "sales.number_of_orders"


def test_section_missing_names_only_the_sections_not_written(tmp_path: Path) -> None:
    extra = "\n**Decision:** Staffing."
    found = section_findings(tmp_path, extra, "@tag('importance:high') ")

    assert found[0].value == ["Watch out", "When it moves"]
    assert found[0].suggestion == "Write **Watch out:** in the description"


def test_section_missing_is_quiet_when_written_or_not_important(
    tmp_path: Path,
) -> None:
    assert not section_findings(tmp_path, WRITTEN, "@tag('importance:critical') ")
    assert not section_findings(tmp_path, "", "@tag('importance:medium') ")
    assert not section_findings(tmp_path, "", "@tag('importance:low') ")
    assert not section_findings(tmp_path, "", "@tag('role:building_block') ")


def test_section_missing_warns_without_failing_the_run(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    findings(tmp_path, "", "@tag('importance:high') ")
    project_root(tmp_path)
    aml = tmp_path / "semantic/sales.aml"
    aml.write_text(aml.read_text().replace("tier:driver", "tier:diagnostic"))

    assert main([str(tmp_path / "semantic")]) == 0
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [(p["code"], p["severity"]) for p in lines] == [
        ("semantic.section_missing", "warning")
    ]
