"""`entity_keys` in metric_values.yml: a column that holds an entity page's key
under another name."""

from pathlib import Path
from typing import Any

import pytest

from metrics_book.checks.entity_keys import findings
from metrics_book.checks.policy_tags import findings as tag_findings
from metrics_book.output import codes

AML = """
Model customers {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.dim_customers'
  dimension customer {
    label: 'Customer' type: 'text' definition: @sql {{ #SOURCE.customer_id }} ;;
  }
}
Model late_orders {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.fct_late_orders'
  dimension customer_id {
    label: 'Customer id' type: 'text' definition: @sql {{ #SOURCE.customer_id }} ;;
  }
  dimension short_id {
    label: 'Short id' type: 'text'
    definition: @sql lower({{ #SOURCE.customer_id }}) ;;
  }
}
"""
PROOF = "{relationships: {arguments: {to: ref('dim_customers'), field: customer_id}}}"
KEY = "late_orders.customer_id: customer"


def project(root: Path, declared: str = KEY, test: str = PROOF, meta: str = "") -> Path:
    for path, text in (
        ("stack.yml", ""),
        ("semantic/shop.model.aml", AML),
        ("semantic/metric_values.yml", f"entity_keys:\n  {declared}\n"),
        ("pages/customers/[customer].yml", "page: Customer\nsections: []\n"),
        (
            "access/policy_tags.yml",
            "tags:\n  pii:\n    description: Points to a person.\n"
            "    applies_when: The column names a person.\n"
            "    examples: [an email address]\n    mask: sha256\n"
            "    aggregates: allowed\n",
        ),
        (
            "transform/models/marts.yml",
            "models:\n"
            "  - name: dim_customers\n"
            "    columns: [{name: customer_id, data_type: text}]\n"
            "  - name: fct_late_orders\n"
            "    columns:\n"
            "      - name: customer_id\n"
            "        data_type: text\n"
            f"        data_tests: [{test}]\n{meta}",
        ),
    ):
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text)
    return root


def codes_of(root: Path) -> list[object]:
    return [finding["code"] for finding in findings(root)]


@pytest.mark.parametrize(
    "test",
    [
        PROOF,
        "{relationships: {to: ref('dim_customers'), field: customer_id}}",
        "{relationships: {arguments: {to: \"ref('shop', 'dim_customers')\", "
        "field: customer_id}, config: {severity: error}}}",
    ],
)
def test_a_tested_key_passes(tmp_path: Path, test: str) -> None:
    assert codes_of(project(tmp_path, test=test)) == []


@pytest.mark.parametrize(
    "test",
    [
        "not_null",
        PROOF.replace("dim_customers", "dim_people"),
        PROOF.replace("field: customer_id", "field: email"),
        PROOF.replace("}}}", "}, config: {where: is_open}}}"),
        PROOF.replace("}}}", "}, config: {severity: warn}}}"),
        PROOF.replace("}}}", "}, config: {error_if: '>10'}}}"),
        PROOF.replace("}}}", "}, config: {enabled: false}}}"),
    ],
)
def test_a_key_no_test_proves_is_refused(tmp_path: Path, test: str) -> None:
    (finding,) = findings(project(tmp_path, test=test))
    assert finding["code"] == codes.ENTITY_KEYS_UNTESTED
    assert finding["line"] == 2
    assert "ref('dim_customers')" in str(finding["suggestion"])


@pytest.mark.parametrize(
    ("declared", "code"),
    [
        ("late_orders.customer: customer", codes.ENTITY_KEYS_UNKNOWN_FIELD),
        ("late_orders.customer_id: partner", codes.ENTITY_KEYS_UNKNOWN_PAGE),
        ("late_orders.short_id: customer", codes.ENTITY_KEYS_WORKED_OUT),
    ],
)
def test_a_key_that_cannot_open_the_page_is_refused(
    tmp_path: Path, declared: str, code: str
) -> None:
    assert codes_of(project(tmp_path, declared)) == [code]


def test_a_tagged_key_is_refused(tmp_path: Path) -> None:
    def tagged(root: Path) -> list[Any]:
        code = codes.POLICY_TAGS_ENTITY_KEY_TAGGED
        return [each for each in tag_findings(root) if each["code"] == code]

    # The tag itself is declared well: the project has nothing else refused.
    assert list(tag_findings(project(tmp_path))) == []
    meta = "        config: {meta: {policy_tags: [pii]}}\n"
    (finding,) = tagged(project(tmp_path, meta=meta))
    assert finding["value"] == "late_orders.customer_id"


@pytest.mark.parametrize(
    "block",
    [
        "table: {rows: people.person, link: 'people/[person]', columns: [people.name]}",
        "table: {rows: [people.name, {dimension: people.person, "
        "link: 'people/[person]'}], columns: [people.name]}",
        "table: {rows: people.name, columns: [{dimension: people.name, "
        "key: people.person, link: 'people/[person]'}]}",
        "table: {rows: people.name, columns: [{dimension: people.person, "
        "link: 'people/[person]'}]}",
        "map: {points: people.person, link: 'people/[person]'}",
        # A field without its model is one of the rows' model, or any so named.
        "table: {rows: people.name, columns: [{dimension: name, "
        "key: person, link: 'people/[person]'}]}",
        "table: {rows: people.name, columns: [{dimension: person, "
        "link: 'people/[person]'}]}",
        "table: {rows: person, link: 'people/[person]', columns: [name]}",
        # The rows are one field and the page opens by the model's own key.
        "table: {rows: people.name, link: 'people/[name]', columns: [people.name]}",
    ],
)
def test_a_link_by_a_tagged_key_is_refused(tmp_path: Path, block: str) -> None:
    root = project(tmp_path)
    people = """
Model people {
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.dim_people'
  TAG
  dimension person {
    label: 'Person' type: 'text' primary_key: true
    definition: @sql {{ #SOURCE.email }} ;;
  }
  dimension name {
    label: 'Name' type: 'text' definition: @sql {{ #SOURCE.name }} ;;
  }
}
"""
    marts = root / "transform/models/marts.yml"
    marts.write_text(
        marts.read_text() + "  - name: dim_people\n    columns:\n"
        "      - {name: email, data_type: text}\n"
        "      - {name: name, data_type: text}\n"
    )
    page = root / "pages/people.yml"
    page.write_text(f"page: People\nsections:\n  - blocks:\n      - {block}\n")
    code = codes.POLICY_TAGS_ENTITY_KEY_TAGGED
    model = root / "semantic/people.model.aml"
    model.write_text(people.replace("TAG", ""))
    assert [each for each in tag_findings(root) if each["code"] == code] == []
    model.write_text(people.replace("TAG", "@tag('policy:pii')"))
    (finding,) = [each for each in tag_findings(root) if each["code"] == code]
    assert (finding["value"], finding["line"]) == ("people.person", 4)
    assert "people/[" in str(finding["suggestion"])


def test_a_key_whose_page_is_read_by_a_tagged_field_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path)
    model = root / "semantic/shop.model.aml"
    model.write_text(
        AML.replace(
            "  dimension customer {", "  @tag('policy:pii')\n  dimension customer {"
        )
    )
    code = codes.POLICY_TAGS_ENTITY_KEY_TAGGED
    (finding,) = [each for each in tag_findings(root) if each["code"] == code]
    assert finding["value"] == "customers.customer"


def test_a_key_made_of_a_tagged_field_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path)
    model = root / "semantic/shop.model.aml"
    whole = "definition: @sql {{ #SOURCE.customer_id }} ;;\n  }\n"
    email = f"  dimension email {{\n    label: 'Email' type: 'text' {whole}"
    text = AML.replace(
        whole, f"definition: @sql lower({{{{ email }}}}) ;;\n  }}\nTAG{email}", 1
    )
    code = codes.POLICY_TAGS_ENTITY_KEY_TAGGED
    model.write_text(text.replace("TAG", ""))
    assert [each for each in tag_findings(root) if each["code"] == code] == []
    model.write_text(text.replace("TAG", "  @tag('policy:pii')\n"))
    (finding,) = [each for each in tag_findings(root) if each["code"] == code]
    assert finding["value"] == "customers.customer"


@pytest.mark.parametrize("key", ["badge", "customers.badge"])
def test_a_key_written_in_a_dataset_file_is_refused(tmp_path: Path, key: str) -> None:
    root = project(tmp_path)
    (root / "pages/people.yml").write_text(
        "page: People\nsections:\n  - blocks:\n      - table: "
        f"{{rows: {key}, link: 'customers/[customer]', "
        "columns: [customers.customer]}\n"
    )
    dataset = root / "semantic/shop.dataset.aml"
    text = """
Dataset shop {
  data_source_name: 'serve'
  models: [customers]
  TAG
  dimension badge {
    model: customers label: 'Badge' type: 'text'
    definition: @aql customers.customer ;;
  }
}
"""
    code = codes.POLICY_TAGS_ENTITY_KEY_TAGGED
    dataset.write_text(text.replace("TAG", ""))
    assert [each for each in tag_findings(root) if each["code"] == code] == []
    dataset.write_text(text.replace("TAG", "@tag('policy:pii')"))
    (finding,) = [each for each in tag_findings(root) if each["code"] == code]
    assert (finding["value"], finding["line"]) == ("customers.badge", 4)
