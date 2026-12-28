import json
from dataclasses import replace
from functools import partial
from pathlib import Path

import pytest

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.semantic_rules.__main__ import main, run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem

from .semantic_rules_support import project_root, write_files

DESCRIPTION = (
    "**Definition:** A business measure.\n"
    "**Question:** To understand the business.\n"
    "**Formula:** Sum the rows."
)
TAGS = (
    "domain:sales",
    "tier:diagnostic",
    "direction:neutral",
    "rollup:sum",
    "importance:medium",
)


def metric(name: str, unit: str = "quantity", *tags: str) -> str:
    tagged = "".join(f"@tag({tag!r}) " for tag in (*TAGS, f"unit:{unit}", *tags))
    return (
        f"{tagged}metric {name} {{ label: {name.replace('_', ' ').capitalize()!r} "
        f"description: {DESCRIPTION!r} definition: @aql 1 ;; }}\n"
    )


def dimension(name: str, type_: str) -> str:
    return f"dimension {name} {{ label: {name.replace('_', ' ')!r} type: {type_!r} }}"


def dataset(text: str, name: str = "sales") -> str:
    return f"Dataset {name} {{\n{text}\n}}"


def check(root: Path, text: str, conventions: Conventions = DEFAULTS) -> list[Problem]:
    write_files(root, {"datasets/sales.aml": dataset(text)})
    return run_rules(root, conventions=conventions)


@pytest.mark.parametrize(
    "rule_id,conventions,breaking,passing",
    [
        (
            "metrics.money_endings",
            Conventions(money_endings=("_net",)),
            metric("sales", "money"),
            metric("sales_net_eur", "money"),
        ),
        (
            "metrics.period_words",
            Conventions(period_words=("sidste_aar",)),
            metric("sales_sidste_aar"),
            metric("sales_sidste_aars"),
        ),
        (
            "metrics.count_prefix",
            Conventions(count_prefix="antal_"),
            metric("antal_ordrer"),
            metric("antal_ordrer", "count"),
        ),
        (
            "metrics.latest_prefix",
            Conventions(latest_prefix="seneste_"),
            metric("seneste_ordrer"),
            metric("seneste_ordrer", "quantity", "rollup:last").replace(
                "@tag('rollup:sum') ", ""
            ),
        ),
        (
            "metrics.opening_prefix",
            Conventions(opening_prefix="foerste_"),
            metric("foerste_ordrer"),
            metric("foerste_ordrer", "quantity", "rollup:first").replace(
                "@tag('rollup:sum') ", ""
            ),
        ),
        (
            "metrics.rate_suffix",
            Conventions(rate_suffix="_andel"),
            metric("retur_andel_varer"),
            metric("retur_andel_varer", "rate"),
        ),
        (
            "metrics.ratio_suffix",
            Conventions(ratio_suffix="_forhold"),
            metric("retur_forhold"),
            metric("retur_forhold", "ratio"),
        ),
        (
            "columns.boolean_prefixes",
            Conventions(boolean_prefixes=("er_",)),
            dimension("aktiv", "truefalse"),
            dimension("er_aktiv", "truefalse"),
        ),
        (
            "columns.boolean_prefixes",
            Conventions(boolean_prefixes=("er_",)),
            dimension("er_aktiv", "text"),
            dimension("aktiv", "text"),
        ),
        (
            "columns.date_suffix",
            Conventions(date_suffix="_dato"),
            dimension("ordre_date", "date"),
            dimension("ordre_dato", "date"),
        ),
        (
            "columns.timestamp_suffix",
            Conventions(timestamp_suffix="_tid"),
            dimension("ordre_timestamp", "datetime"),
            dimension("ordre_tid", "datetime"),
        ),
        (
            "semantic.label_matches_name",
            DEFAULTS,
            dimension("channel", "text").replace("'channel'", "'Wrong'"),
            dimension("channel", "text"),
        ),
        (
            "semantic.look_alike_links",
            DEFAULTS,
            metric("net_sales") + metric("gross_sales"),
            metric("net_sales").replace(
                "Sum the rows.",
                r"Sum the rows.\n**Use instead:** "
                "[gross sales](/catalog/metrics/sales/gross_sales): all",
            )
            + metric("gross_sales").replace(
                "Sum the rows.",
                r"Sum the rows.\n**Use instead:** "
                "[net sales](/catalog/metrics/sales/net_sales): net",
            ),
        ),
    ],
)
def test_each_setting_and_off_entry(
    tmp_path: Path, rule_id: str, conventions: Conventions, breaking: str, passing: str
) -> None:
    root = tmp_path / "semantic"
    found = check(root, breaking, conventions)
    assert found and {p.rule_id for p in found} == {rule_id}
    assert check(root, passing, conventions) == []
    assert check(root, breaking, replace(conventions, off=frozenset({rule_id}))) == []
    exceptions = Exceptions(
        tuple(
            ExceptionRecord(rule_id, "Legacy", name=f"{field.owner}.{field.name}")
            for block in read_repo(root)
            for field in block.fields
        )
    )
    assert run_rules(root, conventions=conventions, exceptions=exceptions) == []
    assert len(exceptions.matched) == len(exceptions.records)


@pytest.mark.parametrize(
    "tags,count",
    [
        ((), 0),
        (("steward:ops",), 1),
        (("steward:ops", "steward:finance"), 2),
        (("steward:ops", "steward:ops"), 2),
    ],
)
def test_required_tags_count_each_key_once(
    tmp_path: Path, tags: tuple[str, ...], count: int
) -> None:
    found = check(
        tmp_path / "semantic",
        metric("orders", "count", *tags),
        Conventions(required_tags=("steward",)),
    )
    assert [p.rule_id for p in found] == (
        [] if count == 1 else ["metrics.required_tags"]
    )
    if found:
        assert found[0].field == "tags"
        assert f"it has {count}" in found[0].what


@pytest.mark.parametrize(
    "name,unit",
    [
        ("sales_net_more", "money"),
        ("sales_net_sales_net", "money"),
        ("sales_net_more", "quantity"),
        ("sales_net_euro", "money"),
        ("sales_net_eur_more", "money"),
        ("sales_net_local_more", "money"),
        ("sales_local", "money"),
    ],
)
def test_money_ending_only_at_the_end(tmp_path: Path, name: str, unit: str) -> None:
    found = check(
        tmp_path / "semantic", metric(name, unit), Conventions(money_endings=("_net",))
    )
    assert [p.rule_id for p in found] == ["metrics.money_endings"]


@pytest.mark.parametrize(
    "name",
    ["xantal_orders", "orders_forhold_items", "orders_andeling", "sidste_aars_sales"],
)
def test_matching_boundaries(tmp_path: Path, name: str) -> None:
    conventions = Conventions(
        count_prefix="antal_",
        ratio_suffix="_forhold",
        rate_suffix="_andel",
        period_words=("sidste_aar",),
    )
    assert check(tmp_path / "semantic", metric(name), conventions) == []


def test_folds_stop_words_and_configured_naming_words(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    text = (
        metric("antal_ordrer", "count")
        + metric("antal_kunder", "count")
        + metric("omsaetning_af_varer_moms", "money")
        + metric("omsaetning_af_produkter_moms", "money")
    )
    text = text.replace("Omsaetning", "Omsætning")
    assert check(root, text)
    conventions = Conventions(
        count_prefix="antal_",
        label_folds={"æ": "ae"},
        label_stop_words=("omsaetning", "af"),
        money_endings=("_moms",),
    )
    assert check(root, text, conventions) == []
    for changed in (
        replace(conventions, label_folds={}),
        replace(conventions, label_stop_words=()),
        replace(conventions, count_prefix="number_of_"),
    ):
        assert check(root, text, changed)


def test_label_off_keeps_required_label_and_snake_case(tmp_path: Path) -> None:
    text = dimension("channel", "text").replace("label: 'channel' ", "")
    conventions = Conventions(off=frozenset({"semantic.label_matches_name"}))
    assert "has no label" in check(tmp_path / "semantic", text, conventions)[0].what
    found = check(tmp_path / "semantic", dimension("BadName", "text"), conventions)
    assert "snake_case" in found[0].what


def test_default_files_keep_defaults_and_look_alikes_stay_in_group(
    tmp_path: Path,
) -> None:
    root = tmp_path / "semantic"
    locked = "semantic/datasets/locked.aml"
    write_files(
        root,
        {
            "datasets/locked.aml": dataset(
                metric("number_of_sales", "count"), "locked"
            ),
            "datasets/own.aml": dataset(
                metric("antal_sales", "count", "owner:ops"), "own"
            ),
        },
    )
    conventions = Conventions(
        count_prefix="antal_",
        required_tags=("owner",),
        label_stop_words=("number", "of"),
    )
    run = partial(
        run_rules, root, conventions=conventions, default_style=frozenset({locked})
    )
    assert run(house_style=True) == []
    assert run()
    write_files(root, {"datasets/new.aml": dataset(metric("antal_returns"), "new")})
    assert {p.rule_id for p in run(house_style=True)} == {
        "metrics.count_prefix",
        "metrics.required_tags",
    }


def test_groups_keep_global_keys_links_and_terms(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    write_files(
        root,
        {
            "datasets/a.aml": dataset(metric("orders", "count"), "a"),
            "datasets/b.aml": dataset(metric("orders", "count"), "b"),
        },
    )
    write_files(
        tmp_path / "terms",
        {
            "omsaetning.md": (
                "---\nname: Omsætning\naliases: [Omsætning]\n"
                "related: [a.orders, b.orders]\nowner: data@example.com\n---\nRevenue."
            )
        },
    )
    found = run_rules(
        root,
        conventions=Conventions(label_folds={"æ": "ae"}),
        default_style=frozenset({"semantic/datasets/a.aml"}),
        house_style=True,
    )
    assert [p.code for p in found] == ["duplicate_metric_key"] * 2


def test_entry_point_passes_conventions_and_keeps_json_keys(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project_root(tmp_path)
    root = tmp_path / "semantic"
    check(root, metric("antal_ordrer"))
    assert (
        main(
            [str(root)],
            conventions=Conventions(count_prefix="antal_"),
            house_style=True,
        )
        == 1
    )
    (finding,) = map(json.loads, capsys.readouterr().out.splitlines())
    assert finding["rule_id"] == "metrics.count_prefix"
    assert main([str(root)]) == 0
    assert capsys.readouterr().out == ""
    check(root, metric("number_of_orders"))
    assert main([str(root)]) == 1
    (legacy,) = map(json.loads, capsys.readouterr().out.splitlines())
    assert set(legacy) == set(finding) - {"rule_id", "name"}


def test_entry_loads_exceptions_and_reports_waived_findings_once(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "semantic"
    project_root(tmp_path)
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nexceptions:\n  - rule: metrics.count_prefix\n"
        "    name: sales.number_of_orders\n    reason: Legacy name\n"
    )
    check(root, metric("number_of_orders") + metric("number_of_returns"))
    assert main([str(root)]) == 1
    records = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [r for r in records if "exception_matched" in r] == [
        {
            "exception_matched": {
                "rule": "metrics.count_prefix",
                "name": "sales.number_of_orders",
            }
        }
    ]
    assert [r["rule_id"] for r in records if "rule_id" in r] == ["metrics.count_prefix"]
    check(root, metric("number_of_orders", "count"))
    assert main([str(root)]) == 0
    assert capsys.readouterr().out == ""


def test_house_style_parse_failure_is_one_json_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "semantic"
    project_root(tmp_path)
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    write_files(root, {"datasets/broken.aml": "Dataset broken {"})
    assert main([str(root)]) == 1
    assert set(json.loads(capsys.readouterr().out)) == {"could_not_run"}


def test_default_aml_ignores_exceptions_and_house_symlink_keeps_house_style(
    tmp_path: Path,
) -> None:
    root = tmp_path / "semantic"
    write_files(root, {"locked.aml": dataset(metric("number_of_orders"))})
    exceptions = Exceptions(
        (
            ExceptionRecord(
                "metrics.count_prefix", "Legacy", name="sales.number_of_orders"
            ),
        )
    )
    options = dict(
        default_style=frozenset({"semantic/locked.aml"}),
        conventions=Conventions(count_prefix="count_", required_tags=("owner",)),
        exceptions=exceptions,
    )
    assert [p.rule_id for p in run_rules(root, **options)] == ["metrics.count_prefix"]
    assert not exceptions.matched
    (root / "locked.aml").write_text(dataset(metric("number_of_orders", "count")))
    (root / "own.aml").symlink_to(root / "locked.aml")
    assert any(
        p.path.name == "own.aml" and p.rule_id == "metrics.required_tags"
        for p in run_rules(root, **(options | {"exceptions": Exceptions()}))
    )


def test_semantic_folder_symlinks_refuse_because_anfra_staging_follows_them(
    tmp_path: Path,
) -> None:
    from metrics_book.anfra_check.check import stage
    from metrics_book.semantic_rules.aml import AmlReadError

    root = write_files(tmp_path / "semantic", {})
    target = write_files(tmp_path / "external", {"hidden.aml": "Dataset sales {}"})
    (root / "linked").symlink_to(target, target_is_directory=True)
    stage(root, tmp_path / "staged")
    assert (tmp_path / "staged/linked/hidden.aml").is_file()
    with pytest.raises(AmlReadError, match="symlinked folder"):
        read_repo(root)


@pytest.mark.parametrize(
    "name",
    [
        "total_net_sales_excl_vat",
        "total_net_sales_excl_vat_eur",
        "total_net_sales_excl_vat_local",
        # Any three letters still read as a currency code, as before.
        "total_net_sales_excl_vat_lcy",
    ],
)
def test_money_ending_takes_a_currency_code_or_local(tmp_path: Path, name: str) -> None:
    found = check(tmp_path / "semantic", metric(name, "money"), Conventions())
    assert "metrics.money_endings" not in [p.rule_id for p in found]


@pytest.mark.parametrize(
    "name",
    ["total_net_sales_excl_vat_localx", "total_net_sales_excl_vat_local_eur"],
)
def test_money_ending_refuses_more_after_local(tmp_path: Path, name: str) -> None:
    found = check(tmp_path / "semantic", metric(name, "money"), Conventions())
    assert [p.rule_id for p in found] == ["metrics.money_endings"]
