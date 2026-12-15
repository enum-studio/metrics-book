"""The domains checks: what each refusal carries and the suggestion that passes
(docs/specs/2026-11-29-access-by-domain.md, decision 3)."""

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

from metrics_book.assets import ASSETS
from metrics_book.checks import domains as check
from metrics_book.checks.domains import (
    changes_against_base,
    check_root,
    groups_findings,
    is_domain_input,
)
from metrics_book.checks.findings import render_finding
from metrics_book.output import codes
from metrics_book.project.domains import groups_text, load_domains

DOMAINS = """domains:
  sales:
    owner: sales@example.com
  people:
    owner: hr@example.com
"""


def model(name: str) -> str:
    return f"""Model {name} {{
  type: 'table'
  data_source_name: 'serve'
  table_name: 'marts.{name}'
  dimension id {{
    label: 'Id'
    type: 'text'
    primary_key: true
    definition: @sql {{{{ #SOURCE.id }}}};;
  }}
}}
"""


def dataset(name: str, models: str, domain: str | None, metric: str | None) -> str:
    tag = f"@tag('domain:{domain}')\n" if domain else ""
    body = (
        f"""  @tag('domain:{metric}')
  metric {name}_count {{
    label: 'Count'
    type: 'number'
    definition: @aql count({models}.id);;
  }}
"""
        if metric
        else ""
    )
    return f"""{tag}Dataset {name} {{
  label: '{name}'
  data_source_name: 'serve'
  models: [{models}]
  relationships: []
{body}}}
"""


def project(tmp_path: Path, files: dict[str, str] | None = None) -> Path:
    base = {
        "stack.yml": "format: 1\n",
        "access/domains.yml": DOMAINS,
        "semantic/models/fct_orders.model.aml": model("fct_orders"),
        "semantic/models/fct_pay.model.aml": model("fct_pay"),
        "semantic/datasets/sales.dataset.aml": dataset(
            "sales", "fct_orders", "sales", "sales.orders"
        ),
        "semantic/datasets/people.dataset.aml": dataset(
            "people", "fct_pay", "people", "people"
        ),
    }
    for relative, text in {**base, **(files or {})}.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text)
    return tmp_path


def codes_of(findings: list[dict[str, object]]) -> list[str]:
    return [str(each["code"]) for each in findings]


def only(findings: list[dict[str, object]]) -> dict[str, object]:
    assert len(findings) == 1, findings
    return findings[0]


def test_a_project_that_declares_what_it_uses_passes(tmp_path: Path) -> None:
    assert check_root(project(tmp_path)) == []


def test_a_dataset_tagged_with_an_undeclared_domain_gets_the_nearest(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_orders", "sale", None
            )
        },
    )

    found = only(check_root(root))

    assert found["code"] == codes.DOMAINS_UNDECLARED
    assert found["value"] == "sale"
    assert str(found["field"]).endswith("sales.dataset.aml:tags")
    assert found["suggestion"] == "Use sales, the nearest declared domain."
    # The suggestion, applied: the check passes.
    path = root / "semantic/datasets/sales.dataset.aml"
    path.write_text(path.read_text().replace("domain:sale'", "domain:sales'"))
    assert check_root(root) == []


def test_an_undeclared_domain_with_no_near_name_gets_the_entry_to_add(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_orders", "zzz", None
            )
        },
    )

    found = only(check_root(root))

    assert found["suggestion"] == (
        "Declare it in access/domains.yml: domains: {zzz: {owner: <email>}}, or "
        "use a declared domain."
    )
    # The entry it names, added: the check passes.
    domains = root / "access/domains.yml"
    domains.write_text(domains.read_text() + "  zzz:\n    owner: z@example.com\n")
    assert check_root(root) == []


def test_a_dataset_with_no_domain_or_two_is_refused(tmp_path: Path) -> None:
    none = project(
        tmp_path / "a",
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_orders", None, None
            )
        },
    )
    two = project(
        tmp_path / "b",
        {
            "semantic/datasets/sales.dataset.aml": "@tag('domain:sales')\n"
            + dataset("sales", "fct_orders", "people", None)
        },
    )

    assert codes_of(check_root(none)) == [codes.DOMAINS_DATASET_MISSING]
    found = only(check_root(two))
    assert found["code"] == codes.DOMAINS_DATASET_MISSING
    assert found["value"] == ["sales", "people"]
    assert "exactly one" in str(found["rule"])
    assert found["suggestion"] == (
        "Give dataset sales the one tag @tag('domain:sales') and remove any "
        "other domain: tag."
    )
    # The suggestion, applied to each: the check passes.
    for root in (none, two):
        path = root / "semantic/datasets/sales.dataset.aml"
        path.write_text(
            "@tag('domain:sales')\n"
            + path.read_text()
            .replace("@tag('domain:sales')\n", "")
            .replace("@tag('domain:people')\n", "")
        )
        assert check_root(root) == []


def test_a_metric_outside_its_datasets_domain_is_refused_with_the_domain_to_use(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_orders", "sales", "people.pay"
            )
        },
    )

    found = only(check_root(root))

    assert found["code"] == codes.DOMAINS_METRIC_MISMATCH
    assert found["value"] == "people.pay"
    assert str(found["suggestion"]).startswith("Tag the metric domain:sales.pay")
    path = root / "semantic/datasets/sales.dataset.aml"
    path.write_text(path.read_text().replace("domain:people.pay", "domain:sales.pay"))
    assert check_root(root) == []


def test_a_metric_domain_is_declared_by_its_first_segment(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_orders", "sales", "nowhere.deep.down"
            )
        },
    )

    assert codes_of(check_root(root)) == [
        codes.DOMAINS_UNDECLARED,
        codes.DOMAINS_METRIC_MISMATCH,
    ]


def term(domain: str) -> str:
    return f"---\nname: Cohort\ndomain: {domain}\n---\nOne group.\n"


def test_a_term_is_listed_under_a_declared_domain(tmp_path: Path) -> None:
    tagged = model("fct_orders").replace(
        "  dimension", "  @tag('term')\n  @tag('domain:sale.orders')\n  dimension", 1
    )
    root = project(
        tmp_path,
        {
            "terms/cohort.md": term("peple.hiring"),
            "terms/season.md": "---\nname: Season\n---\nA part of the year.\n",
            "semantic/models/fct_orders.model.aml": tagged,
        },
    )

    dimension, file = check_root(root)

    assert [dimension["code"], file["code"]] == [codes.DOMAINS_UNDECLARED] * 2
    assert dimension["suggestion"] == "Use sales, the nearest declared domain."
    assert file["field"] == "terms/cohort.md:domain"
    assert file["value"] == "peple.hiring"
    assert file["suggestion"] == "Use people, the nearest declared domain."
    # The suggestions, applied: the folder after the dot declares nothing.
    (root / "terms/cohort.md").write_text(term("people.hiring"))
    path = root / "semantic/models/fct_orders.model.aml"
    path.write_text(tagged.replace("domain:sale.", "domain:sales."))
    assert check_root(root) == []


def test_a_linked_folder_of_terms_is_refused(tmp_path: Path) -> None:
    root = project(tmp_path, {"elsewhere/cohort.md": term("peple.hiring")})
    (root / "terms").mkdir(exist_ok=True)
    (root / "terms/linked").symlink_to(root / "elsewhere")

    found = only(check_root(root))

    assert found["code"] == codes.SEMANTIC_FILE_LINKED
    assert str(root / "terms/linked") in str(found["what"])
    # The link alone, as a commit adds it, selects this check.
    assert is_domain_input(root / "terms/linked")


def test_a_broken_link_hides_no_other_term(tmp_path: Path) -> None:
    root = project(tmp_path, {"terms/cohort.md": term("peple.hiring")})
    (root / "terms/broken.md").symlink_to(root / "gone.md")

    # The semantic check refuses the link; this one still reads the rest.
    assert only(check_root(root))["field"] == "terms/cohort.md:domain"


def test_a_dbt_group_and_a_source_domain_must_be_declared(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "transform/dbt_project.yml": (
                "name: p\nmodels:\n  p:\n    people:\n      +group: peple\n"
            ),
            "transform/models/sources.yml": "sources:\n  - name: hr\n    tables:\n"
            "      - name: salaries\n        config:\n          meta:\n"
            "            domain: finanse\n",
            "transform/models/fct_x.sql": "{{ config(group='slaes') }}\nselect 1\n",
        },
    )

    found = check_root(root)

    assert sorted((str(e["value"]), str(e["suggestion"])) for e in found) == [
        (
            "finanse",
            "Declare it in access/domains.yml: domains: {finanse: "
            "{owner: <email>}}, or use a declared domain.",
        ),
        ("peple", "Use people, the nearest declared domain."),
        ("slaes", "Use sales, the nearest declared domain."),
    ]
    # Each suggestion, applied: the check passes.
    for relative, old, new in (
        ("transform/dbt_project.yml", "peple", "people"),
        ("transform/models/fct_x.sql", "slaes", "sales"),
    ):
        (root / relative).write_text((root / relative).read_text().replace(old, new))
    domains = root / "access/domains.yml"
    domains.write_text(domains.read_text() + "  finanse:\n    owner: f@example.com\n")
    assert check_root(root) == []


def test_a_models_meta_domain_is_misplaced_and_never_read_as_a_raw_table(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "transform/dbt_project.yml": (
                "name: p\nmodels:\n  p:\n    people:\n      +meta:\n"
                "        domain: people\n"
            ),
            "transform/models/fct_x.yml": "models:\n  - name: fct_x\n    config:\n"
            "      meta:\n        domain: people\n    columns:\n      - name: pay\n"
            "        meta:\n          domain: people\n",
        },
    )

    found = check_root(root)

    assert sorted((e["code"], e["field"]) for e in found) == [
        (codes.DOMAINS_MISPLACED, "transform/dbt_project.yml:models.p.people"),
        (codes.DOMAINS_MISPLACED, "transform/models/fct_x.yml:fct_x"),
        (codes.DOMAINS_MISPLACED, "transform/models/fct_x.yml:fct_x.pay"),
    ]
    assert "+group: people" in str(found[0]["suggestion"])
    # Each suggestion, applied: meta.domain gone, the folder's +group set.
    (root / "transform/dbt_project.yml").write_text(
        "name: p\nmodels:\n  p:\n    people:\n      +group: people\n"
    )
    (root / "transform/models/fct_x.yml").write_text(
        "models:\n  - name: fct_x\n    columns:\n      - name: pay\n"
    )
    assert check_root(root) == []


def test_a_domain_that_is_not_a_string_is_refused_with_its_value(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "transform/models/sources.yml": "sources:\n  - name: hr\n    config:\n"
            "      meta:\n        domain: [people]\n    tables:\n"
            "      - name: salaries\n",
        },
    )

    found = only(check_root(root))

    assert found["code"] == codes.DOMAINS_UNDECLARED
    assert found["value"] == '["people"]'
    sources = root / "transform/models/sources.yml"
    sources.write_text(sources.read_text().replace("[people]", "people"))
    assert check_root(root) == []


def test_a_dotted_dataset_domain_is_checked_in_full(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/people.dataset.aml": dataset(
                "people", "fct_pay", "people.hr", "people"
            )
        },
    )

    found = [e for e in check_root(root) if e["code"] == codes.DOMAINS_UNDECLARED]

    assert [(e["field"], e["value"]) for e in found] == [
        ("semantic/datasets/people.dataset.aml:tags", "people.hr")
    ]
    assert found[0]["suggestion"] == "Use people, the nearest declared domain."
    path = root / "semantic/datasets/people.dataset.aml"
    path.write_text(path.read_text().replace("domain:people.hr'", "domain:people'"))
    assert check_root(root) == []


def test_a_dataset_with_an_undeclared_tag_gets_the_nearest_name(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/people.dataset.aml": dataset(
                "people", "fct_pay", None, None
            ).replace("Dataset", "@tag('domain:peple')\n@tag('domain:x')\nDataset")
        },
    )

    found = [e for e in check_root(root) if e["code"] == codes.DOMAINS_DATASET_MISSING]

    assert found[0]["suggestion"] == (
        "Give dataset people the one tag @tag('domain:people') and remove any "
        "other domain: tag."
    )
    path = root / "semantic/datasets/people.dataset.aml"
    path.write_text(
        path.read_text().replace(
            "@tag('domain:peple')\n@tag('domain:x')\n", "@tag('domain:people')\n"
        )
    )
    assert check_root(root) == []


RESTRICTED = DOMAINS.replace("hr@example.com", "hr@example.com\n    restricted: true")
POLICIES = ASSETS / "project/access/policies"


def _current_policies() -> dict[str, str]:
    return {
        f"access/policies/{name}": (POLICIES / name).read_text()
        for name in ("dataset_readers.yaml", "domain.yaml")
    }


def test_a_restricted_domain_with_the_current_policies_passes(
    tmp_path: Path,
) -> None:
    root = project(tmp_path, {"access/domains.yml": RESTRICTED, **_current_policies()})

    assert check_root(root) == []


READER_GAPS = [
    "dataset_readers.yaml open_reader: R.attr.declared == true",
    "dataset_readers.yaml open_reader: R.attr.restricted == false",
    "dataset_readers.yaml domain_reader: R.attr.declared == true",
]
# An older reader rule that reads tags, with both attributes named in a comment
# and in a rule of the project's own: neither is a condition of the reader rules.
OLD_READERS_WITH_COMMENTS = """# R.attr.declared and R.attr.restricted: see domain.yaml
apiVersion: api.cerbos.dev/v1
derivedRoles:
  name: dataset_readers
  definitions:
    - name: open_reader
      parentRoles: [viewer]
      condition:
        match:
          expr: size(R.attr.tags) > 0
    - name: own_reader
      parentRoles: [viewer]
      condition:
        match:
          expr: R.attr.declared == true && R.attr.restricted == false
"""


@pytest.mark.parametrize(
    ("drop", "replace", "missing"),
    [
        ("access/policies/domain.yaml", None, ["domain.yaml resource domain: open"]),
        ("access/policies/dataset_readers.yaml", None, READER_GAPS),
        (None, OLD_READERS_WITH_COMMENTS, READER_GAPS),
    ],
)
def test_a_restricted_domain_the_projects_own_policies_cannot_enforce_is_refused(
    tmp_path: Path, drop: str | None, replace: str | None, missing: list[str]
) -> None:
    files = {"access/domains.yml": RESTRICTED, **_current_policies()}
    if drop is not None:
        del files[drop]
    if replace is not None:
        files["access/policies/dataset_readers.yaml"] = replace
    root = project(tmp_path, files)

    found = only(check_root(root))

    assert found["code"] == codes.DOMAINS_POLICIES_OUTDATED
    assert found["field"] == "access/policies"
    assert found["value"] == missing
    assert "mb access policies sync" in str(found["suggestion"])
    # The suggestion passes: copying the current policies clears the refusal.
    for relative, text in _current_policies().items():
        (root / relative).write_text(text)
    assert check_root(root) == []


def test_an_unrestricted_project_keeps_its_own_policies(tmp_path: Path) -> None:
    assert check_root(project(tmp_path, {})) == []


@pytest.mark.parametrize(
    "tag",
    [
        "sensitivity:restricted",
        "sensitivity:confidential",
        "Sensitivity:restricted",
        "Sensitivity :x",
    ],
)
def test_the_retired_sensitivity_tag_is_refused_with_a_restricted_domain(
    tmp_path: Path, tag: str
) -> None:
    root = project(tmp_path, {})
    path = root / "semantic/datasets/sales.dataset.aml"
    path.write_text(
        path.read_text().replace(
            "@tag('domain:sales')", f"@tag('domain:sales')\n@tag('{tag}')", 1
        )
    )

    found = only(check_root(root))

    assert found["code"] == codes.ACCESS_SENSITIVITY_TAG_RETIRED
    assert found["value"] == tag
    assert str(found["field"]).endswith("dataset sales:tags")
    assert found["suggestion"] == (
        f"Remove @tag('{tag}'). To keep dataset sales from viewer, also set "
        "restricted: true on sales in access/domains.yml. Then run mb access "
        "policies sync, since this project's policies cannot enforce a "
        "restricted domain yet."
    )
    # Each step of the suggestion, as written, and the check passes.
    path.write_text(path.read_text().replace(f"\n@tag('{tag}')", "", 1))
    domains = root / "access/domains.yml"
    domains.write_text(
        domains.read_text().replace(
            "sales@example.com", "sales@example.com\n    restricted: true"
        )
    )
    for relative, text in _current_policies().items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    assert check_root(root) == []


def test_a_retired_tag_on_a_model_field_names_each_dataset_that_serves_it(
    tmp_path: Path,
) -> None:
    root = project(tmp_path, {"access/domains.yml": RESTRICTED, **_current_policies()})
    path = root / "semantic/models/fct_orders.model.aml"
    path.write_text(
        path.read_text().replace(
            "  dimension", "  @tag('sensitivity:restricted')\n  dimension", 1
        )
    )

    found = only(check_root(root))

    assert found["code"] == codes.ACCESS_SENSITIVITY_TAG_RETIRED
    assert found["suggestion"] == (
        "Remove @tag('sensitivity:restricted'). To keep dataset sales from "
        "viewer, also set restricted: true on sales in access/domains.yml."
    )


def test_a_dataset_that_exposes_another_domains_restricted_model_is_refused(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        {
            "semantic/datasets/sales.dataset.aml": dataset(
                "sales", "fct_pay", "sales", None
            )
        },
    )
    manifest = {
        "nodes": {
            "model.p.fct_pay": {
                "resource_type": "model",
                "name": "fct_pay",
                "group": "people",
                "depends_on": {"nodes": []},
            }
        },
        "sources": {},
    }
    restricted = (
        (root / "access/domains.yml")
        .read_text()
        .replace("hr@example.com", "hr@example.com\n    restricted: true")
    )
    (root / "access/domains.yml").write_text(restricted)

    found = [
        each
        for each in check_root(root, manifest)
        if each["code"] == codes.DOMAINS_RESTRICTED_EXPOSED
    ]

    assert len(found) == 1
    assert found[0]["value"] == "fct_pay"
    assert found[0]["field"] == "dataset sales:models"
    assert found[0]["suggestion"] == (
        "Move dataset sales into people: give it @tag('domain:people'), or remove "
        "the dependency of fct_pay on people."
    )
    # The dataset in the restricted domain itself exposes it freely.
    assert all(each["field"] != "dataset people:models" for each in found)
    # The suggestion, applied: the dataset moves into people and passes.
    path = root / "semantic/datasets/sales.dataset.aml"
    path.write_text(path.read_text().replace("domain:sales'", "domain:people'"))
    for relative, text in _current_policies().items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text)
    assert [
        each
        for each in check_root(root, manifest)
        if each["code"] == codes.DOMAINS_RESTRICTED_EXPOSED
    ] == []


def test_a_domains_yml_that_breaks_its_schema_is_refused_with_the_key(
    tmp_path: Path,
) -> None:
    root = project(tmp_path, {"access/domains.yml": "domains:\n  sales: {}\n"})

    found = only(check_root(root))

    assert found["code"] == codes.DOMAINS_INVALID
    assert found["field"] == "access/domains.yml:domains.sales"


def test_stale_groups_are_refused_until_sync_writes_them(tmp_path: Path) -> None:
    root = project(tmp_path, {"transform/dbt_project.yml": "name: p\n"})

    missing = only(groups_findings(root))
    assert missing["code"] == codes.DOMAINS_GROUPS_STALE
    assert missing["field"] == "transform/models/_groups.yml"
    assert missing["suggestion"] == "Run mb domains sync to write it."

    groups = root / "transform/models/_groups.yml"
    groups.parent.mkdir(parents=True)
    groups.write_text(groups_text(load_domains(root)))
    assert groups_findings(root) == []

    groups.write_text(groups.read_text().replace("hr@example.com", "x@example.com"))
    assert only(groups_findings(root))["value"] == "differs"


def test_a_project_with_no_domain_needs_no_groups_file(tmp_path: Path) -> None:
    root = project(tmp_path, {"transform/dbt_project.yml": "name: p\n"})
    (root / "access/domains.yml").write_text("domains: {}\n")

    assert groups_findings(root) == []


def test_the_groups_check_comes_first_for_every_check_that_parses_dbt() -> None:
    from metrics_book.checks.registry import _checks, load_checks

    load_checks()
    by_name = {each.name: each for each in _checks}

    assert by_name["domains"].after == {check.GROUPS_CHECK}
    # Every check that runs dbt holds the dbt-packages resource, since dbt deps
    # replaces the packages the others parse; each must wait for the groups.
    running_dbt = sorted(
        each.name for each in _checks if "dbt-packages" in each.resources
    )
    assert {"sqlfluff_lint", "dbt_rules", "domains"} <= set(running_dbt)
    for name in running_dbt:
        assert check.GROUPS_CHECK in by_name[name].after, name


def _git_repository(root: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    """A git repository at root that reads no global or system git config, so a
    machine's commit signing or hooks change nothing."""
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")

    def git(*arguments: str) -> None:
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
                "-c",
                f"core.hooksPath={os.devnull}",
                *arguments,
            ],
            cwd=root,
            check=True,
            capture_output=True,
        )

    return git


def test_a_domain_that_moved_since_the_merge_base_is_listed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = project(tmp_path)
    git = _git_repository(root, monkeypatch)

    git("init", "-b", "main")
    git("add", "-A")
    git("commit", "-m", "base")
    git("checkout", "-b", "change")
    sales = root / "semantic/datasets/sales.dataset.aml"
    sales.write_text(sales.read_text().replace("domain:sales", "domain:people"))

    assert changes_against_base(root) == [
        {"kind": "dataset", "name": "sales", "before": "sales", "after": "people"},
        {
            "kind": "metric",
            "name": "sales.sales_count",
            "before": "sales.orders",
            "after": "people.orders",
        },
    ]
    # The check passes and carries the change as a finding text and JSON show.
    assert check.main([str(root / "semantic")]) == 0
    printed = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    changed = [each for each in printed if each["code"] == codes.DOMAINS_CHANGED]
    assert [each["value"] for each in changed] == [
        {"before": "sales", "after": "people"},
        {"before": "sales.orders", "after": "people.orders"},
    ]
    assert changed[0]["field"] == "dataset sales"
    assert "domain sales -> people" in render_finding(changed[0])


def test_a_stale_local_main_lists_no_domain_change_origin_already_holds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = project(tmp_path)
    git = _git_repository(root, monkeypatch)
    git("init", "-b", "main")
    git("add", "-A")
    git("commit", "-m", "base")
    git("checkout", "-b", "change")
    sales = root / "semantic/datasets/sales.dataset.aml"
    sales.write_text(sales.read_text().replace("domain:sales", "domain:people"))
    git("commit", "-a", "-m", "merged by someone else")
    assert changes_against_base(root)
    # No origin/HEAD, as in a project made here and pushed.
    git("update-ref", "refs/remotes/origin/main", "HEAD")

    assert changes_against_base(root) == []


def test_changes_that_cannot_be_listed_say_so_instead_of_vanishing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = project(tmp_path)
    git = _git_repository(root, monkeypatch)
    git("init", "-b", "main")
    # An AML file at the merge base that does not read.
    (root / "semantic/broken.dataset.aml").write_text("Dataset broken {\n")
    git("add", "-A")
    git("commit", "-m", "base")
    git("checkout", "-b", "change")
    (root / "semantic/broken.dataset.aml").unlink()
    sales = root / "semantic/datasets/sales.dataset.aml"
    sales.write_text(sales.read_text().replace("domain:sales", "domain:people"))

    assert check.main([str(root / "semantic")]) == 0
    printed = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    [changed] = [each for each in printed if each["code"] == codes.DOMAINS_CHANGED]
    assert changed["field"] == "merge base"
    assert changed["what"].startswith(
        "domain changes since the merge base could not be listed: an AML file at "
        "the merge base does not read"
    )


@pytest.mark.parametrize(
    ("relative", "expected"),
    [
        ("access/domains.yml", True),
        ("semantic/datasets/x.dataset.aml", True),
        ("transform/models/x.sql", True),
        ("terms/cohort.md", True),
        ("README.md", False),
    ],
)
def test_the_check_reads_the_files_that_name_a_domain(
    tmp_path: Path, relative: str, expected: bool
) -> None:
    root = project(tmp_path)
    (root / "README.md").write_text("x")
    (root / "transform/models").mkdir(parents=True, exist_ok=True)
    (root / "transform/models/x.sql").write_text("select 1")

    assert is_domain_input(root / relative) is expected
