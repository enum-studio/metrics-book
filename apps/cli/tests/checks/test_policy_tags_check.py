"""mb check's policy_tags check: every refusal has a stable code, the field, the
value, the rule and a suggestion, and declassifications are listed."""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.checks import policy_tags
from metrics_book.output import codes
from metrics_book.project.policy_tags import mask_fits
from metrics_book.verify.roles import FUNCTIONAL_ROLES

PII = """\
  pii:
    description: Identifies a person.
    applies_when: Where the value enters the project.
    examples: [email]
    mask: sha256
    aggregates: allowed
"""
PHONE = """\
  phone:
    description: A phone number.
    applies_when: Phone columns.
    examples: [phone]
    mask: last4
    aggregates: count_only
"""
SOURCES = """\
sources:
  - name: shop
    tables:
      - name: customers
        columns:
          - name: email
            data_type: string
            meta: { pii: true }
          - name: phone
            data_type: integer
            meta: { policy_tags: [phone] }
          - name: note
            meta: { policy_tags: [health] }
models:
  - name: dim_customers
    columns:
      - name: email_domain
        data_type: string
        meta:
          declassify: { pii: "Only the domain is kept" }
      - name: country
        meta:
          declassify: { pii: "" }
"""
AML = """\
Model dim_customers {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.dim_customers'

  @tag('policy:salary')
  dimension email_domain {
    type: 'text'
    definition: @sql {{ #SOURCE.email_domain }};;
  }
}
"""


def project(tmp_path: Path, tags: str = PII + PHONE) -> Path:
    root = tmp_path / "project"
    (root / "access").mkdir(parents=True)
    (root / "stack.yml").write_text("name: test\n")
    (root / "access/policy_tags.yml").write_text("tags:\n" + tags)
    (root / "transform/models").mkdir(parents=True)
    (root / "transform/models/shop.yml").write_text(SOURCES)
    (root / "semantic/models").mkdir(parents=True)
    (root / "semantic/models/dim_customers.model.aml").write_text(AML)
    return root


def dbt_project(root: Path) -> Path:
    """Makes the project's transform a dbt project, so the guard traces it."""
    (root / "transform/dbt_project.yml").write_text("name: test\n")
    return root


def compiled(raw_code: str) -> dict[str, object]:
    """What dbt compile writes for SOURCES: dim_customers reads shop.customers
    through `raw_code`."""
    text = {"data_type": "text", "meta": {}}
    return {
        "metadata": {"project_name": "test"},
        "sources": {
            "source.test.shop.customers": {
                "resource_type": "source",
                "source_name": "shop",
                "name": "customers",
                "relation_name": '"db"."shop"."customers"',
                "columns": {
                    "email": {"name": "email", "meta": {"pii": True}},
                    "phone": {"name": "phone", "meta": {"policy_tags": ["phone"]}},
                },
            }
        },
        "nodes": {
            "model.test.dim_customers": {
                "resource_type": "model",
                "package_name": "test",
                "name": "dim_customers",
                "relation_name": '"db"."marts"."dim_customers"',
                "depends_on": {"nodes": ["source.test.shop.customers"]},
                "raw_code": raw_code,
                "columns": {
                    "email_domain": {
                        "name": "email_domain",
                        **text,
                        "meta": {"declassify": {"pii": "Only the domain is kept"}},
                    },
                    "country": {"name": "country", **text},
                },
            }
        },
    }


@pytest.fixture
def upstream(monkeypatch: pytest.MonkeyPatch) -> None:
    # What dbt compile reports: dim_customers computes email_domain from the
    # tagged email.
    manifest = compiled(
        "select split_part(email, '@', 2) as email_domain, country "
        "from {{ source('shop', 'customers') }}"
    )
    monkeypatch.setattr(policy_tags._Compiled, "manifest", lambda self: manifest)


def by_code(root: Path) -> dict[str, list[dict[str, object]]]:
    found: dict[str, list[dict[str, object]]] = {}
    for finding in policy_tags.findings(root):
        assert {"file", "line", "what", "code", "field", "value", "rule"} <= set(
            finding
        )
        assert finding["suggestion"]
        found.setdefault(str(finding["code"]), []).append(finding)
    return found


@pytest.mark.usefixtures("upstream")
def test_each_refusal_names_its_field_and_a_suggestion(tmp_path: Path) -> None:
    found = by_code(dbt_project(project(tmp_path)))

    assert [f["value"] for f in found[codes.POLICY_TAGS_UNDECLARED]] == [
        "health",
        "salary",
    ]
    assert [f["field"] for f in found[codes.POLICY_TAGS_MASK_TYPE]] == [
        "transform/models/shop.yml:shop.customers.phone"
    ]
    assert found[codes.POLICY_TAGS_MASK_TYPE][0]["value"] == "integer"
    assert [f["field"] for f in found[codes.POLICY_TAGS_DECLASSIFY_REASON]] == [
        "transform/models/shop.yml:dim_customers.country.meta.declassify.pii"
    ]
    assert found[codes.POLICY_TAGS_DECLASSIFIED] == [
        {
            "file": str(tmp_path / "project/transform/models/shop.yml"),
            "line": 17,
            "what": "dim_customers.email_domain declassifies pii: "
            "Only the domain is kept",
            "code": codes.POLICY_TAGS_DECLASSIFIED,
            "field": "transform/models/shop.yml:dim_customers.email_domain"
            ".meta.declassify.pii",
            "value": "Only the domain is kept",
            "rule": "Listed for review; a declassification does not fail the "
            "check. The column does not carry the tag, so masking leaves it clear.",
            "suggestion": "None needed.",
        }
    ]


def test_a_declared_tag_missing_a_required_field_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path, PII.replace("    mask: sha256\n", "") + PHONE)
    (root / "transform/models/shop.yml").unlink()
    (root / "semantic/models/dim_customers.model.aml").unlink()

    found = by_code(root)

    assert list(found) == [codes.POLICY_TAGS_FIELD_MISSING]
    (missing,) = found[codes.POLICY_TAGS_FIELD_MISSING]
    assert missing["field"] == "access/policy_tags.yml:tags.pii.mask"
    assert "applies_when" in str(missing["suggestion"])


def only_tags(tmp_path: Path, tags: str) -> Path:
    root = project(tmp_path, tags)
    (root / "transform/models/shop.yml").unlink()
    (root / "semantic/models/dim_customers.model.aml").unlink()
    return root


@pytest.mark.parametrize(
    "mask",
    [
        "sha256",
        "sha256_number",
        "null",
        "'null'",
        "constant",
        "last4",
        "year",
        "{round: {step: 10000}}",
    ],
)
def test_every_mask_of_the_spec_is_accepted(tmp_path: Path, mask: str) -> None:
    root = only_tags(tmp_path, PII.replace("mask: sha256", f"mask: {mask}"))

    assert by_code(root) == {}


@pytest.mark.parametrize(
    ("mask", "field"),
    [
        ("hash", "mask"),
        ("round", "mask"),
        ("{round: {step: 0}}", "mask"),
        ("{round: {step: 2.5}}", "mask"),
        ("{round: {}}", "mask"),
        ("{round: {step: 10}, extra: 1}", "mask"),
    ],
)
def test_a_mask_outside_the_spec_is_refused(
    tmp_path: Path, mask: str, field: str
) -> None:
    root = only_tags(tmp_path, PII.replace("mask: sha256", f"mask: {mask}"))

    (refused,) = by_code(root)[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == f"access/policy_tags.yml:tags.pii.{field}"
    assert "round: {step: 10000}" in str(refused["suggestion"])


@pytest.mark.parametrize("aggregates", ["masked", "count", "none"])
def test_aggregates_outside_the_spec_are_refused(
    tmp_path: Path, aggregates: str
) -> None:
    root = only_tags(
        tmp_path, PII.replace("aggregates: allowed", f"aggregates: {aggregates}")
    )

    (refused,) = by_code(root)[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == "access/policy_tags.yml:tags.pii.aggregates"
    assert "count_only" in str(refused["suggestion"])


@pytest.mark.parametrize("aggregates", ["allowed", "count_only"])
def test_a_deny_mask_needs_aggregates_deny(tmp_path: Path, aggregates: str) -> None:
    tag = PII.replace("mask: sha256", "mask: deny").replace(
        "aggregates: allowed", f"aggregates: {aggregates}"
    )

    (refused,) = by_code(only_tags(tmp_path, tag))[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == "access/policy_tags.yml:tags.pii.aggregates"
    assert refused["value"] == aggregates
    assert "aggregates: deny" in str(refused["suggestion"])
    denied = tag.replace(f"aggregates: {aggregates}", "aggregates: deny")
    assert by_code(only_tags(tmp_path / "denied", denied)) == {}


def test_more_than_fifty_tags_are_refused(tmp_path: Path) -> None:
    many = "".join(PII.replace("pii:", f"tag_{n}:") for n in range(51))

    (refused,) = by_code(only_tags(tmp_path, many))[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == "access/policy_tags.yml:tags"
    assert "50" in str(refused["rule"])


def test_a_tag_whose_reader_role_is_a_functional_role_is_refused(
    tmp_path: Path,
) -> None:
    root = only_tags(tmp_path, PII + PII.replace("pii:", "ops:"))

    (refused,) = by_code(root)[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == "access/policy_tags.yml:tags.ops"
    assert refused["value"] == "ops"
    assert "ops_reader" in str(refused["rule"])


@pytest.mark.parametrize(
    ("mask", "data_type", "fits"),
    [
        ("sha256_number", "integer", True),
        ("sha256_number", "numeric(18, 2)", True),
        ("sha256_number", "string", False),
        ("{round: {step: 100}}", "bigint", True),
        ("{round: {step: 100}}", "double precision", True),
        ("{round: {step: 100}}", "date", False),
        ("{round: {step: 100}}", "interval", False),
        ("sha256", "boolean", True),
        ("deny", "date", True),
    ],
)
def test_number_masks_need_a_number(
    tmp_path: Path, mask: str, data_type: str, fits: bool
) -> None:
    aggregates = "deny" if mask == "deny" else "allowed"
    tag = PII.replace("mask: sha256", f"mask: {mask}").replace(
        "aggregates: allowed", f"aggregates: {aggregates}"
    )
    root = project(tmp_path, tag)
    (root / "semantic/models/dim_customers.model.aml").unlink()
    (root / "transform/models/shop.yml").write_text(
        "sources:\n  - name: shop\n    tables:\n      - name: pay\n"
        "        columns:\n"
        f"          - name: amount\n            data_type: {data_type}\n"
        "            meta: { policy_tags: [pii] }\n"
    )

    found = by_code(root)

    if fits:
        assert found == {}
    else:
        (refused,) = found[codes.POLICY_TAGS_MASK_TYPE]
        assert refused["value"] == data_type
        assert "sha256_number and round need a number" in str(refused["rule"])


def test_seed_and_snapshot_columns_are_read(tmp_path: Path) -> None:
    root = project(tmp_path)
    (root / "semantic/models/dim_customers.model.aml").unlink()
    (root / "transform/models/shop.yml").unlink()
    (root / "transform/dbt_project.yml").write_text("name: shop\nseed-paths: [data]\n")
    (root / "transform/data").mkdir()
    (root / "transform/data/seeds.yml").write_text(
        "seeds:\n  - name: people\n    columns:\n"
        "      - name: email\n        meta: { policy_tags: [health] }\n"
    )
    (root / "transform/snapshots").mkdir()
    (root / "transform/snapshots/snapshots.yml").write_text(
        "snapshots:\n  - name: people_history\n    columns:\n"
        "      - name: email\n        meta: { policy_tags: [salary] }\n"
    )

    found = by_code(root)

    assert [(f["field"], f["line"]) for f in found[codes.POLICY_TAGS_UNDECLARED]] == [
        ("transform/data/seeds.yml:people.email", 4),
        ("transform/snapshots/snapshots.yml:people_history.email", 4),
    ]


def test_a_mask_that_is_not_one_of_the_five_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path, PII.replace("mask: sha256", "mask: rot13"))
    (root / "transform/models/shop.yml").unlink()
    (root / "semantic/models/dim_customers.model.aml").unlink()

    (refused,) = by_code(root)[codes.POLICY_TAGS_FIELD_INVALID]

    assert refused["field"] == "access/policy_tags.yml:tags.pii.mask"
    assert refused["value"] == "rot13"


def test_a_declassify_of_a_tag_nothing_upstream_carries_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # email_domain is a constant: its lineage brings no tag to it.
    manifest = compiled(
        "select 'x' as email_domain, country from {{ source('shop', 'customers') }}"
    )
    monkeypatch.setattr(policy_tags._Compiled, "manifest", lambda self: manifest)

    found = by_code(dbt_project(project(tmp_path)))

    (refused,) = found[codes.POLICY_TAGS_DECLASSIFY_NOT_INHERITED]
    assert refused["value"] == "pii"
    assert codes.POLICY_TAGS_DECLASSIFIED not in found


def test_a_declassify_of_a_value_passed_through_unchanged_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Security L1: a rename cannot have hashed the email."""
    manifest = compiled(
        "select email as email_domain, country from {{ source('shop', 'customers') }}"
    )
    monkeypatch.setattr(policy_tags._Compiled, "manifest", lambda self: manifest)

    found = by_code(dbt_project(project(tmp_path)))

    (refused,) = found[codes.POLICY_TAGS_DECLASSIFY_UNCHANGED]
    assert refused["value"] == "pii"
    assert "shop.customers.email" in str(refused["what"])
    assert "mb tags apply pii dim_customers.email_domain" in str(refused["suggestion"])
    assert codes.POLICY_TAGS_DECLASSIFIED not in found
    assert codes.POLICY_TAGS_LINEAGE_UNTAGGED not in found


@pytest.mark.parametrize(
    "changed",
    [
        "transform/models/marts/dim_people.py",
        "transform/seeds/people.csv",
        "transform/snapshots/people.sql",
        "transform/macros/extra_columns.sql",
        "transform/packages.yml",
    ],
)
def test_any_change_under_transform_selects_the_check(
    tmp_path: Path, changed: str
) -> None:
    """Security M3: a Python model or a seed can carry a tagged value too."""
    root = project(tmp_path)

    assert policy_tags.project_of(root / changed) == root
    assert policy_tags.project_of(root / "README.md") is None


def test_year_fits_a_timestamp_and_last4_text(tmp_path: Path) -> None:
    year = PII.replace("pii:", "birth:").replace("mask: sha256", "mask: year")
    root = project(tmp_path, PII + PHONE + year)
    (root / "transform/models/shop.yml").write_text(
        "sources:\n  - name: shop\n    tables:\n      - name: people\n"
        "        columns:\n"
        "          - name: born_at\n            data_type: timestamp with time zone\n"
        "            meta: { policy_tags: [birth] }\n"
        "          - name: phone\n            data_type: varchar(20)\n"
        "            meta: { policy_tags: [phone] }\n"
        "          - name: born_on\n"
        "            meta: { policy_tags: [birth] }\n"
    )
    (root / "semantic/models/dim_customers.model.aml").unlink()

    found = by_code(root)

    assert list(found) == [codes.POLICY_TAGS_MASK_TYPE]
    assert found[codes.POLICY_TAGS_MASK_TYPE][0]["value"] == "undeclared"


@pytest.mark.parametrize(
    "data_type",
    [
        "TIMESTAMP_NTZ",
        "timestamp_ltz(9)",
        "TIMESTAMP_TZ",
        "datetime2(7)",
        "DATETIMEOFFSET",
        "timestamp_ns",
        "date",
    ],
)
def test_year_fits_every_warehouse_s_timestamp(data_type: str) -> None:
    # General L4 of fix 3d: Snowflake's and SQL Server's timestamps are real ones.
    assert mask_fits("year", data_type) is True


@pytest.mark.parametrize("data_type", ["time", "interval", "varchar", "date[]"])
def test_year_fits_no_other_type(data_type: str) -> None:
    assert mask_fits("year", data_type) is False


def test_an_array_column_fits_only_a_mask_that_replaces_the_whole_value(
    tmp_path: Path,
) -> None:
    year = PII.replace("pii:", "birth:").replace("mask: sha256", "mask: year")
    root = project(tmp_path, PII + PHONE + year)
    (root / "transform/models/shop.yml").write_text(
        "sources:\n  - name: shop\n    tables:\n      - name: people\n"
        "        columns:\n"
        "          - name: born\n            data_type: date[]\n"
        "            meta: { policy_tags: [birth] }\n"
        "          - name: phones\n            data_type: varchar[]\n"
        "            meta: { policy_tags: [phone] }\n"
        "          - name: emails\n            data_type: ARRAY<STRING>\n"
        "            meta: { policy_tags: [pii] }\n"
    )
    (root / "semantic/models/dim_customers.model.aml").unlink()

    found = by_code(root)

    assert list(found) == [codes.POLICY_TAGS_MASK_TYPE]
    assert sorted(
        str(each["value"]) for each in found[codes.POLICY_TAGS_MASK_TYPE]
    ) == [
        "date[]",
        "varchar[]",
    ]


def test_a_project_without_the_file_passes_and_pii_is_no_tag(tmp_path: Path) -> None:
    root = project(tmp_path)
    (root / "access/policy_tags.yml").unlink()
    (root / "semantic/models/dim_customers.model.aml").unlink()
    (root / "transform/models/shop.yml").write_text(
        SOURCES.split("          - name: phone")[0]
    )

    assert by_code(root) == {}


def example(repo_root: Path, tmp_path: Path) -> Path:
    root = tmp_path / "example"
    shutil.copytree(
        repo_root / "examples/ecommerce",
        root,
        ignore=shutil.ignore_patterns("dbt_packages", "target", ".metrics_book"),
    )
    return root


def test_a_declassify_reads_what_is_upstream_from_dbt_parse(
    repo_root: Path, tmp_path: Path
) -> None:
    root = example(repo_root, tmp_path)
    sources = next(root.rglob("sample_ecommerce/sources.yml"))
    marker = "          - name: country_code\n"
    tagged = marker + "            meta: { policy_tags: [pii] }\n"
    sources.write_text(sources.read_text().replace(marker, tagged, 1))
    marker = "      - name: customer_country_code\n"
    declassify = '        meta:\n          declassify: { pii: "Shared by many" }\n'
    staging = next(root.rglob("customers_base/staging/sample_ecommerce.yml"))
    staging.write_text(staging.read_text().replace(marker, marker + declassify, 1))
    products = next(root.rglob("products_base/marts/marts.yml"))
    marker = "      - name: product_title\n"
    products.write_text(products.read_text().replace(marker, marker + declassify, 1))

    found = by_code(root)

    # The staging model upper-cases the customers source's country_code, now
    # pii, which it reads from dbt parse. Upper-casing leaves the value what it
    # was, so its declassify is refused like a pass-through (wave 4b security
    # L4); nothing upstream of the products mart carries pii.
    (unchanged,) = found[codes.POLICY_TAGS_DECLASSIFY_UNCHANGED]
    assert "stg_customers_base__sample_ecommerce_customers.customer_country_code" in (
        str(unchanged["field"])
    )
    assert codes.POLICY_TAGS_DECLASSIFIED not in found
    (refused,) = found[codes.POLICY_TAGS_DECLASSIFY_NOT_INHERITED]
    assert "product_title" in str(refused["field"])


def test_the_example_project_passes(repo_root: Path, tmp_path: Path) -> None:
    root = example(repo_root, tmp_path)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.policy_tags",
            str(root / "access/policy_tags.yml"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )

    assert (result.returncode, result.stdout) == (0, ""), result.stderr


def test_the_check_exits_one_on_a_refusal_and_prints_finding_lines(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    (root / "transform/models/shop.yml").write_text(SOURCES.split("models:")[0])

    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.policy_tags",
            str(root / "transform/models/shop.yml"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 1
    lines = [json.loads(line) for line in result.stdout.splitlines()]
    assert {line["code"] for line in lines} == {
        codes.POLICY_TAGS_UNDECLARED,
        codes.POLICY_TAGS_MASK_TYPE,
    }


@pytest.mark.parametrize(
    "policy",
    [
        "apps/cli/src/metrics_book/assets/project/access/policies/policy_tag.yaml",
        "examples/ecommerce/access/policies/policy_tag.yaml",
    ],
)
def test_the_shipped_policy_never_unmasks_for_a_functional_role(
    repo_root: Path, policy: str
) -> None:
    # access/tests/policy_tag_test.yaml proves the rule in Cerbos; this keeps
    # its list the one mb check refuses tag names by.
    text = (repo_root / policy).read_text()

    assert f"in {json.dumps(list(FUNCTIONAL_ROLES))}" in text


MART_TAGGED = """\
models:
  - name: dim_customers
    columns:
      - name: email
        data_type: string
        meta: { policy_tags: [pii] }
"""


def parsed_manifest(raw_code: str) -> dict[str, object]:
    """What dbt parse writes for dim_customers reading shop.customers."""
    text = {"data_type": "text", "meta": {}}
    return {
        "metadata": {"project_name": "test"},
        "sources": {
            "source.test.shop.customers": {
                "resource_type": "source",
                "source_name": "shop",
                "name": "customers",
                "relation_name": '"db"."shop"."customers"',
                "columns": {
                    "id": {"name": "id", **text},
                    "email": {"name": "email", **text},
                },
            }
        },
        "nodes": {
            "model.test.dim_customers": {
                "resource_type": "model",
                "package_name": "test",
                "name": "dim_customers",
                "relation_name": '"db"."marts"."dim_customers"',
                "depends_on": {"nodes": ["source.test.shop.customers"]},
                "raw_code": raw_code,
                "columns": {
                    "id": {"name": "id", **text},
                    "email": {
                        "name": "email",
                        "data_type": "text",
                        "meta": {"policy_tags": ["pii"]},
                    },
                },
            }
        },
    }


@pytest.mark.parametrize(
    ("raw_code", "suggestion"),
    [
        # Unknown lineage: the same-named source column must carry it.
        (
            "select * from {{ source('shop', 'customers') }} {{ var('x') }}",
            "mb tags apply pii shop.customers.email",
        ),
        # A pass-through: the source column must carry it too.
        (
            "select id, email from {{ source('shop', 'customers') }}",
            "mb tags apply pii dim_customers.email --upstream",
        ),
        # A computation: known, so the tag stays on the mart column alone.
        (
            "select id, lower(email) as email from {{ source('shop', 'customers') }}",
            None,
        ),
    ],
)
def test_a_mart_tag_passing_an_untagged_column_through_is_refused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_code: str,
    suggestion: str | None,
) -> None:
    root = dbt_project(project(tmp_path, PII))
    (root / "transform/models/shop.yml").write_text(MART_TAGGED)
    manifest = parsed_manifest(raw_code)
    monkeypatch.setattr(policy_tags._Compiled, "manifest", lambda self: manifest)

    found = by_code(root).get(codes.POLICY_TAGS_UPSTREAM_UNTAGGED, [])

    if suggestion is None:
        assert found == []
        return
    (refusal,) = found
    assert (
        refusal["field"]
        == "transform/models/shop.yml:dim_customers.email.meta.policy_tags"
    )
    assert refusal["value"] == "shop.customers.email"
    assert refusal["suggestion"] == suggestion
    # Once the source column carries it, nothing is refused.
    columns = manifest["sources"]["source.test.shop.customers"]["columns"]  # type: ignore[index]
    columns["email"]["meta"] = {"policy_tags": ["pii"]}
    assert codes.POLICY_TAGS_UPSTREAM_UNTAGGED not in by_code(root)


NOTES_MART = """\
models:
  - name: fct_notes
    columns:
      - name: customer_email
        data_type: string
        meta: {meta}
      - name: channel
        data_type: string
"""
NOTES_AML = """\
Model fct_notes {{
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.fct_notes'
{own}
  dimension customer_email {{
    type: 'text'
    definition: @sql {{{{ #SOURCE.customer_email }}}};;
  }}
  dimension channel {{
    type: 'text'
    definition: @sql {{{{ #SOURCE.channel }}}};;
  }}
}}
"""


def notes_project(
    tmp_path: Path, meta: str = "{ policy_tags: [pii] }", own: str = ""
) -> Path:
    root = project(tmp_path, PII)
    # Only the notes mart: nothing else in the project is refused.
    (root / "transform/models/shop.yml").unlink()
    (root / "semantic/models/dim_customers.model.aml").unlink()
    (root / "transform/models/notes.yml").write_text(NOTES_MART.format(meta=meta))
    (root / "semantic/models/fct_notes.model.aml").write_text(NOTES_AML.format(own=own))
    (root / "records").mkdir()
    (root / "records/annotation.yml").write_text(
        "attach:\n  metrics: any\n  date: range\n"
        "  narrow_by: [fct_notes.channel, fct_notes.customer_email]\n"
        "fields:\n  - { name: text, type: text, required: true }\n"
        "edit: own\n"
    )
    return root


def test_a_narrow_by_dimension_carrying_a_tag_warns_and_passes(
    tmp_path: Path,
) -> None:
    root = notes_project(tmp_path)

    (warning,) = by_code(root)[codes.POLICY_TAGS_NARROW_BY_TAGGED]

    assert warning["severity"] == "warning"
    assert warning["field"] == "records/annotation.yml:attach.narrow_by[1]"
    assert warning["value"] == "fct_notes.customer_email"
    assert warning["line"] == 4
    assert "pii" in str(warning["what"])
    assert "untagged dimension" in str(warning["suggestion"])
    # A warning never fails the check: the run exits 0 and prints it.
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.policy_tags",
            str(root / "records/annotation.yml"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout
    assert codes.POLICY_TAGS_NARROW_BY_TAGGED in result.stdout


def test_a_narrow_by_dimension_with_its_own_policy_tag_warns(tmp_path: Path) -> None:
    root = notes_project(tmp_path, meta="{}", own="  @tag('policy:pii')")
    # The own tag sits before the first dimension, customer_email.
    found = by_code(root).get(codes.POLICY_TAGS_NARROW_BY_TAGGED, [])

    assert [each["value"] for each in found] == ["fct_notes.customer_email"]


@pytest.mark.parametrize(
    "meta",
    [
        # Untagged: nothing to mask.
        "{}",
        # Declassified with a reason: the column does not carry the tag.
        '{ declassify: { pii: "Hashed upstream with the project salt" } }',
    ],
)
def test_a_narrow_by_dimension_without_a_tag_is_silent(
    tmp_path: Path, meta: str
) -> None:
    root = notes_project(tmp_path, meta=meta)

    assert codes.POLICY_TAGS_NARROW_BY_TAGGED not in by_code(root)


def budget_project(tmp_path: Path, meta: str = "{ policy_tags: [pii] }") -> Path:
    root = notes_project(tmp_path, meta=meta)
    (root / "records/annotation.yml").unlink()
    (root / "records/budget.yml").write_text(
        "attach:\n  metrics: [orders]\n  date: period\n"
        "split_by:\n  orders: [channel, buyer]\n"
        "fields:\n  - { name: value, type: number, required: true }\n"
        "edit: owner\n"
    )
    (root / "semantic/metric_values.yml").write_text(
        "datasets:\n  fct_notes:\n    breakdowns:\n"
        "      channel: fct_notes.channel\n"
        "      buyer: fct_notes.customer_email\n"
    )
    return root


def test_a_budget_split_by_a_tagged_dimension_warns_and_passes(
    tmp_path: Path,
) -> None:
    root = budget_project(tmp_path)

    (warning,) = by_code(root)[codes.POLICY_TAGS_SPLIT_BY_TAGGED]

    assert warning["severity"] == "warning"
    assert warning["field"] == "records/budget.yml:split_by.orders"
    assert warning["value"] == "buyer"
    assert warning["line"] == 5
    assert "pii" in str(warning["what"])
    assert "_split_value" in str(warning["suggestion"])
    # The narrow_by code is untouched: a budget has no narrow_by here.
    assert codes.POLICY_TAGS_NARROW_BY_TAGGED not in by_code(root)
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.policy_tags",
            str(root / "records/budget.yml"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout
    assert codes.POLICY_TAGS_SPLIT_BY_TAGGED in result.stdout


def test_a_budget_split_by_an_untagged_dimension_is_silent(tmp_path: Path) -> None:
    root = budget_project(tmp_path, meta="{}")

    assert codes.POLICY_TAGS_SPLIT_BY_TAGGED not in by_code(root)


def test_an_order_over_a_tagged_dimension_is_refused(tmp_path: Path) -> None:
    # The order is sent with the page as written: nothing masks it there.
    root = budget_project(tmp_path)
    path = root / "semantic/metric_values.yml"
    with path.open("a") as values:
        values.write(
            "value_order:\n"
            "  fct_notes.channel: [web]\n"
            "  fct_notes.customer_email: [ada@example.com]\n"
        )

    (refusal,) = by_code(root)[codes.POLICY_TAGS_VALUE_ORDER_TAGGED]

    assert refusal["value"] == "fct_notes.customer_email"
    assert refusal["field"] == (
        "semantic/metric_values.yml:value_order.fct_notes.customer_email"
    )
    assert refusal.get("severity") != "warning"
    assert "ada@example.com" not in str(refusal)
    # A branch that changes this file alone still runs the check.
    result = subprocess.run(
        [sys.executable, "-m", "metrics_book.checks.policy_tags", str(path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert codes.POLICY_TAGS_VALUE_ORDER_TAGGED in result.stdout


def test_an_order_over_a_dataset_s_own_tagged_dimension_is_refused(
    tmp_path: Path,
) -> None:
    root = budget_project(tmp_path)
    (root / "semantic/datasets").mkdir(exist_ok=True)
    (root / "semantic/datasets/notes.dataset.aml").write_text(
        "Dataset notes {\n  models: [fct_notes]\n"
        "  dimension buyer {\n    model: fct_notes\n    type: 'text'\n"
        "    definition: @sql {{ #SOURCE.customer_email }} ;;\n  }\n}\n"
    )
    # Another dataset's untagged field of the same name does not hide the tag.
    (root / "semantic/datasets/other.dataset.aml").write_text(
        "Dataset other {\n  models: [fct_notes]\n"
        "  dimension buyer {\n    model: fct_notes\n    type: 'text'\n"
        "    definition: @sql {{ #SOURCE.channel }} ;;\n  }\n}\n"
    )
    (root / "semantic/metric_values.yml").write_text(
        "value_order:\n  notes.buyer: [ada@example.com]\n"
        "  fct_notes.buyer: [ada@example.com]\n"
    )

    refusals = by_code(root)[codes.POLICY_TAGS_VALUE_ORDER_TAGGED]

    assert [each["value"] for each in refusals] == ["fct_notes.buyer", "notes.buyer"]
