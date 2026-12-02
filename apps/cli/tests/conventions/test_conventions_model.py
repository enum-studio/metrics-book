from dataclasses import fields, replace
from pathlib import Path

from metrics_book.conventions.model import DEFAULTS, FIXED_RULES, RULES, Conventions
from metrics_book.dbt_rules.rules import (
    catalog_failures,
    column_problem,
    manifest_failures,
)
from metrics_book.semantic_rules.aml import read_aml
from metrics_book.semantic_rules.rules import check_aml, metric_sentences
from metrics_book.semantic_rules.terms import check_terms


def test_rule_data_covers_both_spec_tables() -> None:
    spec = (
        Path(__file__).resolve().parents[4]
        / "docs/specs/2026-11-18-project-conventions.md"
    ).read_text()
    changeable, fixed = spec.split("## What a project can change", 1)[1].split(
        "## What stays fixed", 1
    )
    rows = [
        line.split(" | ")[0].removeprefix("| ").strip("`")
        for line in changeable.splitlines()
        if line.startswith("| `") and len(line.split("|")) == 7
    ]
    assert {rule.id for rule in RULES} == set(rows)
    expected = {}
    for line in fixed.split("Every other rule", 1)[0].splitlines():
        if line.startswith("| `"):
            ids, text, reason = line.removeprefix("| ").removesuffix(" |").split(" | ")
            expected.update({key.strip("`"): (text, reason) for key in ids.split(", ")})
    assert {rule.id: (rule.rule, rule.reason) for rule in FIXED_RULES} == expected


def test_column_rules_use_one_value_and_report_ids() -> None:
    custom = replace(
        DEFAULTS,
        boolean_prefixes=("er_",),
        date_suffix="_dato",
        timestamp_suffix="_tid",
        model_prefixes={
            "staging": ("src_",),
            "intermediate": ("prep_",),
            "marts": ("fact_",),
        },
    )
    for name, kind in (
        ("er_aktiv", "boolean"),
        ("ordre_dato", "date"),
        ("ordre_tid", "timestamp"),
    ):
        assert column_problem(name, kind, conventions=custom) is None
        assert column_problem(name, kind) is not None
    off = replace(DEFAULTS, off=frozenset({"columns.date_suffix"}))
    assert column_problem("created", "date", conventions=off) is None
    node = dict(
        name="fact_orders__orders",
        alias="orders",
        unique_id="orders",
        package_name="acme",
        resource_type="model",
        original_file_path="models/orders/marts/fact_orders__orders.sql",
        tags=[],
        contract={"enforced": True},
        columns={"paid": {"name": "paid", "data_type": "bool"}},
    )
    manifest = {
        "metadata": {"project_name": "acme"},
        "nodes": {"orders": node},
        "unit_tests": {},
    }
    found = manifest_failures(manifest, Path("."), conventions=custom)
    assert [(f.subject, f.rule_id) for f in found] == [
        ("fact_orders__orders", None),
        ("fact_orders__orders.paid", "columns.boolean_prefixes"),
    ]
    catalog = {
        "nodes": {"orders": {"columns": {"paid": {"name": "paid", "type": "bool"}}}}
    }
    built = catalog_failures(manifest, catalog, Path("."), conventions=custom)
    assert built[0].rule_id == "columns.boolean_prefixes"


def test_semantic_findings_keep_rule_ids_and_literal_patterns(tmp_path: Path) -> None:
    path = tmp_path / "semantic/models/orders.aml"
    path.parent.mkdir(parents=True)
    path.write_text(
        "Model orders { dimension active { label: 'Different' type: 'truefalse' } }"
    )
    blocks = read_aml(path)
    assert {p.rule_id for p in check_aml(path.parent.parent, blocks)} == {
        "columns.boolean_prefixes",
        "semantic.label_matches_name",
    }
    custom = replace(
        DEFAULTS,
        boolean_prefixes=("active",),
        off=frozenset({"semantic.label_matches_name"}),
    )
    assert check_aml(path.parent.parent, blocks, conventions=custom) == []

    path.write_text(
        "Dataset sales { metric numberXof_orders { label: 'NumberXof orders' } }"
    )
    metric = read_aml(path)[0].fields[0]
    custom = replace(DEFAULTS, count_prefix="number.of_")
    assert not any(
        "unit:count" in sentence
        for _, sentence, _ in metric_sentences(metric, [metric], conventions=custom)
    )


def test_folds_reach_labels_and_term_file_names(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    root.mkdir()
    path = root / "orders.aml"
    path.write_text(
        "Model orders { dimension omsaetning { label: 'Omsætning' type: 'text' } }"
    )
    blocks = read_aml(path)
    custom = replace(DEFAULTS, label_folds={"æ": "ae"})
    assert [p.rule_id for p in check_aml(root, blocks)] == [
        "semantic.label_matches_name"
    ]
    assert check_aml(root, blocks, conventions=custom) == []
    terms = tmp_path / "terms"
    terms.mkdir()
    (terms / "omsaetning.md").write_text(
        "---\nname: Omsætning\naliases: [Omsætning]\nrelated: []\n"
        "owner: data@example.com\n---\nSales before returns.\n"
    )
    assert "file name must be oms_tning.md" in check_terms(root, [])[0].what
    assert check_terms(root, [], conventions=custom) == []


def test_naming_words_are_cached_and_derived() -> None:
    assert DEFAULTS.naming_words is DEFAULTS.naming_words
    custom = replace(
        DEFAULTS,
        count_prefix="antal_",
        latest_prefix="nyeste_",
        opening_prefix="aabning_",
        rate_suffix="_andel",
        ratio_suffix="_forhold",
        money_endings=("_uden_moms",),
        label_stop_words=("custom_stop",),
    )
    expected = "antal nyeste aabning andel forhold uden moms custom_stop"
    assert set(expected.split()) <= custom.naming_words
    replaced = "number of latest opening rate ratio excl incl vat"
    assert set(replaced.split()).isdisjoint(custom.naming_words)


def test_off_only_rules_have_no_second_value() -> None:
    off_only = {rule.id.split(".")[1] for rule in RULES if rule.kind == "off_only"}
    assert off_only.isdisjoint(field.name for field in fields(Conventions))


def test_rule_metadata_names_real_standard_sections() -> None:
    standards = Path(__file__).resolve().parents[4] / "docs/standards"
    for rule in RULES:
        for file, heading in rule.overrides:
            headings = {
                line.lstrip("# ")
                for line in (standards / file).read_text().splitlines()
                if line.startswith("#")
            }
            assert heading in headings, (rule.id, file, heading)
        assert rule.overrides


def test_conventions_copy_caller_owned_prefixes() -> None:
    prefixes = {"staging": ("src_",)}
    custom = Conventions(model_prefixes=prefixes)
    prefixes["staging"] = ("changed_",)
    assert custom.model_prefixes["staging"] == ("src_",)
