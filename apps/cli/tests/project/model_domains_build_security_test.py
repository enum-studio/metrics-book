"""The api build stage refuses what would serve a restricted domain's data to
another domain's readers, even when `mb check` was skipped
(docs/specs/2026-11-29-access-by-domain.md, decision 5).

Copies of the refusal proofs in test_model_domains_catalog.py, kept here so the
security-test rule protects them.
"""

import json
import shutil
from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.model_domains_catalog import (
    MANIFEST,
    ExposedError,
    main,
    model_domains_catalog,
)
from metrics_book.output import codes

DOMAINS = (
    "domains:\n"
    "  people:\n    owner: hr@example.com\n    restricted: true\n"
    "  sales:\n    owner: sales@example.com\n"
)


def _model(name: str, group: str | None = None, *parents: str) -> dict[str, object]:
    return {
        "resource_type": "model",
        "name": name,
        "config": {"group": group},
        "depends_on": {"nodes": [f"model.p.{parent}" for parent in parents]},
    }


def _project(tmp_path: Path, dataset_domain: str, mart: str) -> Path:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/domains.yml").write_text(DOMAINS)
    # The policies mb init copies, which enforce a restricted domain.
    shutil.copytree(ASSETS / "project/access/policies", tmp_path / "access/policies")
    (tmp_path / "transform/target").mkdir(parents=True)
    (tmp_path / "transform/dbt_project.yml").write_text("name: p\n")
    manifest = {
        "nodes": {
            "model.p.fct_pay": _model("fct_pay", "people"),
            "model.p.fct_cost": _model("fct_cost", None, "fct_pay"),
            "model.p.fct_orders": _model("fct_orders"),
        }
    }
    (tmp_path / MANIFEST).write_text(json.dumps(manifest))
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "m.model.aml").write_text(
        f"Model m {{\n  type: 'table'\n  table_name: 'marts.{mart}'\n}}\n"
    )
    (semantic / "d.dataset.aml").write_text(
        f"@tag('domain:{dataset_domain}')\nDataset d {{\n  models: [m]\n}}\n"
    )
    return tmp_path


def test_a_dataset_exposing_another_domains_restricted_model_stops_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = _project(tmp_path, "sales", "fct_cost")

    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(project)
    assert [(each.code, each.value) for each in raised.value.problems] == [
        (codes.DOMAINS_RESTRICTED_EXPOSED, "m")
    ]

    output = tmp_path / "out"
    output.mkdir()
    assert main([str(project), "--output", str(output)]) == 1
    assert "domains.restricted_exposed: dataset d:models: dataset d exposes m" in (
        capsys.readouterr().err
    )
    assert not (output / "model_domains.json").exists()
    # The suggestion: move the dataset into people. Then it builds.
    dataset = project / "semantic/d.dataset.aml"
    dataset.write_text(dataset.read_text().replace("domain:sales", "domain:people"))
    assert main([str(project), "--output", str(output)]) == 0


def test_a_dataset_model_that_resolves_to_no_node_stops_the_build(
    tmp_path: Path,
) -> None:
    project = _project(tmp_path, "sales", "nothing_here")

    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(project)
    assert [each.code for each in raised.value.problems] == [
        codes.DOMAINS_UNRESOLVED_MODEL
    ]


# A reader rule from before access by domain: it reads tags, not `restricted`.
OLD_READERS = """apiVersion: api.cerbos.dev/v1
derivedRoles:
  name: dataset_readers
  definitions:
    - name: open_reader
      parentRoles: [viewer]
      condition:
        match:
          expr: size(R.attr.tags) > 0
    - name: domain_reader
      parentRoles: ["*"]
      condition:
        match:
          expr: size(R.attr.tags) > 0
"""


def test_policies_that_cannot_enforce_a_restricted_domain_stop_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """mb check was skipped or never ran: the build refuses the old policies."""
    project = _project(tmp_path, "people", "fct_cost")
    readers = project / "access/policies/dataset_readers.yaml"
    shipped = readers.read_text()
    readers.write_text(OLD_READERS)
    output = tmp_path / "out"
    output.mkdir()

    assert main([str(project), "--output", str(output)]) == 1
    assert "domains.policies_outdated: access/policies:" in capsys.readouterr().err
    assert not (output / "model_domains.json").exists()
    # The suggestion writes the shipped copy back.
    readers.write_text(shipped)
    assert main([str(project), "--output", str(output)]) == 0


@pytest.mark.parametrize("where", ["dataset", "field"])
def test_a_retired_sensitivity_tag_stops_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], where: str
) -> None:
    """Current policies ignore the tag, so the build refuses it rather than open
    the dataset silently."""
    project = _project(tmp_path, "sales", "fct_orders")
    if where == "dataset":
        path = project / "semantic/d.dataset.aml"
        path.write_text("@tag('sensitivity:restricted')\n" + path.read_text())
    else:
        path = project / "semantic/m.model.aml"
        path.write_text(
            path.read_text().replace(
                "}\n",
                "  @tag('sensitivity:restricted')\n  dimension x {\n"
                "    type: 'text'\n    definition: @sql {{ #SOURCE.x }};;\n  }\n}\n",
            )
        )
    output = tmp_path / "out"
    output.mkdir()

    assert main([str(project), "--output", str(output)]) == 1
    assert "access.sensitivity_tag_retired:" in capsys.readouterr().err
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(project)
    [problem] = raised.value.problems
    assert problem.suggestion.startswith("Remove @tag('sensitivity:restricted').")
    # The suggestion as written: remove the tag and restrict the dataset's domain.
    path.write_text(path.read_text().replace("@tag('sensitivity:restricted')", ""))
    domains = project / "access/domains.yml"
    domains.write_text(
        domains.read_text().replace(
            "sales@example.com\n", "sales@example.com\n    restricted: true\n"
        )
    )
    assert main([str(project), "--output", str(output)]) == 0
