"""The api build's catalog/model_domains.json and its restricted_exposed refusal."""

import json
import shutil
from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.dbt_rules.harness import HarnessTimeoutError
from metrics_book.model_domains_catalog import (
    COMPILE_SECONDS,
    MANIFEST,
    CompileError,
    ExposedError,
    main,
    model_domains_catalog,
)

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


def test_the_map_names_each_declared_domain_and_every_nodes_restricted_ones(
    tmp_path: Path,
) -> None:
    document = model_domains_catalog(_project(tmp_path, "sales", "fct_orders"))

    assert document == {
        "version": 1,
        "domains": {"people": {"restricted": True}, "sales": {"restricted": False}},
        "nodes": {
            "dbt_model:fct_cost": ["people"],
            "dbt_model:fct_orders": [],
            "dbt_model:fct_pay": ["people"],
        },
    }


def test_a_dataset_exposing_another_domains_restricted_model_stops_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = _project(tmp_path, "sales", "fct_cost")

    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(project)
    assert [each.value for each in raised.value.problems] == ["m"]

    output = tmp_path / "out"
    output.mkdir()
    assert main([str(project), "--output", str(output)]) == 1
    assert "domains.restricted_exposed: dataset d:models: dataset d exposes m" in (
        capsys.readouterr().err
    )
    assert not (output / "model_domains.json").exists()


def test_a_dataset_in_the_restricted_domain_builds(tmp_path: Path) -> None:
    project = _project(tmp_path, "people", "fct_cost")
    output = tmp_path / "out"
    output.mkdir()

    assert main([str(project), "--output", str(output)]) == 0
    written = json.loads((output / "model_domains.json").read_text())
    assert written["nodes"]["dbt_model:fct_cost"] == ["people"]


def test_a_project_without_a_dbt_project_gets_a_map_with_no_nodes(
    tmp_path: Path,
) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/domains.yml").write_text(DOMAINS)
    shutil.copytree(ASSETS / "project/access/policies", tmp_path / "access/policies")

    assert model_domains_catalog(tmp_path)["nodes"] == {}


def test_a_compile_timeout_suggests_what_the_build_can_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The build has no --timeout-seconds; its bound is COMPILE_SECONDS."""
    from metrics_book.model_domains_catalog import compiled_manifest

    def slow(harness: object) -> None:
        raise HarnessTimeoutError("dbt compile", float(COMPILE_SECONDS))

    monkeypatch.setattr("metrics_book.dbt_rules.dialect.offline_compile", slow)

    with pytest.raises(CompileError) as raised:
        compiled_manifest(_project(tmp_path, "people", "fct_pay"))

    message = str(raised.value)
    assert f"{COMPILE_SECONDS} seconds" in message
    assert "remove compile-time warehouse queries" in message
    assert "--timeout-seconds" not in message


def test_the_example_compiles_with_no_warehouse_and_reads_budget_records(
    tmp_path: Path,
) -> None:
    """The api build compiles with every route to a warehouse closed, so a
    template model cannot ask the warehouse whether a source exists yet."""
    import testkit
    from testkit.cache import CHECKOUT
    from testkit.dbt import run_dbt

    from metrics_book.model_domains_catalog import compiled_manifest

    root = testkit.example(tmp_path / "project")
    run_dbt("deps", "--project-dir", str(root / "transform"), cwd=CHECKOUT, timeout=600)

    nodes = compiled_manifest(root)["nodes"].values()
    (records,) = [
        node for node in nodes if node["name"] == "stg_planning_base__records_budget"
    ]
    assert '"raw_records"."budget"' in records["compiled_code"]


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
    # The suggestion, mb access policies sync, writes the shipped copy back.
    readers.write_text(shipped)
    assert main([str(project), "--output", str(output)]) == 0


@pytest.mark.parametrize("where", ["dataset", "field"])
def test_a_retired_sensitivity_tag_stops_the_build(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], where: str
) -> None:
    """mb check was skipped: current policies ignore the tag, so the build
    refuses it rather than open the dataset silently."""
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
