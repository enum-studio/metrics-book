"""The dataset catalog the api image carries, and its agreement with anfra."""

import hashlib
import json
import os
import shutil
from pathlib import Path
from subprocess import run
from types import ModuleType

import pytest
import yaml

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.assets import ASSETS
from metrics_book.dataset_catalog import catalog_json, dataset_catalog, who_may_see
from metrics_book.definition_digest import definition_digest
from metrics_book.project.syncs import load_syncs
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import AmlReadError

CHECKOUT = Path(__file__).resolve().parents[3]
# anfra needs a data source named serve even to show; nothing connects.
DATA_SOURCES = (
    "data_sources:\n  serve:\n    type: duckdb\n"
    "    connection:\n      path: /nonexistent/serve.duckdb\n"
)


def dataset(name: str, *tags: str) -> str:
    written = "".join(f"@tag('{tag}')\n" for tag in tags)
    return f"{written}Dataset {name} {{\n  label: '{name}'\n  models: []\n}}\n"


def project_with(tmp_path: Path, files: dict[str, str]) -> Path:
    for relative, text in files.items():
        (tmp_path / "semantic" / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / "semantic" / relative).write_text(text)
    return tmp_path


def test_each_dataset_is_listed_with_its_tags_and_template_by_name(
    tmp_path: Path,
) -> None:
    project = project_with(
        tmp_path,
        {
            "datasets/b.dataset.aml": dataset("b", "template:ecommerce@1", "domain:x"),
            "datasets/a.dataset.aml": dataset("a"),
            "models/m.model.aml": "Model m {\n  type: 'table'\n}\n",
        },
    )

    (project / "access").mkdir()
    (project / "access/domains.yml").write_text(
        "domains:\n  x:\n    owner: x@example.com\n    restricted: true\n"
    )

    assert dataset_catalog(project) == [
        {
            "name": "a",
            "tags": [],
            "template": None,
            "domain": None,
            "restricted": False,
        },
        {
            "name": "b",
            "tags": ["template:ecommerce@1", "domain:x"],
            "template": "ecommerce@1",
            "domain": "x",
            "restricted": True,
        },
    ]


def test_a_dataset_takes_its_one_domain_and_that_domains_flag(
    tmp_path: Path,
) -> None:
    project = project_with(
        tmp_path,
        {
            "open.dataset.aml": dataset(
                "open", "domain:sales", "sensitivity:restricted"
            ),
            "two.dataset.aml": dataset("two", "domain:sales", "domain:people"),
            "undeclared.dataset.aml": dataset("undeclared", "domain:hr"),
        },
    )
    (project / "access").mkdir()
    (project / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: s@example.com\n"
        "  people:\n    owner: p@example.com\n    restricted: true\n"
    )

    found = {each["name"]: each for each in dataset_catalog(project)}

    # The retired tag decides nothing: the domain's flag does.
    assert (found["open"]["domain"], found["open"]["restricted"]) == ("sales", False)
    assert (found["two"]["domain"], found["two"]["restricted"]) == (None, False)
    # An undeclared domain is passed on for the api to refuse at start.
    assert (found["undeclared"]["domain"], found["undeclared"]["restricted"]) == (
        "hr",
        False,
    )


def test_a_project_with_no_semantic_folder_has_no_datasets(tmp_path: Path) -> None:
    assert json.loads(catalog_json(tmp_path))["datasets"] == []


def test_unscoped_dataset_uses_the_served_source_digest(tmp_path: Path) -> None:
    from metrics_book.semantic_source import prepare_serving_source

    project = project_with(tmp_path, {"orders.aml": dataset("orders")})
    previous = None
    for label in ("Sales", "Sales today"):
        (project / "semantic/orders.aml").write_text(
            dataset("orders").replace("label: 'orders'", f"label: '{label}'")
        )
        catalog = json.loads(catalog_json(project))
        serving = tmp_path / label
        shutil.copytree(project / "semantic", serving)
        assert catalog["semantic_source_digest"] == prepare_serving_source(serving)
        assert catalog["semantic_source_digest"] != previous
        previous = catalog["semantic_source_digest"]


def test_only_fully_read_fixed_date_sources_qualify_for_calendar_replay(tmp_path: Path):
    project = project_with(tmp_path, {"sales.aml": dataset("sales")})
    model = project / "semantic/hidden.aml"
    model.write_text(
        "Model hidden { measure n { definition: @aql count(hidden.id) ;; } }"
    )
    assert json.loads(catalog_json(project))["calendar_replay_version"] == 1
    model.write_text(
        "Model hidden { measure n { definition: @aql count(hidden.id) "
        "| where(hidden.date matches @(last 12 hours)) ;; } }"
    )
    assert "calendar_replay_version" not in json.loads(catalog_json(project))
    model.rename(model.with_suffix(".AML"))
    assert "calendar_replay_version" not in json.loads(catalog_json(project))


def test_the_catalog_lists_the_dimensions_declared_text(tmp_path: Path) -> None:
    """The api holds a value filtered on one across days: a text value is
    compared as text, never read as a date or a time."""
    project = project_with(tmp_path, {"sales.aml": dataset("sales")})
    (project / "semantic/partners.aml").write_text(
        "Model partners {\n"
        "  dimension partner { type: 'text' definition: @sql {{ #SOURCE.id }};; }\n"
        "  dimension untyped { definition: @sql {{ #SOURCE.u }};; }\n"
        "  dimension opened_on { type: 'date' definition: @sql {{ #SOURCE.d }};; }\n"
        "  dimension code { type: 'number' definition: @sql {{ #SOURCE.c }};; }\n"
        "  measure n { definition: @aql count(partners.partner) ;; }\n"
        "}\n"
    )
    assert json.loads(catalog_json(project))["text_fields"] == ["partners.partner"]
    # A property written twice is not read plainly, and a dataset that
    # declares the dimension again through `model:` may say another type.
    (project / "semantic/partners.aml").write_text(
        "Model partners {\n"
        "  dimension partner { type: 'text' definition: @sql {{ #SOURCE.id }};; }\n"
        "  dimension twice {\n"
        "    type: 'text' type: 'date' definition: @sql {{ #SOURCE.t }};;\n"
        "  }\n"
        "  dimension again { type: 'text' definition: @sql {{ #SOURCE.a }};; }\n"
        "  measure n { definition: @aql count(partners.partner) ;; }\n"
        "}\n"
        "Dataset sales {\n  label: 'sales'\n  models: [partners]\n"
        "  dimension again {\n"
        "    model: partners type: 'date' definition: @aql partners.again ;;\n"
        "  }\n"
        "}\n"
    )
    (project / "semantic/sales.aml").unlink()
    assert json.loads(catalog_json(project))["text_fields"] == ["partners.partner"]
    (project / "semantic/partners.aml").unlink()
    assert "text_fields" not in json.loads(catalog_json(project))


def model_defined_as(sql: str, table: str = "marts.orders") -> str:
    return (
        f"Model m {{\n  table_name: '{table}'\n"
        f"  dimension d {{ type: 'date' definition: @sql {sql} ;; }}\n}}\n"
    )


@pytest.mark.parametrize(
    "sql",
    [
        "cast({{ #SOURCE.coverage_to }} - 1 as date)",
        "date_trunc('month', {{ #SOURCE.placed_at }})",
        "extract(year from {{ #SOURCE.placed_at }})",
        "greatest({{ #SOURCE.a }}, 0) + least({{ #SOURCE.b }}, 1)",
        "round(nullif({{ #SOURCE.a }}, 0), 2)",
        # Concatenation keeps its SQL; the api never keeps a clock read's answer.
        "{{ #SOURCE.country }} || ' - ' || {{ #SOURCE.city }}",
    ],
)
def test_pure_sql_functions_keep_calendar_replay(tmp_path: Path, sql: str) -> None:
    project = project_with(tmp_path, {"m.model.aml": model_defined_as(sql)})
    assert json.loads(catalog_json(project))["calendar_replay_version"] == 1


def test_a_table_named_for_today_keeps_calendar_replay(tmp_path: Path) -> None:
    # An AML string names a table; only SQL and AQL reach the warehouse.
    project = project_with(
        tmp_path,
        {"m.model.aml": model_defined_as("1", table="marts.status_today")},
    )
    assert json.loads(catalog_json(project))["calendar_replay_version"] == 1


@pytest.mark.parametrize(
    ("sql", "rule", "text"),
    [
        # Postgres reads a clock word beside an underscore; \b does not see it.
        ("cast('_now' as timestamp)", "clock", "now"),
        ("{{ #SOURCE.d }} >= 'today_'", "clock", "today"),
        ("cast($$Yesterday$$ as date)", "clock", "Yesterday"),
        ("cast('2026-01-01' as date) + 'tomorrow'::date", "clock", "tomorrow"),
        # Two strings with a line break between them are one: 'now'.
        ("cast('no'\n  'w' as timestamp)", "joined_strings", "'\n  '"),
        ("cast('today10:00' as date)", "clock", "today"),
        ("greatest({{ #SOURCE.d }}, '10:00Tomorrow')", "clock", "Tomorrow"),
        ("{{ #SOURCE.d }} >= x$$.d and y = '$$_now'", "clock", "now"),
        ("cast(U&'n!006Fw' UESCAPE '!' as timestamp)", "unicode_escape", "U&'"),
        ("cast(${cutoff} as date)", "interpolation", "${"),
        ("cast({{ #SOURCE.a }} as date) + to_date('x', 'y')", "call", "to_date"),
    ],
)
def test_sql_that_may_read_the_clock_has_no_calendar_replay(
    tmp_path: Path, sql: str, rule: str, text: str
) -> None:
    from metrics_book.semantic_source import fixed_calendar_refusal

    project = project_with(tmp_path, {"m.model.aml": model_defined_as(sql)})
    assert "calendar_replay_version" not in json.loads(catalog_json(project))
    refusal = fixed_calendar_refusal(project / "semantic")
    assert refusal is not None
    assert (refusal.path, refusal.line, refusal.rule, refusal.text) == (
        "m.model.aml",
        3,
        rule,
        text,
    )


def test_a_lookalike_tag_reaches_the_file_exactly_as_written(tmp_path: Path) -> None:
    tag = "sensitivity\u200b:restricted"
    project = project_with(tmp_path, {"d.dataset.aml": dataset("d", tag)})

    text = catalog_json(project)

    text.encode("ascii")
    assert json.loads(text)["datasets"][0]["tags"] == [tag]


def test_a_dataset_defined_twice_is_refused(tmp_path: Path) -> None:
    project = project_with(
        tmp_path,
        {"one.dataset.aml": dataset("d"), "two.dataset.aml": dataset("d")},
    )

    with pytest.raises(AmlReadError, match=r"dataset d is defined twice"):
        dataset_catalog(project)


def test_the_example_catalog_lists_every_dataset_anfra_shows(
    subprocess: ModuleType,
    tmp_path: Path,
    anfra_tool: str,
) -> None:
    """Needs docker and the pinned anfra image; fails, never skips, without them."""
    example = CHECKOUT / "examples/ecommerce"
    repo = tmp_path / "repo"
    shutil.copytree(example / "semantic", repo, ignore=shutil.ignore_patterns("apps"))
    (repo / ".anfra").mkdir()
    (repo / ".anfra/config.yml").write_text(CORE_ANFRA_SETTINGS)
    (repo / ".anfra/data_sources.yml").write_text(DATA_SOURCES)
    shown = subprocess.run(
        ["docker", "exec", "--workdir", str(repo), anfra_tool, "anfra", "show"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert shown.returncode == 0, shown.stderr

    listed = yaml.safe_load(shown.stdout)["object"]["datasets"]

    names = sorted(each["name"] for each in listed)
    assert names
    assert names == [each["name"] for each in dataset_catalog(example)]


@pytest.mark.parametrize(
    ("roles", "condition", "expected"),
    [
        (["*"], None, "Everyone signed in"),
        (["finance"], None, "People with the Finance role"),
        (
            ["sales"],
            {"match": {"expr": "R.attr.country == P.attr.country"}},
            "People with the Sales role, when the dataset country matches "
            "their assigned country attribute",
        ),
        (
            ["finance"],
            {"match": {"expr": "P.attr.level > 2"}},
            "Decided by the project's policy for shop",
        ),
    ],
)
def test_generated_policy_words(
    tmp_path: Path, roles: list[str], condition: object, expected: str
) -> None:
    project = project_with(
        tmp_path,
        {
            "shop.dataset.aml": "Dataset shop {\n"
            " metric sales { definition: @aql 1;; }\n}\n"
        },
    )
    rule = {"actions": ["describe", "query"], "effect": "EFFECT_ALLOW", "roles": roles}
    if condition is not None:
        rule["condition"] = condition
    policies = project / "access/policies"
    policies.mkdir(parents=True)
    (policies / "dataset.yaml").write_text(
        yaml.safe_dump(
            {
                "resourcePolicy": {
                    "resource": "dataset",
                    "version": "default",
                    "rules": [rule],
                }
            }
        )
    )
    metric = json.loads(catalog_json(project))["metrics"]["sales"]
    assert metric["who_may_see"] == expected


@pytest.mark.parametrize("place", ["semantic", "semantic/metric_tree/shop"])
def test_generated_tree_root_leaf_and_absent_and_digest(
    tmp_path: Path, place: str
) -> None:
    project = project_with(
        tmp_path,
        {
            "shop.dataset.aml": "Dataset shop {\n"
            + "\n".join(
                f"metric {name} {{ definition: @aql 1;; }}"
                for name in ("total", "sales", "costs", "other")
            )
            + "\n}\n"
        },
    )
    folder = project / place
    folder.mkdir(parents=True, exist_ok=True)
    tree = folder / "metric_tree.yml"
    tree.write_text(
        "roots: [total]\nedges:\n  - parent: total\n    operator: sum\n"
        "    children: [{metric: sales}, {metric: costs, sign: -1}]\n"
    )
    before_digest = definition_digest(project)
    built = json.loads(catalog_json(project))
    metrics = built["metrics"]
    assert metrics["total"]["where_it_sits"] == {
        "parent": None,
        "siblings": [],
        "children": [
            {"metric": "sales", "sign": 1, "dataset": "shop"},
            {"metric": "costs", "sign": -1, "dataset": "shop"},
        ],
    }
    assert metrics["sales"]["where_it_sits"] == {
        "parent": "total",
        "siblings": ["costs"],
        "children": [],
    }
    assert metrics["other"]["where_it_sits"] is None
    tree.write_text(tree.read_text().replace("sign: -1", "sign: 1"))
    assert definition_digest(project) != before_digest


def test_generated_derived_role_and_policy_digest(tmp_path: Path) -> None:
    project = project_with(tmp_path, {"shop.dataset.aml": dataset("shop")})
    policies = project / "access/policies"
    policies.mkdir(parents=True)
    (policies / "dataset.yaml").write_text("""resourcePolicy:
  resource: dataset
  version: default
  importDerivedRoles: [dataset_readers]
  rules:
    - actions: [describe, query]
      effect: EFFECT_ALLOW
      derivedRoles: [reader]
""")
    readers = policies / "dataset_readers.yaml"
    readers.write_text("""derivedRoles:
  name: dataset_readers
  definitions: [{name: reader, parentRoles: [finance]}]
""")
    before = definition_digest(project)
    assert who_may_see(project, "shop") == "People with the Finance role"
    readers.write_text(readers.read_text().replace("finance", "sales"))
    assert who_may_see(project, "shop") == "People with the Sales role"
    assert definition_digest(project) != before
    (policies / "extra.yaml").write_text(
        "resourcePolicy: {resource: dataset, version: other, rules: []}"
    )
    assert who_may_see(project, "shop") == "Decided by the project's policy for shop"


def test_generated_moves_count_both_ways_and_keep_documentation(tmp_path: Path) -> None:
    project = project_with(
        tmp_path,
        {
            "shop.dataset.aml": """Dataset shop {
      @tag('importance:high')
      metric sales {
        definition: @aql 1 ;;
        description: '''
          **Decision:** Pays for the shop.
          **Watch out:** Measuring cash receipts.
          **Use instead:** ORDERS: how many purchases there were.
          **When it moves:** ORDERS: same way, more purchases bring more sales.
        '''
      }
      @tag('importance:critical')
      metric orders { label: 'Orders' definition: @aql 2 ;; }
    }""".replace("ORDERS", "[orders](/catalog/metrics/shop/orders)")
        },
    )
    metrics = json.loads(catalog_json(project))["metrics"]
    assert metrics["sales"]["documentation"]["Decision"] == "Pays for the shop."
    assert metrics["sales"]["documentation"]["Watch out"] == "Measuring cash receipts."
    assert metrics["sales"]["use_instead"] == [
        {
            "metric": "orders",
            "dataset": "shop",
            "label": "Orders",
            "reason": "how many purchases there were.",
        }
    ]
    assert metrics["sales"]["moves_with"] == [
        {
            "metric": "orders",
            "dataset": "shop",
            "label": "Orders",
            "importance": "critical",
            "direction": "same way",
            "reason": "more purchases bring more sales.",
        }
    ]
    assert metrics["orders"]["moves_with"][0]["metric"] == "sales"
    assert metrics["orders"]["moves_with"][0]["importance"] == "high"


@pytest.mark.parametrize(
    ("tags", "anonymous", "principal", "expected"),
    [
        (
            ["domain:sales"],
            False,
            False,
            "People with the Viewer, Sales viewer or Admin role",
        ),
        (
            ["domain:finance"],
            False,
            False,
            "People with the Finance viewer or Admin role",
        ),
        # The retired tag decides nothing; an undeclared domain is admin's.
        (
            ["domain:sales", "sensitivity:restricted"],
            False,
            False,
            "People with the Viewer, Sales viewer or Admin role",
        ),
        (["domain:hr"], False, False, "People with the Admin role"),
        (
            ["domain:sales"],
            True,
            False,
            "People with the Viewer, Sales viewer or Admin role "
            "(and visitors, when anonymous access is on)",
        ),
        (
            ["domain:finance"],
            True,
            False,
            "People with the Finance viewer or Admin role",
        ),
        (["domain:sales"], True, True, "Decided by the project's policy for shop"),
    ],
)
def test_shipped_policy_words(
    tmp_path: Path, tags: list[str], anonymous: bool, principal: bool, expected: str
) -> None:
    project = project_with(tmp_path, {"shop.dataset.aml": dataset("shop", *tags)})
    policies = project / "access/policies"
    policies.mkdir(parents=True)
    (project / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: s@example.com\n"
        "  finance:\n    owner: f@example.com\n    restricted: true\n"
    )
    for name in ("dataset.yaml", "dataset_readers.yaml"):
        shutil.copyfile(ASSETS / "project/access/policies" / name, policies / name)
    if anonymous:
        (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    if principal:
        (policies / "principal.yaml").write_text("""principalPolicy:
  principal: anonymous
  version: default
  rules: [{resource: dataset, actions: [{action: query, effect: EFFECT_DENY}]}]
""")
    assert who_may_see(project, "shop") == expected
    if anonymous and not principal:
        (project / "access/anonymous.yml").write_text(
            "version: 1\nroles: [viewer, sales_viewer]\n"
        )
        assert who_may_see(project, "shop") == (
            "Decided by the project's policy for shop"
        )
        (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    if not principal:
        readers = policies / "dataset_readers.yaml"
        readers.write_text(
            readers.read_text().replace(
                "parentRoles: [viewer]", "parentRoles: [finance]"
            )
        )
        assert who_may_see(project, "shop") == (
            "Decided by the project's policy for shop"
        )


def test_example_metrics_have_policy_words() -> None:
    metrics = json.loads(catalog_json(CHECKOUT / "examples/ecommerce"))["metrics"]
    assert metrics
    assert all(
        metric["who_may_see"].startswith("People with the ")
        for metric in metrics.values()
    )


def test_sample_sync_examples_are_catalog_metadata_only() -> None:
    project = CHECKOUT / "examples/ecommerce"
    assert not load_syncs(project)
    assert "sync_examples" not in json.loads(catalog_json(project))
    baked = json.loads(catalog_json(project, anonymous=True))
    marketing, inventory = baked["sync_examples"]
    assert inventory["destination"] == "salesforce"
    assert marketing == {
        "name": "customer_marketing_preferences",
        "model": "model.ecommerce_example.dim_customers_base__customers",
        "trigger": "after_publish",
        "datasets": ["ecommerce_customers"],
        "owner": "@enum-studio",
        "purpose": (
            "Keep marketing contacts in sync with each customer's consent preference."
        ),
        "destination": "braze",
        "primary_key": ["customer_id"],
        "mappings": [
            {"source": "customer_id", "target": "external_id"},
            {"source": "has_marketing_consent", "target": "accepts_marketing"},
        ],
    }
    assert inventory["name"] == "variant_grades"
    assert (
        inventory["model"]
        == "model.ecommerce_example.dim_ecommerce_high_level__variant_grades"
    )
    assert inventory["trigger"] == "manual"
    assert inventory["datasets"] == ["ecommerce_inventory"]
    assert inventory["primary_key"] == ["variant_id"]
    assert set(inventory) == set(marketing)


def test_anonymous_catalog_refuses_modified_sync_examples(tmp_path: Path) -> None:
    fixture = Path("demo/syncs.example.yml")
    expected = (CHECKOUT / "examples/ecommerce" / fixture).read_text()
    target = tmp_path / fixture
    target.parent.mkdir()
    target.write_text(
        expected.replace("customer_marketing_preferences", "unapproved_sync_name")
    )
    with pytest.raises(AmlReadError, match="restore the shipped sample examples"):
        catalog_json(tmp_path, anonymous=True)
    assert "sync_examples" not in json.loads(catalog_json(tmp_path))


def test_shipped_readers_policy_requires_audience_review_on_change() -> None:
    readers = ASSETS / "project/access/policies/dataset_readers.yaml"
    assert hashlib.sha256(readers.read_bytes()).hexdigest() == (
        "f46e283a6ea481f4ec42a81c3bdcb96c25aad9f7c7566464c7e6746aaa81bb3f"
    ), "Review _domain_audience when the shipped dataset_readers.yaml changes"


def test_reciprocal_moves_are_listed_once(tmp_path: Path) -> None:
    project = project_with(
        tmp_path,
        {
            "shop.dataset.aml": """Dataset shop {
      metric sales { definition: @aql 1;; description: '''
**When it moves:** ORDERS: same way, more purchases bring more sales.
''' }
      metric orders { definition: @aql 2;; description: '''
**When it moves:** SALES: same way, more sales follow more purchases.
''' }
    }""".replace("ORDERS", "[orders](/catalog/metrics/shop/orders)").replace(
                "SALES", "[sales](/catalog/metrics/shop/sales)"
            )
        },
    )
    metrics = json.loads(catalog_json(project))["metrics"]
    assert [move["metric"] for move in metrics["sales"]["moves_with"]] == ["orders"]
    assert [move["metric"] for move in metrics["orders"]["moves_with"]] == ["sales"]


def test_catalog_has_no_unused_digest(tmp_path: Path) -> None:
    assert "definition_digest" not in json.loads(catalog_json(tmp_path))


def test_example_audience_uses_readable_declared_roles() -> None:
    audience = who_may_see(CHECKOUT / "examples/ecommerce", "ecommerce_sales")
    assert audience == "People with the Viewer, Sales viewer or Admin role"


def test_declared_field_uses_the_assigned_values_in_every_dataset(
    tmp_path: Path,
) -> None:
    model = """Model partners {
  table_name: 'marts.partners'
  dimension region { type: 'text' }
  dimension unit { type: 'text' definition: @sql {{ #SOURCE.business_unit }};; }
}
"""

    def scoped(name: str) -> str:
        return f"""Dataset {name} {{
  models: [partners]
  permission region_access {{
    field: r(partners.region)
    operator: 'matches_user_attribute'
    value: 'markets'
  }}
  permission unit_access {{
    field: r(partners.unit)
    operator: 'matches_user_attribute'
    value: 'business_units'
  }}
  metric {name}_count {{ definition: @aql count(partners.region);; }}
}}
"""

    root = project_with(
        tmp_path,
        {
            "partners.model.aml": model,
            "sales.dataset.aml": scoped("sales"),
            "service.dataset.aml": scoped("service"),
        },
    )
    baked = json.loads(catalog_json(root))
    assert len(baked["semantic_source_digest"]) == 64
    for declaration in baked["datasets"]:
        assert declaration["row_rules"] == [
            {
                "field": "partners.region",
                "attribute": "markets",
                "table": "marts.partners",
                "column": "region",
            },
            {
                "field": "partners.unit",
                "attribute": "business_units",
                "table": "marts.partners",
                "column": "business_unit",
            },
        ]
    assert (
        "Rows require partners.unit to match the assigned business_units attribute"
        in baked["metrics"]["sales_count"]["who_may_see"]
    )
    (root / "semantic/service.dataset.aml").write_text(
        "Dataset service { models: [partners] }"
    )
    with pytest.raises(AmlReadError, match=r"exposes marts\.partners"):
        catalog_json(root)
    with pytest.raises(AmlReadError, match=r"exposes marts\.partners"):
        run_rules(root / "semantic")
    (root / "semantic/service.dataset.aml").write_text(scoped("service"))
    (root / "semantic/partners.model.aml").write_text(
        model.replace("#SOURCE.business_unit", "lower(#SOURCE.business_unit)")
    )
    with pytest.raises(AmlReadError, match="dimension bound to a source column"):
        catalog_json(root)


def test_pinned_anfra_reads_a_dataset_with_an_assigned_field(
    subprocess: ModuleType, tmp_path: Path, anfra_tool: str
) -> None:
    model = "fct_orders_base__orders"
    root = project_with(
        tmp_path,
        {
            "datasets/scoped.dataset.aml": f"""Dataset scoped {{
  label: 'Scoped orders'
  data_source_name: 'serve'
  models: [{model}]
  relationships: []
  permission markets {{
    field: r({model}.shipping_country_code)
    operator: 'matches_user_attribute'
    value: 'markets'
  }}
  metric order_count {{
    label: 'Orders' type: 'number' definition: @aql count({model}.order_id);;
  }}
}}
""",
        },
    )
    semantic = root / "semantic"
    source = next(
        (CHECKOUT / "templates/ecommerce/semantic/models").rglob(model + ".model.aml")
    )
    (semantic / "models").mkdir()
    shutil.copyfile(source, semantic / "models" / source.name)
    (semantic / ".anfra").mkdir()
    (semantic / ".anfra/config.yml").write_text(CORE_ANFRA_SETTINGS)
    (semantic / ".anfra/data_sources.yml").write_text(DATA_SOURCES)
    checked = subprocess.run(
        ["docker", "exec", "--workdir", str(semantic), anfra_tool, "anfra", "validate"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert checked.returncode == 0, checked.stdout + checked.stderr
    shown = subprocess.run(
        [
            "docker",
            "exec",
            "--workdir",
            str(semantic),
            anfra_tool,
            "anfra",
            "show",
            "scoped",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    assert shown.returncode == 0, shown.stderr
    assert "order_count" in shown.stdout
    assert dataset_catalog(root)[0]["row_rules"] == [
        {
            "field": model + ".shipping_country_code",
            "attribute": "markets",
            "table": "marts." + model,
            "column": "shipping_country_code",
        }
    ]


@pytest.mark.parametrize(
    "field", ["orders.country", "orders.market", "plans.country", "countries.country"]
)
@pytest.mark.parametrize("variant", ["active", "inactive", "alias"])
def test_shared_plan_dimension_requires_one_row_scope(
    tmp_path: Path, field: str, variant: str
) -> None:
    root = project_with(
        tmp_path,
        {
            "models.aml": """Model orders {
  table_name: 'marts.orders'
  dimension country { type: 'text' }
  dimension market { type: 'text' definition: @sql {{ #SOURCE.country }};; }
}
Model plans {
  table_name: 'marts.plans'
  dimension country { type: 'text' }
}
Model countries {
  table_name: 'marts.countries'
  dimension country { type: 'text' primary_key: true }
}
""",
            "sales.dataset.aml": f"""Dataset sales {{
  models: [orders, plans, countries]
  relationships: [
    relationship(orders.country > countries.country, true, 'one_way'),
    relationship(plans.country > countries.country, true, 'one_way'),
  ]
  permission markets {{
    field: r({field})
    operator: 'matches_user_attribute'
    value: 'markets'
  }}
  metric total {{ definition: @aql count(orders.country);; }}
  metric plan_total {{ definition: @aql count(plans.country);; }}
}}
""",
        },
    )
    if variant == "inactive":
        path = root / "semantic/sales.dataset.aml"
        path.write_text(
            path.read_text().replace(
                "plans.country > countries.country, true",
                "plans.country > countries.country, false",
            )
        )
    elif variant == "alias":
        path = root / "semantic/models.aml"
        path.write_text(
            path.read_text()
            + "\nModel countries_alias { table_name: 'marts.countries' "
            "dimension country { type: 'text' primary_key: true } }\n"
        )
        path = root / "semantic/sales.dataset.aml"
        path.write_text(
            path.read_text()
            .replace(
                "models: [orders, plans, countries]",
                "models: [orders, plans, countries, countries_alias]",
            )
            .replace(
                "plans.country > countries.country",
                "plans.country > countries_alias.country",
            )
        )
    if field != "countries.country":
        with pytest.raises(AmlReadError, match=r"row_permissions\.shared_dimension"):
            catalog_json(root)
    else:
        declaration = dataset_catalog(root)[0]
        assert declaration["row_rules"] == [
            {
                "field": field,
                "attribute": "markets",
                "table": "marts.countries",
                "column": "country",
            }
        ]
        (root / "semantic/leak.dataset.aml").write_text(
            "Dataset leak { models: [plans] }"
        )
        with pytest.raises(AmlReadError, match=r"exposes marts\.plans"):
            catalog_json(root)


def test_a_less_than_join_scopes_both_tables(tmp_path: Path) -> None:
    """anfra accepts relationship(a.x < b.y, ...) too. Which side it treats as
    the many is not modelled, so a row rule on either table reaches both."""
    root = project_with(
        tmp_path,
        {
            "models.aml": """Model orders {
  table_name: 'marts.orders'
  dimension country { type: 'text' }
}
Model countries {
  table_name: 'marts.countries'
  dimension country { type: 'text' primary_key: true }
}
""",
            "sales.dataset.aml": """Dataset sales {
  models: [orders, countries]
  relationships: [
    relationship(countries.country < orders.country, true),
  ]
  permission markets {
    field: r(countries.country)
    operator: 'matches_user_attribute'
    value: 'markets'
  }
  metric total { definition: @aql count(orders.country);; }
}
""",
            "leak.dataset.aml": "Dataset leak { models: [orders] }",
        },
    )
    with pytest.raises(AmlReadError, match=r"exposes marts\.orders"):
        catalog_json(root)


def test_row_joins_hold_only_single_column_equality_joins(tmp_path: Path) -> None:
    """The row rule plan checker accepts declared many-to-one equality joins
    (docs/decisions/row_permissions.md). An interval-overlap join and a composite
    key are valid AML but not that, so the catalog never lists them: a plan that
    reaches a table only through one is refused as an unproved join."""
    root = project_with(
        tmp_path,
        {
            "models.aml": """Model orders {
  table_name: 'marts.orders'
  dimension country { type: 'text' }
  dimension order_id { type: 'text' }
  dimension warehouse_id { type: 'text' }
  dimension order_date { type: 'date' }
}
Model countries {
  table_name: 'marts.countries'
  dimension country { type: 'text' primary_key: true }
}
Model rates {
  table_name: 'marts.rates'
  dimension rate_id { type: 'text' primary_key: true }
  dimension valid_from { type: 'date' }
}
Model shipments {
  table_name: 'marts.shipments'
  dimension order_id { type: 'text' }
  dimension warehouse_id { type: 'text' }
}
Relationship order_rate {
  type: 'many_to_many'
  from: r(orders.order_id)
  to: r(rates.rate_id)
  match: @aql orders.order_date >= rates.valid_from ;;
}
Relationship order_shipment {
  type: 'many_to_one'
  from: r(orders.order_id)
  to: r(shipments.order_id)
  on { from: r(orders.warehouse_id) to: r(shipments.warehouse_id) }
}
""",
            "sales.dataset.aml": """Dataset sales {
  models: [orders, countries, rates, shipments]
  relationships: [
    relationship(orders.country > countries.country, true, 'one_way'),
    relationship(order_rate, true),
    relationship(order_shipment, true),
  ]
  permission markets {
    field: r(countries.country)
    operator: 'matches_user_attribute'
    value: 'markets'
  }
  metric total { definition: @aql count(orders.country);; }
}
""",
        },
    )
    (declaration,) = dataset_catalog(root)
    assert declaration["row_joins"] == [
        {
            "from_table": "marts.orders",
            "from_column": "country",
            "to_table": "marts.countries",
            "to_column": "country",
        }
    ]


def test_a_metric_names_its_datasets_domain_owner(tmp_path: Path) -> None:
    project = project_with(
        tmp_path,
        {
            "owned.dataset.aml": "@tag('domain:sales')\nDataset owned {\n"
            " metric sales { definition: @aql 1;; }\n}\n",
            "loose.dataset.aml": "Dataset loose {\n"
            " metric costs { definition: @aql 1;; }\n}\n",
            "stray.dataset.aml": "@tag('domain:sales')\n@tag('domain:nowhere')\n"
            "Dataset stray {\n metric stock { definition: @aql 1;; }\n}\n",
        },
    )
    (project / "access").mkdir()
    (project / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: sales-data@example.com\n"
    )

    metrics = json.loads(catalog_json(project))["metrics"]

    assert metrics["sales"]["technical_owner"] == "sales-data@example.com"
    # No domain, or one access/domains.yml does not declare: no owner.
    assert metrics["costs"]["technical_owner"] is None
    assert metrics["stock"]["technical_owner"] is None


def commit(project: Path, subject: str, at: str) -> None:
    environment = {
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
        "GIT_AUTHOR_DATE": at,
        "GIT_COMMITTER_DATE": at,
        "GIT_CONFIG_NOSYSTEM": "1",
        "PATH": os.environ["PATH"],
        "HOME": str(project),
    }
    for arguments in (["add", "-A"], ["commit", "-q", "-m", subject]):
        run(["git", *arguments], cwd=project, env=environment, check=True)


def test_each_metric_carries_its_files_history(tmp_path: Path) -> None:
    project = project_with(
        tmp_path / "project",
        {
            "shop.dataset.aml": "Dataset shop {\n"
            " metric sales { definition: @aql 1;; }\n}\n",
            "other.dataset.aml": "Dataset other {\n"
            " metric costs { definition: @aql 1;; }\n}\n",
        },
    )
    # Outside a repository the history is unknown: the key is left out.
    assert "changes" not in json.loads(catalog_json(project))["metrics"]["sales"]

    run(["git", "init", "-q", str(project)], check=True)
    commit(project, "Add the shop", "2026-11-01T09:00:00+01:00")
    shop = project / "semantic/shop.dataset.aml"
    shop.write_text(shop.read_text().replace("1;;", "2;;"))
    commit(project, "Exclude test orders from sales", "2026-11-12T10:30:00+01:00")
    (project / "README.md").write_text("Not a definition.\n")
    commit(project, "Write a readme", "2026-11-13T08:00:00+00:00")

    metrics = json.loads(catalog_json(project))["metrics"]

    assert metrics["sales"]["changes"] == {
        "count": 2,
        "latest": {
            "subject": "Exclude test orders from sales",
            "at": "2026-11-12T09:30:00Z",
        },
    }
    assert metrics["costs"]["changes"] == {
        "count": 1,
        "latest": {"subject": "Add the shop", "at": "2026-11-01T08:00:00Z"},
    }

    # A shallow clone holds part of the history, so its counts would be wrong.
    shallow = tmp_path / "shallow"
    run(
        ["git", "clone", "-q", "--depth", "1", project.as_uri(), str(shallow)],
        check=True,
    )
    assert "changes" not in json.loads(catalog_json(shallow))["metrics"]["sales"]


def test_a_subject_with_separator_bytes_reads_whole(tmp_path: Path) -> None:
    project = project_with(
        tmp_path / "project",
        {
            "shop.dataset.aml": "Dataset shop {\n"
            " metric sales { definition: @aql 1;; }\n}\n"
        },
    )
    run(["git", "init", "-q", str(project)], check=True)
    commit(project, "Add\x1eoops\x1fthe shop", "2026-11-01T09:00:00+01:00")

    changes = json.loads(catalog_json(project))["metrics"]["sales"]["changes"]

    assert changes == {
        "count": 1,
        "latest": {"subject": "Add\x1eoops\x1fthe shop", "at": "2026-11-01T08:00:00Z"},
    }


def test_a_project_inside_another_repository_has_no_history(tmp_path: Path) -> None:
    # The example project lives in the core repository: its commits are the
    # core's, not the project's, so the key is left out.
    outer = tmp_path / "core"
    project = project_with(
        outer / "examples/shop",
        {
            "shop.dataset.aml": "Dataset shop {\n"
            " metric sales { definition: @aql 1;; }\n}\n",
        },
    )
    run(["git", "init", "-q", str(outer)], check=True)
    commit(outer, "Add resource labels to every resource", "2026-11-01T09:00:00+01:00")

    assert "changes" not in json.loads(catalog_json(project))["metrics"]["sales"]
