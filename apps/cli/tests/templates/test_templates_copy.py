import json
import shutil
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from cli_support import read_aml
from templates_support import (
    install,
    lock_files,
    run_templates,
    small_library,
    snapshot,
)

from metrics_book.conventions.model import DEFAULTS
from metrics_book.project.domain_uses import Use, term_uses
from metrics_book.templates.copy import suggested_name

ORDERS_MODEL = """\
@tag('template:ecommerce@1')
Model fct_orders {
  type: 'table'
  label: 'Orders'
  data_source_name: 'serve'
  table_name: '"marts"."fct_orders"'

  dimension order_id {
    label: 'Order ID'
    type: 'text'
    definition: @sql {{ #SOURCE.order_id }};;
  }

  @tag('term')
  @tag('template:ecommerce@1')
  dimension is_cancelled_order {
    label: 'Is cancelled order'
    type: 'truefalse'
    definition: @sql {{ #SOURCE.is_cancelled_order }};;
  }

  measure total_net_sales_excl_vat {
    hidden: true
    type: 'number'
    definition: @aql sum(fct_orders.net_sales) ;;
  }

  measure number_of_orders {
    hidden: true
    type: 'number'
    definition: @aql count(fct_orders.order_id) ;;
  }
}
"""
SALES_DATASET = """\
@tag('template:ecommerce@1')
Dataset ecommerce_sales {
  label: 'Sales'
  data_source_name: 'serve'
  models: [fct_orders]

  @tag('domain:sales')
  @tag('template:ecommerce@1')
  metric total_net_sales_excl_vat {
    label: 'Total net sales excl VAT'
    type: 'number'
    definition: @aql fct_orders.total_net_sales_excl_vat ;;
  }

  @tag('domain:sales')
  @tag('template:ecommerce@1')
  metric number_of_orders {
    label: 'Number of orders'
    type: 'number'
    definition: @aql fct_orders.number_of_orders ;;
  }

  @tag('domain:sales')
  @tag('template:ecommerce@1')
  metric average_order_value_excl_vat {
    label: 'Average order value excl VAT'
    type: 'number'
    definition: @aql safe_divide(total_net_sales_excl_vat, number_of_orders) ;;
  }
}
"""
PROFIT_DATASET = """\
@tag('template:ecommerce@1')
Dataset ecommerce_profit {
  label: 'Profit'
  models: [fct_orders]

  @tag('template:ecommerce@1')
  metric number_of_orders {
    label: 'Number of orders'
    definition: @aql fct_orders.number_of_orders ;;
  }
}
"""
REPORT = """\
<title>Sales overview</title>
<script>
  app.createQuery('trend', { dataset: 'ecommerce_sales', aql: `explore {}` });
  app.createQuery('profit', { dataset: "ecommerce_profit", aql: `explore {}` });
  app.createQuery('again', { dataset: 'ecommerce_sales', aql: `explore {}` });
</script>
"""
TEMPLATE_META = """\
folders: {}
apps:
  sales_overview.html:
    name: Sales overview
    audience: [finance_viewer]
    owner: data@example.com
    template: ecommerce@1
  other.html:
    name: Other
    audience: [marketing_viewer]
    owner: data@example.com
    template: ecommerce@1
"""
TERM = """\
---
name: Cohort
aliases: []
related: []
owner: data@example.com
template: ecommerce@1
---
The customers whose first order fell in the same calendar month.
"""
TEMPLATE_FILES = {
    "semantic/models/orders/fct_orders.model.aml": ORDERS_MODEL,
    "semantic/datasets/ecommerce_sales.dataset.aml": SALES_DATASET,
    "semantic/datasets/ecommerce_profit.dataset.aml": PROFIT_DATASET,
    "semantic/apps/sales_overview.html": REPORT,
    "semantic/apps/other.html": "<title>Other</title>\n",
    "semantic/apps/_meta.yaml": TEMPLATE_META,
    "terms/cohort.md": TERM,
}
PROJECT_DATASET = """\
Dataset mine {
  label: 'Mine'
  models: [fct_orders]

  metric number_of_orders {
    label: 'Number of orders'
    definition: @aql fct_orders.number_of_orders ;;
  }
}
"""
INTO = "semantic/datasets/mine.dataset.aml"
OPS_APP = (
    "    ops.html:\n"
    "        name: Ops\n"
    "        audience: [ops_viewer]\n"
    "        owner: a@b.co\n"
)
THERE = (
    "apps:\n  sales_overview.html:\n    audience: [finance_viewer]\n    owner: a@b.co\n"
)
NESTED_APPS = "folders:\n  apps:\n    name: Not the top level\napps: {}\n"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "source\n"},
        template_files=TEMPLATE_FILES,
    )
    return testkit.project(tmp_path / "acme")


def copy(project: Path, *arguments: str) -> tuple[int, str]:
    result = run_templates("copy", project, *arguments)
    return result.exit_code, result.output


def copy_json(project: Path, *arguments: str) -> dict[str, Any]:
    result = run_templates("copy", project, *arguments, "--json")
    assert result.exit_code == 0, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def references(item: dict[str, Any]) -> list[tuple[str, str]]:
    return [(each["kind"], each["name"]) for each in item["references"]]


@pytest.fixture
def dataset(project: Path) -> Path:
    """The project's own dataset file, which --into inserts into."""
    target = project / INTO
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(PROJECT_DATASET)
    return target


def test_a_metric_prints_its_block_with_its_tags_and_what_its_definition_names(
    project: Path,
) -> None:
    code, output = copy(project, "total_net_sales_excl_vat")

    assert code == 0, output
    assert (
        "@tag('domain:sales')\n  @tag('template:ecommerce@1')\n  metric total_net"
        in (output)
    )
    assert "definition: @aql fct_orders.total_net_sales_excl_vat ;;" in output
    assert 'table_name: \'"marts"."fct_orders"\'' in output
    assert "measure total_net_sales_excl_vat {\n    hidden: true" in output
    assert "measure number_of_orders" not in output
    assert "dimension order_id" not in output


def test_a_metric_built_on_metrics_lists_each_with_its_own_references(
    project: Path,
) -> None:
    [item] = copy_json(project, "average_order_value_excl_vat")["items"]

    assert references(item) == [
        ("metric", "ecommerce_sales.total_net_sales_excl_vat"),
        ("model", "fct_orders"),
        ("measure", "fct_orders.total_net_sales_excl_vat"),
        ("metric", "ecommerce_sales.number_of_orders"),
        ("measure", "fct_orders.number_of_orders"),
    ]
    assert item["kind"] == "metric"
    assert item["source"] == "semantic/datasets/ecommerce_sales.dataset.aml"
    assert item["written"] == []


def test_a_metric_is_named_by_its_dataset_when_two_datasets_define_the_name(
    project: Path,
) -> None:
    code, output = copy(project, "number_of_orders")

    assert code == 1, output
    assert "ecommerce_profit.number_of_orders" in output
    assert "ecommerce_sales.number_of_orders" in output

    [item] = copy_json(project, "ecommerce_profit.number_of_orders")["items"]
    assert item["source"] == "semantic/datasets/ecommerce_profit.dataset.aml"


def test_a_term_dimension_prints_its_block_and_names_no_references(
    project: Path,
) -> None:
    document = copy_json(project, "is_cancelled_order")
    [item] = document["items"]
    assert "would_fail" not in document and "guidance" not in document

    assert item["kind"] == "term"
    assert item["block"] == (
        "  @tag('term')\n  @tag('template:ecommerce@1')\n  dimension "
        "is_cancelled_order {\n    label: 'Is cancelled order'\n    type: "
        "'truefalse'\n    definition: @sql {{ #SOURCE.is_cancelled_order }};;\n  }"
    )
    assert references(item) == []


def test_into_inserts_the_metric_before_the_closing_brace_of_the_dataset(
    project: Path, dataset: Path
) -> None:
    code, output = copy(project, "total_net_sales_excl_vat", "--into", INTO)

    assert code == 0, output
    text = dataset.read_text()
    assert text.startswith(PROJECT_DATASET.removesuffix("}\n"))
    assert text.endswith("  }\n\n" + _block(SALES_DATASET, "total_net_sales") + "\n}\n")
    [block] = read_aml(dataset)
    assert [field.name for field in block.fields] == [
        "number_of_orders",
        "total_net_sales_excl_vat",
    ]
    assert block.fields[1].tags == ("domain:sales", "template:ecommerce@1")
    assert INTO in output


def test_into_reads_a_relationship_another_file_declares(
    project: Path, dataset: Path
) -> None:
    (project / "semantic/order_rate.relationship.aml").write_text(
        "Relationship order_rate {\n  type: 'many_to_one'\n"
        "  from: r(fct_orders.rate_id)\n  to: r(rates.rate_id)\n}\n"
    )
    dataset.write_text(
        PROJECT_DATASET.replace(
            "  models: [fct_orders]\n",
            "  models: [fct_orders, rates]\n"
            "  relationships: [relationship(order_rate, true)]\n",
        )
    )

    code, output = copy(project, "total_net_sales_excl_vat", "--into", INTO)

    assert code == 0, output
    assert "metric total_net_sales_excl_vat" in dataset.read_text()


def _block(text: str, name: str) -> str:
    """The lines of the metric in text that starts with name, tags included."""
    lines = text.splitlines()
    end = next(i for i, line in enumerate(lines) if f"metric {name}" in line)
    start = end
    while lines[start - 1].lstrip().startswith("@tag"):
        start -= 1
    close = next(i for i in range(end, len(lines)) if lines[i] == "  }")
    return "\n".join(lines[start : close + 1])


@pytest.mark.usefixtures("dataset")
def test_into_refuses_a_name_the_dataset_already_has(project: Path) -> None:
    before = snapshot(project)

    code, output = copy(project, "ecommerce_sales.number_of_orders", "--into", INTO)

    assert code == 1, output
    assert "mine already defines number_of_orders" in output
    assert snapshot(project) == before


@pytest.mark.usefixtures("dataset")
def test_into_refuses_the_same_metric_named_twice(project: Path) -> None:
    before = snapshot(project)

    code, output = copy(
        project, "total_net_sales_excl_vat", "total_net_sales_excl_vat", "--into", INTO
    )

    assert code == 1, output
    assert "already defines total_net_sales_excl_vat" in output
    assert snapshot(project) == before


@pytest.mark.usefixtures("dataset")
def test_into_takes_metrics_only_and_writes_nothing_otherwise(project: Path) -> None:
    before = snapshot(project)

    code, output = copy(project, "total_net_sales_excl_vat", "cohort", "--into", INTO)

    assert code == 1, output
    assert "--into takes metrics, and cohort is not one" in output
    assert snapshot(project) == before


def test_into_refuses_a_file_that_is_not_one_dataset(
    project: Path, dataset: Path
) -> None:
    dataset.write_text(PROJECT_DATASET + PROJECT_DATASET.replace("mine", "b"))

    code, output = copy(project, "total_net_sales_excl_vat", "--into", INTO)

    assert code == 1, output
    assert f"{INTO} must hold one Dataset block, and holds 2" in output
    missing_code, missing = copy(
        project, "total_net_sales_excl_vat", "--into", "semantic/gone.dataset.aml"
    )
    assert missing_code == 1
    assert "semantic/gone.dataset.aml is not a file" in missing


def test_a_term_file_is_copied_as_it_is_and_never_overwritten(project: Path) -> None:
    code, output = copy(project, "cohort")

    assert code == 0, output
    assert (project / "terms/cohort.md").read_text() == TERM
    assert "terms/cohort.md" in output

    mine = TERM.replace("first order", "own order")
    (project / "terms/cohort.md").write_text(mine)
    code, output = copy(project, "cohort")

    assert code == 1, output
    assert "terms/cohort.md already exists" in output
    assert (project / "terms/cohort.md").read_text() == mine


def _file_the_terms(project: Path, tmp_path: Path) -> None:
    """Names a folder for each of the template's terms, and has the project declare
    sales alone."""
    template = tmp_path / "library/ecommerce"
    (template / "terms/cohort.md").write_text(
        TERM.replace("template:", "domain: customers.retention\ntemplate:")
    )
    (template / "terms/order.md").write_text(
        TERM.replace("template:", "domain: sales.orders\ntemplate:")
    )
    (template / "semantic/models/orders/fct_orders.model.aml").write_text(
        ORDERS_MODEL.replace(
            "  @tag('term')\n", "  @tag('term')\n  @tag('domain:operations.delivery')\n"
        )
    )
    (project / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: me@example.com\n"
    )


def test_a_term_is_copied_without_a_domain_the_project_does_not_declare(
    project: Path, tmp_path: Path
) -> None:
    _file_the_terms(project, tmp_path)

    items = copy_json(project, "cohort", "order", "is_cancelled_order")["items"]

    assert [each["left_out_domains"] for each in items] == [
        ["customers.retention"],
        [],
        ["operations.delivery"],
    ]
    # Nothing else of the file moves, and a declared domain stays.
    assert (project / "terms/cohort.md").read_text() == TERM
    assert "\ndomain: sales.orders\n" in (project / "terms/order.md").read_text()
    assert items[2]["block"].startswith(
        "  @tag('term')\n  @tag('template:ecommerce@1')\n  dimension "
    )
    assert term_uses(project, ()) == [
        Use("term", "order", "sales.orders", "terms/order.md", "domain")
    ]


def test_a_copy_says_which_domain_it_left_out(project: Path, tmp_path: Path) -> None:
    _file_the_terms(project, tmp_path)

    code, output = copy(project, "cohort")

    assert code == 0, output
    assert (
        "Left out the domain customers.retention, which access/domains.yml does "
        "not declare." in output
    )


def test_a_report_is_copied_with_its_entry_into_a_new_meta_file(project: Path) -> None:
    [item] = copy_json(project, "sales_overview")["items"]

    assert (project / "semantic/apps/sales_overview.html").read_text() == REPORT
    meta = yaml.safe_load((project / "semantic/apps/_meta.yaml").read_text())
    assert meta == {
        "apps": {
            "sales_overview.html": {
                "name": "Sales overview",
                "audience": ["finance_viewer"],
                "owner": "data@example.com",
                "template": "ecommerce@1",
            }
        }
    }
    assert item["datasets"] == ["ecommerce_sales", "ecommerce_profit"]
    assert item["written"] == [
        "semantic/apps/sales_overview.html",
        "semantic/apps/_meta.yaml",
    ]


def test_a_report_adds_its_entry_to_the_meta_file_the_project_has(
    project: Path,
) -> None:
    meta = project / "semantic/apps/_meta.yaml"
    meta.parent.mkdir(parents=True, exist_ok=True)
    meta.write_text(
        "# Acme's\nfolders:\n  ops:\n    name: Ops\napps:\n"
        f"    # indented by four\n{OPS_APP}"
    )

    code, output = copy(project, "sales_overview", "other")

    assert code == 0, output
    text = meta.read_text()
    assert text.startswith("# Acme's\nfolders:\n  ops:\n    name: Ops\napps:\n")
    assert text.endswith(f"    # indented by four\n{OPS_APP}")
    document = yaml.safe_load(text)
    assert list(document["apps"]) == ["other.html", "sales_overview.html", "ops.html"]
    assert document["apps"]["other.html"] == {
        "name": "Other",
        "audience": ["marketing_viewer"],
        "owner": "data@example.com",
        "template": "ecommerce@1",
    }
    assert "ecommerce_sales, ecommerce_profit" in output


@pytest.mark.parametrize(
    ("present", "named"),
    [
        ({"semantic/apps/sales_overview.html": "mine\n"}, "semantic/apps/sales_over"),
        (
            {"semantic/apps/_meta.yaml": THERE},
            "sales_overview.html is already in semantic/apps/_meta.yaml",
        ),
        ({"semantic/apps/_meta.yaml": NESTED_APPS}, "where it is not a block"),
    ],
    ids=["the html is there", "the entry is there", "apps is not a block"],
)
def test_a_report_is_refused_when_a_target_is_in_the_way_and_nothing_is_written(
    project: Path, present: dict[str, str], named: str
) -> None:
    for name, text in present.items():
        (project / name).parent.mkdir(parents=True, exist_ok=True)
        (project / name).write_text(text)
    before = snapshot(project)

    code, output = copy(project, "cohort", "sales_overview")

    assert code == 1, output
    assert named in output
    assert snapshot(project) == before


@pytest.mark.parametrize("item", ["no_such_item", "order_id"])
def test_an_item_the_template_lacks_is_refused_and_nothing_is_written(
    project: Path, item: str
) -> None:
    before = snapshot(project)

    code, output = copy(project, "cohort", item)

    assert code == 1, output
    assert f"ecommerce has no metric, term or report called {item}" in output
    assert snapshot(project) == before


def test_a_report_without_an_entry_in_the_templates_meta_file_is_refused(
    project: Path,
) -> None:
    library = project.parent / "library/ecommerce/semantic/apps"
    (library / "_meta.yaml").write_text("apps:\n  other.html:\n    name: Other\n")
    before = snapshot(project)

    code, output = copy(project, "sales_overview")

    assert code == 1, output
    assert "sales_overview.html has no entry in the template's" in output
    assert snapshot(project) == before


def test_a_copied_item_is_the_projects_own_and_outlives_remove(project: Path) -> None:
    install(project)
    code, output = copy(project, "cohort", "sales_overview")

    assert code == 0, output
    assert "terms/cohort.md" not in lock_files(project)
    run_templates("remove", project)

    assert (project / "terms/cohort.md").is_file()
    assert (project / "semantic/apps/sales_overview.html").is_file()


def test_a_symlinked_folder_is_not_written_through(
    project: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    shutil.rmtree(project / "terms")
    (project / "terms").symlink_to(outside)

    code, output = copy(project, "cohort")

    assert code == 1, output
    assert "symlink" in output
    assert list(outside.iterdir()) == []


def test_copy_without_a_project_is_a_usage_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(tmp_path, monkeypatch, {}, template_files=TEMPLATE_FILES)
    nowhere = tmp_path / "nowhere"
    nowhere.mkdir()

    code, _ = copy(nowhere, "cohort")

    assert code == 2


def test_a_template_meta_with_a_key_twice_is_refused_naming_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "source\n"},
        template_files=TEMPLATE_FILES
        | {"semantic/apps/_meta.yaml": TEMPLATE_META + "folders: {}\n"},
    )
    project = testkit.project(tmp_path / "acme")

    code, output = copy(project, "sales_overview")

    assert code == 1
    assert "semantic/apps/_meta.yaml: line " in output


@pytest.mark.parametrize("dry_run", [False, True])
def test_copy_reports_house_style_without_renaming(
    project: Path, dry_run: bool
) -> None:
    (project / "conventions.yml").write_text(
        "format: 1\ncolumns:\n  boolean_prefixes: [was_]\n"
        "metrics:\n  required_tags: [owner]\n"
    )
    before = snapshot(project)
    document = copy_json(
        project,
        "is_cancelled_order",
        "total_net_sales_excl_vat",
        *(["--dry-run"] if dry_run else []),
    )
    assert document["would_fail"] == [
        {
            "rule_id": "columns.boolean_prefixes",
            "name": "fct_orders.is_cancelled_order",
            "suggested_name": "was_cancelled_order",
        },
        {
            "rule_id": "metrics.required_tags",
            "name": "ecommerce_sales.total_net_sales_excl_vat",
            "suggested_name": None,
        },
    ]
    assert (
        "rename the key, the label and the links, or add an exception"
        in document["guidance"]
    )
    assert "dimension is_cancelled_order" in document["items"][0]["block"]
    assert snapshot(project) == before
    code, output = copy(project, "is_cancelled_order", "total_net_sales_excl_vat")
    assert code == 0, output
    assert "was_cancelled_order" in output
    assert "ecommerce_sales.total_net_sales_excl_vat: metrics.required_tags\n" in output
    assert "suggested_name: None" not in output
    assert "rename the key, the label and the links, or add an exception" in output


def test_copy_suggests_suffix_and_honors_exceptions_and_off(
    project: Path, dataset: Path
) -> None:
    library = (
        project.parent
        / "library/ecommerce/semantic/datasets/ecommerce_sales.dataset.aml"
    )
    library.write_text(
        SALES_DATASET.replace(
            "@tag('domain:sales')", "@tag('unit:money')\n  @tag('domain:sales')"
        )
    )
    conventions = project / "conventions.yml"
    conventions.write_text("format: 1\nmetrics:\n  money_endings: [_net, _gross]\n")
    document = copy_json(
        project, "total_net_sales_excl_vat", "--into", INTO, "--dry-run"
    )
    assert document["would_fail"] == [
        {
            "rule_id": "metrics.money_endings",
            "name": "mine.total_net_sales_excl_vat",
            "suggested_name": "total_net_sales_net",
        }
    ]
    assert "metric total_net_sales_excl_vat" in document["diff"]
    conventions.write_text(
        conventions.read_text() + "exceptions:\n  - rule: metrics.money_endings\n"
        "    name: mine.total_net_sales_excl_vat\n"
        "    reason: Keep the published name.\n"
    )
    assert (
        copy_json(project, "total_net_sales_excl_vat", "--into", INTO, "--dry-run")[
            "would_fail"
        ]
        == []
    )
    conventions.write_text("format: 1\noff: [metrics.money_endings]\n")
    assert copy_json(project, "total_net_sales_excl_vat")["would_fail"] == []


def test_copy_invalid_conventions_writes_nothing(project: Path) -> None:
    (project / "conventions.yml").write_text(
        "format: 1\nmetrics:\n  count_prefix: 42\n"
    )
    before = snapshot(project)
    code, output = copy(project, "cohort")
    assert code == 1, output
    assert "conventions.invalid" in output
    assert snapshot(project) == before


def test_copy_suggests_a_rate_suffix_in_the_middle_of_a_name() -> None:
    assert (
        suggested_name(
            "return_rate_orders",
            "metrics.rate_suffix",
            replace(DEFAULTS, rate_suffix="_share"),
        )
        == "return_share_orders"
    )


@pytest.mark.parametrize(
    "name,suggested",
    [
        ("total_net_sales_excl_vat_local", "total_net_sales_net_local"),
        ("total_net_sales_excl_vat_eur", "total_net_sales_net_eur"),
    ],
)
def test_copy_keeps_the_currency_after_a_renamed_money_ending(
    name: str, suggested: str
) -> None:
    conventions = replace(DEFAULTS, money_endings=("_net",))
    assert suggested_name(name, "metrics.money_endings", conventions) == suggested


def test_copy_has_no_rename_suggestion_for_a_fixed_rule() -> None:
    assert suggested_name("BadName", "names.snake_case", DEFAULTS) is None


def test_copy_help_explains_would_fail(project: Path) -> None:
    result = run_templates("copy", project, "--help")
    assert result.exit_code == 0, result.output
    assert "would_fail" in result.output


def test_copy_keeps_locked_objects_in_link_and_term_context(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.semantic_rules.rules import item_sentences

    library = (
        project.parent
        / "library/ecommerce/semantic/datasets/ecommerce_sales.dataset.aml"
    )
    library.write_text(
        SALES_DATASET.replace("Average order value excl VAT", "Net sales excl VAT")
    )
    manifest = library.parents[2] / "template.yml"
    declaration = yaml.safe_load(manifest.read_text())
    declaration["parts"][-1].update(
        source="semantic", destination="semantic/templates/ecommerce"
    )
    manifest.write_text(yaml.safe_dump(declaration))
    installed = install(project)
    assert installed.exit_code == 0, installed.output
    assert any(
        path.startswith("semantic/templates/ecommerce/") for path in lock_files(project)
    )
    library.write_text(
        library.read_text().replace(
            "@aql fct_orders.total_net_sales_excl_vat",
            "@aql average_order_value_excl_vat",
        )
    )
    (project / "conventions.yml").write_text(
        "format: 1\ncolumns:\n  boolean_prefixes: [was_]\n"
    )
    observed: list[tuple[str, str, str | None]] = []

    def record(
        *arguments: Any, **options: Any
    ) -> Iterator[tuple[str, str, str | None]]:
        sentences = list(item_sentences(*arguments, **options))
        observed.extend(sentences)
        return iter(sentences)

    monkeypatch.setattr("metrics_book.templates.copy.item_sentences", record)
    document = copy_json(project, "total_net_sales_excl_vat", "is_cancelled_order")
    assert any(
        "Formula must link AQL metrics average_order_value_excl_vat" in sentence
        for _, sentence, _ in observed
    )
    assert any("is tagged term here and in" in sentence for _, sentence, _ in observed)
    assert [each["rule_id"] for each in document["would_fail"]] == [
        "columns.boolean_prefixes"
    ]
