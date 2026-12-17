"""mb tags: list, show, apply and candidates on a copy of the example project."""

import fcntl
import hashlib
import json
import os
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks import policy_tags
from metrics_book.cli import app
from metrics_book.commands import tags
from metrics_book.output import codes

SOURCES = "transform/models/templates/ecommerce/sources/sample_ecommerce/sources.yml"
MARTS = (
    "transform/models/templates/ecommerce/base_packages/customers_base/marts/marts.yml"
)


@pytest.fixture
def project(repo_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "project"
    shutil.copytree(
        repo_root / "examples/ecommerce",
        root,
        ignore=shutil.ignore_patterns("dbt_packages", "target", ".metrics_book"),
    )
    monkeypatch.chdir(root)
    return root


# Every test copies the same example project, and `mb tags` compiles it with dbt
# before it traces a column, which took 50 s a call on a busy test VM. The
# session compiles each distinct project once, shared by its xdist workers under
# a lock, and gives a copy that manifest under its own path. The key is every
# project file but the ones dbt never reads.
NOT_READ_BY_DBT = {".metrics_book", "target", "dbt_packages", "logs"}


def dbt_inputs(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        if (
            relative.parts[0] == "access"
            or NOT_READ_BY_DBT.intersection(relative.parts)
            or not path.is_file()
        ):
            continue
        content = path.read_bytes()
        digest.update(f"{relative}\0{len(content)}\0".encode())
        digest.update(content)
    return digest.hexdigest()


@pytest.fixture(scope="session")
def manifests(tmp_path_factory: pytest.TempPathFactory) -> Path:
    # A worker's base folder sits in the session's own; without xdist it is it.
    base = tmp_path_factory.getbasetemp()
    store = (base.parent if os.environ.get("PYTEST_XDIST_WORKER") else base) / (
        "tags_manifests"
    )
    store.mkdir(exist_ok=True)
    return store


@pytest.fixture(autouse=True)
def compile_once(monkeypatch: pytest.MonkeyPatch, manifests: Path) -> None:
    compile_project = policy_tags._Compiled.manifest

    def manifest(compiled: policy_tags._Compiled) -> dict[str, Any]:
        if compiled._manifest is None:
            root = str(compiled.root.resolve())
            key = dbt_inputs(compiled.root)
            stored = manifests / f"{key}.json"
            with (manifests / f"{key}.lock").open("w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if stored.is_file():
                    saved = json.loads(stored.read_text())
                    compiled._manifest = json.loads(
                        saved["manifest"].replace(
                            json.dumps(saved["root"])[1:-1], json.dumps(root)[1:-1]
                        )
                    )
                    compiled.unread = saved["unread"]
                else:
                    document = compile_project(compiled)
                    stored.write_text(
                        json.dumps(
                            {
                                "root": root,
                                "manifest": json.dumps(document),
                                "unread": compiled.unread,
                            }
                        )
                    )
        assert compiled._manifest is not None
        return compiled._manifest

    monkeypatch.setattr(policy_tags._Compiled, "manifest", manifest)


def add_tag(project: Path, name: str, mask: str, aggregates: str) -> None:
    path = project / "access/policy_tags.yml"
    path.write_text(
        path.read_text()
        + f"  {name}:\n    description: Pay.\n    applies_when: Pay columns.\n"
        + f"    examples: [base_salary]\n    {mask}\n    {aggregates}\n"
    )


def run(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["tags", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)


def columns_of(document: dict[str, Any], name: str) -> list[str]:
    tag = next(each for each in document["tags"] if each["name"] == name)
    return [each.get("column") or each["field"] for each in tag["applied"]]


@pytest.mark.usefixtures("project")
def test_list_shows_each_tag_its_policy_and_where_it_is_applied() -> None:
    code, document = run()

    assert code == 0
    (pii,) = document["tags"]
    assert pii["mask"] == "sha256"
    assert pii["aggregates"] == "count_only"
    assert "round_step" not in pii
    assert pii["examples"][0].startswith("email")
    # The sample's one personal column is its invented customer email, tagged
    # on the source and every column built from it.
    assert sorted(columns_of(document, "pii")) == EMAIL_PATH
    assert document["declassified"] == []


@pytest.mark.usefixtures("project")
def test_tags_list_is_what_bare_tags_runs() -> None:
    # General M3: suggestions and the "command" field name mb tags list.
    code, listed = run("list")
    bare_code, bare = run()

    assert (code, bare_code) == (0, 0)
    assert listed == bare
    assert listed["command"] == "tags list"


def test_list_and_show_name_a_round_mask_and_its_step(project: Path) -> None:
    add_tag(project, "pay", "mask: {round: {step: 10000}}", "aggregates: deny")

    code, document = run("show", "pay")

    assert code == 0
    assert document["tag"]["mask"] == "round"
    assert document["tag"]["round_step"] == 10000
    result = CliRunner().invoke(app, ["tags"])
    assert "pay: Pay. (mask round to 10000, aggregates deny, 0 applied)" in (
        result.stdout
    )


def test_show_says_what_allowed_aggregates_reveal(project: Path) -> None:
    add_tag(project, "pay", "mask: sha256_number", "aggregates: allowed")

    result = CliRunner().invoke(app, ["tags", "show", "pay"])

    assert result.exit_code == 0
    assert (
        "Aggregates allowed: anyone can compute aggregates on real values, "
        "including per person when a per-person dimension exists; use "
        "count_only or deny to hide individual values"
    ) in result.stdout


@pytest.mark.usefixtures("project")
def test_show_gives_one_tag_and_refuses_an_undeclared_one() -> None:
    code, document = run("show", "pii")
    assert code == 0
    assert document["tag"]["owner"] == "privacy@example.com"

    code, document = run("show", "salary")
    assert code == 1
    (refusal,) = document["refusals"]
    assert refusal["code"] == codes.POLICY_TAGS_UNDECLARED
    assert refusal["value"] == "salary"
    assert "pii" in refusal["suggestion"]


def test_apply_with_dry_run_shows_the_diff_and_writes_nothing(project: Path) -> None:
    before = (project / MARTS).read_text()

    code, document = run(
        "apply", "pii", "dim_customers_base__customers.customer_id", "--dry-run"
    )

    assert code == 0
    assert document["changed"] == [MARTS]
    assert "+" in document["diff"]
    assert "policy_tags: [pii]" in document["diff"]
    assert (project / MARTS).read_text() == before


def test_apply_edits_the_model_yaml_keeping_its_comments(project: Path) -> None:
    before = (project / MARTS).read_text()

    code, document = run(
        "apply", "pii", "dim_customers_base__customers.customer_country_code"
    )

    assert code == 0
    assert document["changed"] == [MARTS]
    after = (project / MARTS).read_text()
    assert [line for line in before.splitlines() if line.lstrip().startswith("#")] == [
        line for line in after.splitlines() if line.lstrip().startswith("#")
    ]
    models = yaml.safe_load(after)["models"]
    column = next(
        c
        for m in models
        if m["name"] == "dim_customers_base__customers"
        for c in m["columns"]
        if c["name"] == "customer_country_code"
    )
    # config.meta wins over meta in dbt, so the tag goes where meta already is.
    assert column["config"]["meta"]["policy_tags"] == ["pii"]
    assert "profile_categories" in column["config"]["meta"]["metrics_book"]
    _, listed = run()
    assert "dim_customers_base__customers.customer_country_code" in columns_of(
        listed, "pii"
    )


def test_apply_adds_meta_to_a_source_column_without_it(project: Path) -> None:
    code, document = run("apply", "pii", "sample_ecommerce.products.title")

    assert code == 0
    assert document["changed"] == [SOURCES]
    sources = yaml.safe_load((project / SOURCES).read_text())["sources"][0]
    products = next(t for t in sources["tables"] if t["name"] == "products")
    title = next(c for c in products["columns"] if c["name"] == "title")
    assert title["meta"] == {"policy_tags": ["pii"]}


def test_apply_extends_a_flow_meta_and_a_list(project: Path) -> None:
    run("apply", "pii", "sample_ecommerce.products.title")
    add_tag(project, "salary", "mask: null", "aggregates: deny")

    code, _ = run("apply", "salary", "sample_ecommerce.products.title")
    assert code == 0
    code, _ = run("apply", "salary", "sample_ecommerce.customers.customer_id")
    assert code == 0

    sources = yaml.safe_load((project / SOURCES).read_text())["sources"][0]
    tables = {t["name"]: t for t in sources["tables"]}
    title = next(c for c in tables["products"]["columns"] if c["name"] == "title")
    assert title["meta"] == {"policy_tags": ["pii", "salary"]}
    customer = next(
        c for c in tables["customers"]["columns"] if c["name"] == "customer_id"
    )
    assert customer["meta"] == {"policy_tags": ["salary"]}


def test_apply_keeps_a_tag_in_meta_when_config_meta_has_none(project: Path) -> None:
    # dbt reads config.meta over meta key by key: a tag written into a
    # config.meta without policy_tags would hide the ones meta already holds.
    text = (project / SOURCES).read_text()
    marker = "          - name: title\n"
    both = (
        marker + "            meta: { policy_tags: [pii] }\n"
        "            config: { meta: { owner: shop } }\n"
    )
    (project / SOURCES).write_text(text.replace(marker, both, 1))
    add_tag(project, "salary", "mask: sha256", "aggregates: count_only")

    code, _ = run("apply", "salary", "sample_ecommerce.products.title")

    assert code == 0
    sources = yaml.safe_load((project / SOURCES).read_text())["sources"][0]
    products = next(t for t in sources["tables"] if t["name"] == "products")
    title = next(c for c in products["columns"] if c["name"] == "title")
    assert title["meta"] == {"policy_tags": ["pii", "salary"]}
    assert title["config"] == {"meta": {"owner": "shop"}}


def test_apply_refuses_a_mask_that_does_not_fit_the_column_type(
    project: Path,
) -> None:
    add_tag(project, "pay", "mask: {round: {step: 10000}}", "aggregates: deny")
    before = (project / SOURCES).read_text()

    code, document = run("apply", "pay", "sample_ecommerce.products.title")

    assert code == 1
    (refusal,) = document["refusals"]
    assert refusal["code"] == codes.POLICY_TAGS_MASK_TYPE
    assert refusal["value"] == "string"
    assert "sha256" in refusal["suggestion"]
    assert (project / SOURCES).read_text() == before
    code, _ = run("apply", "pay", "sample_ecommerce.variants.price")
    assert code == 0


def test_apply_refuses_an_edit_that_drops_a_tag_and_writes_nothing(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    run("apply", "pii", "sample_ecommerce.products.title")
    add_tag(project, "salary", "mask: sha256", "aggregates: count_only")
    before = (project / SOURCES).read_text()
    marker = "meta: { policy_tags: [pii] }"
    monkeypatch.setattr(
        tags,
        "_edited",
        lambda text, column, tag: text.replace(
            marker, f"meta: {{ policy_tags: [{tag}] }}"
        ),
    )

    code, document = run("apply", "salary", "sample_ecommerce.products.title")

    assert code == 1
    (refusal,) = document["refusals"]
    assert refusal["code"] == codes.POLICY_TAGS_EDIT_REFUSED
    assert "drops pii" in refusal["rule"]
    assert (project / SOURCES).read_text() == before


def test_apply_keeps_crlf_line_endings(project: Path) -> None:
    path = project / SOURCES
    path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))

    code, _ = run("apply", "pii", "sample_ecommerce.products.title")

    assert code == 0
    written = path.read_bytes()
    assert b"policy_tags: [pii]" in written
    assert written.count(b"\n") == written.count(b"\r\n")


def test_apply_to_a_column_already_carrying_the_tag_changes_nothing(
    project: Path,
) -> None:
    run("apply", "pii", "sample_ecommerce.customers.customer_id")

    code, document = run("apply", "pii", "sample_ecommerce.customers.customer_id")

    assert code == 0
    assert document["changed"] == []
    assert document["already_tagged"] is True
    # General Low 3: without a walk it says only what it checked.
    text = CliRunner().invoke(
        app, ["tags", "apply", "pii", "sample_ecommerce.customers.customer_id"]
    )
    assert text.exit_code == 0
    assert "already carries pii" in text.stdout
    assert "every column it reaches" not in text.stdout


def test_list_and_apply_reach_seed_and_snapshot_columns(project: Path) -> None:
    seeds = project / "transform/seeds/seeds.yml"
    seeds.parent.mkdir(exist_ok=True)
    seeds.write_text(
        "seeds:\n  - name: staff\n    columns:\n"
        "      - name: email\n        data_type: string\n"
        "        meta: { policy_tags: [pii] }\n"
    )
    snapshots = project / "transform/snapshots/snapshots.yml"
    snapshots.parent.mkdir()
    snapshots.write_text(
        "snapshots:\n  - name: staff_history\n    columns:\n"
        "      - name: email\n        data_type: string\n"
    )

    code, document = run("apply", "pii", "staff_history.email")

    assert code == 0
    assert document["changed"] == ["transform/snapshots/snapshots.yml"]
    _, listed = run()
    assert sorted(columns_of(listed, "pii")) == sorted(
        [*EMAIL_PATH, "staff.email", "staff_history.email"]
    )


@pytest.mark.usefixtures("project")
def test_apply_refuses_a_column_no_yaml_declares() -> None:
    code, document = run("apply", "pii", "dim_customers_base__customers.nope")

    assert code == 1
    (refusal,) = document["refusals"]
    assert refusal["code"] == codes.POLICY_TAGS_COLUMN_UNKNOWN
    assert "marts.yml" in refusal["suggestion"]


def test_candidates_are_hints_from_names_and_descriptions(project: Path) -> None:
    text = (project / SOURCES).read_text()
    marker = "          - name: created_at\n"
    email = (
        "          - name: contact_email\n"
        "            data_type: string\n"
        "            description: Where we write to the customer.\n"
    )
    (project / SOURCES).write_text(text.replace(marker, email + marker, 1))

    code, document = run("candidates", "pii")

    assert code == 0
    assert "Hints only" in document["hint"]
    found = {each["column"]: each for each in document["candidates"]}
    assert found["sample_ecommerce.customers.contact_email"]["matched"] == ["email"]
    assert "sample_ecommerce.customers.customer_id" not in found


@pytest.mark.usefixtures("project")
def test_candidates_on_the_sample_data_find_nothing_left_to_tag() -> None:
    # Every column along the email's path carries pii, and no other sample
    # column matches an example.
    code, document = run("candidates", "pii")

    assert code == 0
    assert document["candidates"] == []


FILLER_EMAIL = "stg_customers_base__sample_ecommerce_customers.customer_email"
EMAIL_PATH = sorted(
    [
        "sample_ecommerce.customers.email",
        FILLER_EMAIL,
        "stg_customers_base__customers.customer_email",
        "dim_customers_base__customers.customer_email",
    ]
)
CRM = """version: 2
sources:
  - name: crm
    tables:
      - name: contacts
        columns:
          - name: email
      - name: suppliers
        columns:
          - name: email
models:
  - name: stg_crm__contacts
    columns:
      - name: email
  - name: dim_contacts
    columns:
      - name: email
"""


def test_candidates_list_each_source_column_and_group_same_named_models(
    project: Path,
) -> None:
    (project / "transform/models/crm.yml").write_text(CRM)

    code, document = run("candidates", "pii")
    text = CliRunner().invoke(app, ["tags", "candidates", "pii"]).stdout

    assert code == 0
    found = {each["column"]: each for each in document["candidates"]}
    # Two sources are two values, so neither hides the other.
    assert set(found) == {
        "crm.contacts.email",
        "crm.suppliers.email",
        "stg_crm__contacts.email",
    }
    assert found["crm.contacts.email"]["same_named"] == []
    assert found["crm.suppliers.email"]["same_named"] == []
    assert found["stg_crm__contacts.email"]["same_named"] == ["dim_contacts.email"]
    assert "stg_crm__contacts.email: matches email (and 1 same-named model column)" in (
        text
    )
    assert "downstream" not in text


def test_candidates_match_whole_words_and_phrases(
    project: Path,
) -> None:
    text = (project / SOURCES).read_text()
    marker = "          - name: created_at\n"
    added = (
        "          - name: phone_number\n            data_type: string\n"
        "          - name: telephone_country\n            data_type: string\n"
        "          - name: bio\n            data_type: string\n"
        "            description: A free-text note a person wrote about themselves.\n"
        "          - name: memo\n            data_type: string\n"
        "            description: A note about the person who wrote the order.\n"
    )
    (project / SOURCES).write_text(text.replace(marker, added + marker, 1))
    marts = (project / MARTS).read_text()
    marker = "      - name: customer_country_code\n"
    copy = "      - name: phone_number\n        data_type: string\n"
    (project / MARTS).write_text(marts.replace(marker, copy + marker, 1))

    code, document = run("candidates", "pii")

    assert code == 0
    found = {each["column"]: each for each in document["candidates"]}
    assert set(found) == {
        "sample_ecommerce.customers.phone_number",
        "sample_ecommerce.customers.bio",
        "dim_customers_base__customers.phone_number",
    }
    phone = found["sample_ecommerce.customers.phone_number"]
    assert phone["matched"] == ["phone"]
    assert phone["same_named"] == []
    assert found["sample_ecommerce.customers.bio"]["matched"] == [
        "a free-text note a person wrote about themselves"
    ]


def test_an_unreadable_tags_file_refuses_with_the_readers_suggestion(
    project: Path, tmp_path: Path
) -> None:
    # General L7: the reader's suggestion reaches the refusal.
    target = tmp_path / "elsewhere.yml"
    path = project / "access/policy_tags.yml"
    target.write_bytes(path.read_bytes())
    path.unlink()
    path.symlink_to(target)

    code, document = run()

    assert code == 2
    (refusal,) = document["refusals"]
    assert refusal["field"] == "access/policy_tags.yml"
    assert refusal["suggestion"] == (
        "Replace the link with a regular access/policy_tags.yml."
    )


INHERITED = """version: 2
sources:
  - name: crm
    tables:
      - name: contacts
        columns:
          - name: email
            meta:
              policy_tags: [pii]
models:
  - name: stg_crm__contacts
    columns:
      - name: email
  - name: dim_contacts
    columns:
      - name: email
      - name: contact_email
      - name: email_domain
"""
CRM_MODELS = {
    "stg_crm__contacts.sql": "select email from {{ source('crm', 'contacts') }}\n",
    "dim_contacts.sql": "select email, email as contact_email, "
    "split_part(email, '@', 2) as email_domain, email as extra "
    "from {{ ref('stg_crm__contacts') }}\n",
}
DERIVED = [
    "stg_crm__contacts.email",
    "dim_contacts.email",
    "dim_contacts.contact_email",
    "dim_contacts.email_domain",
]


def crm(project: Path, yaml_text: str = INHERITED) -> Path:
    models = project / "transform/models"
    (models / "crm.yml").write_text(yaml_text)
    for name, sql in CRM_MODELS.items():
        (models / name).write_text(sql)
    return models / "crm.yml"


def crm_refusals(project: Path) -> list[tuple[str, str]]:
    return [
        (str(finding["code"]), str(finding["field"]).rsplit(":", 1)[-1])
        for finding in policy_tags.findings(project)
        if "crm" in str(finding["field"]) or "contacts" in str(finding["field"])
    ]


def test_list_names_each_lineage_refusal_with_the_command_that_fixes_it(
    project: Path,
) -> None:
    crm(project)

    code, document = run()

    assert code == 0
    found = {
        str(each["field"]).rsplit(":", 1)[-1]: each
        for each in document["lineage_refusals"]
        if "contacts" in str(each["field"])
    }
    assert sorted(found) == sorted(
        [f"{column}.meta.policy_tags" for column in DERIVED]
        + ["dim_contacts.extra.meta.policy_tags"]
    )
    email = found["stg_crm__contacts.email.meta.policy_tags"]
    assert email["code"] == codes.POLICY_TAGS_LINEAGE_UNTAGGED
    # General Low 4: the whole finding, as mb check prints it.
    assert {"file", "line", "rule"} <= set(email)
    assert str(email["suggestion"]).startswith(
        "mb tags apply pii crm.contacts.email --downstream"
    )
    code, shown = run("show", "pii")
    assert code == 0
    assert any("contacts" in str(each["field"]) for each in shown["lineage_refusals"])


def test_apply_downstream_writes_every_derived_column_all_or_none(
    project: Path,
) -> None:
    path = crm(project)
    before = path.read_text()

    code, document = run(
        "apply", "pii", "crm.contacts.email", "--downstream", "--dry-run"
    )

    assert code == 0
    assert document["tagged"] == DERIVED
    assert document["changed"] == ["transform/models/crm.yml"]
    assert document["diff"].count("policy_tags: [pii]") == len(DERIVED)
    assert path.read_text() == before
    # extra is derived too, but no YAML declares it, so it is not written.
    assert document["needs_review"] == [
        {
            "column": "dim_contacts.extra",
            "reason": "no YAML declares the column: declare it under "
            "dim_contacts's columns, then rerun",
        }
    ]

    code, document = run("apply", "pii", "crm.contacts.email", "--downstream")

    assert code == 0
    assert document["tagged"] == DERIVED
    after = yaml.safe_load(path.read_text())
    tagged = {
        f"{model['name']}.{column['name']}"
        for model in after["models"]
        for column in model["columns"]
        if "pii" in column.get("meta", {}).get("policy_tags", [])
    }
    assert tagged == set(DERIVED)
    # Only the undeclared column is left for mb check to refuse.
    assert crm_refusals(project) == [
        (codes.POLICY_TAGS_LINEAGE_UNTAGGED, "dim_contacts.extra.meta.policy_tags")
    ]


def test_apply_downstream_skips_a_column_that_declassifies_the_tag(
    project: Path,
) -> None:
    declassified = INHERITED.replace(
        "      - name: email_domain\n",
        "      - name: email_domain\n"
        '        meta: { declassify: { pii: "Only the domain is left" } }\n',
    )
    crm(project, declassified)

    code, document = run("apply", "pii", "crm.contacts.email", "--downstream")

    assert code == 0
    assert "dim_contacts.email_domain" not in document["tagged"]
    assert (
        codes.POLICY_TAGS_DECLASSIFIED,
        "dim_contacts.email_domain.meta.declassify.pii",
    ) in crm_refusals(project)


def test_apply_upstream_writes_pass_through_columns_never_computed_ones(
    project: Path,
) -> None:
    clear = INHERITED.replace(
        "            meta:\n              policy_tags: [pii]\n", ""
    ).replace(
        "      - name: contact_email\n",
        "      - name: contact_email\n        meta: { policy_tags: [pii] }\n",
    )
    crm(project, clear)
    refused = crm_refusals(project)
    assert (
        codes.POLICY_TAGS_UPSTREAM_UNTAGGED,
        "dim_contacts.contact_email.meta.policy_tags",
    ) in refused

    code, document = run("apply", "pii", "dim_contacts.contact_email", "--upstream")

    assert code == 0
    assert document["tagged"] == ["stg_crm__contacts.email", "crm.contacts.email"]
    # email_domain is computed, so a tag on it asks nothing of the columns above.
    code, document = run("apply", "pii", "dim_contacts.email_domain", "--upstream")
    assert code == 0
    assert document["tagged"] == ["dim_contacts.email_domain"]


def test_candidates_skip_columns_that_already_carry_the_tag(project: Path) -> None:
    crm(project)

    code, document = run("candidates", "pii")

    # Nothing is inherited: the models' email columns are candidates until
    # they carry the tag in their own meta.
    assert code == 0
    listed = [each["column"] for each in document["candidates"]]
    assert "stg_crm__contacts.email" in listed
    assert "crm.contacts.email" not in listed

    run("apply", "pii", "crm.contacts.email", "--downstream")
    code, document = run("candidates", "pii")

    assert code == 0
    assert not any("contacts" in str(each["column"]) for each in document["candidates"])
