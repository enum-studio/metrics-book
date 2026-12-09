"""mb labels: list, show, apply and remove edit each resource's own file."""

import fcntl
import json
import os
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks.labels import check_root
from metrics_book.cli import app
from metrics_book.project.label_uses import label_uses

DECLARED = """labels:
  shopify:
    description: Data from the Shopify store.
    applies_when: Label what is built on Shopify data.
  marketing:
    description: Campaigns and attribution.
    applies_when: Label marketing work.
"""
MODELS = """# the models
models:
  - name: orders   # keep this comment
    description: Orders.
    columns:
      - name: id
  - name: refunds
    config:
      meta:
        owner: me
  - name: returns
    config:
      meta:
        labels:
          - marketing
        owner: me
  - {name: flow, description: x}
sources:
  - name: shop
    tables:
      - name: orders
"""
DATASET = """// a dataset
@tag('domain:sales')
Dataset sales {
  label: 'Sales'
}

Dataset plain {
  label: 'Plain'
}
"""
FILES = {
    "labels.yml": DECLARED,
    "transform/models/shop.yml": MODELS,
    "semantic/datasets/sales.dataset.aml": DATASET,
    "pages/sales.yml": "title: Sales\nblocks: []\n",
    "terms/cohort.md": "---\nname: Cohort\nowner: me\n---\nBody text.\n",
    "syncs.yml": "syncs:\n  - name: daily\n    labels: [marketing]\n",
    "semantic/apps/_meta.yaml": "apps:\n  weekly:\n    title: Weekly\n",
    "pipelines/shop/__init__.py": "",
    "pipelines/shop/catalog.json": '{\n  "owner": "me"\n}\n',
}


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    for relative, text in {"stack.yml": "format: 3\n", **FILES}.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["labels", *arguments, "--json"])
    return result.exit_code, json.loads(result.stdout)


def labels_of(root: Path, resource: str) -> list[object]:
    for use in label_uses(root).uses:
        if use.resource == resource:
            return list(use.labels)
    raise AssertionError(resource)


def snapshot(root: Path) -> dict[str, str]:
    return {
        path.relative_to(root).as_posix(): path.read_text()
        for path in root.rglob("*")
        if path.is_file()
    }


@pytest.mark.parametrize(
    ("resource", "file"),
    [
        ("dbt_model:orders", "transform/models/shop.yml"),
        ("dbt_model:refunds", "transform/models/shop.yml"),
        ("dbt_source:shop.orders", "transform/models/shop.yml"),
        ("dataset:sales", "semantic/datasets/sales.dataset.aml"),
        ("dataset:plain", "semantic/datasets/sales.dataset.aml"),
        ("page:sales", "pages/sales.yml"),
        ("term:cohort", "terms/cohort.md"),
        ("sync:daily", "syncs.yml"),
        ("report:weekly", "semantic/apps/_meta.yaml"),
        ("pipeline:shop", "pipelines/shop/catalog.json"),
    ],
)
def test_apply_and_remove_edit_only_the_resources_own_file(
    project: Path, resource: str, file: str
) -> None:
    before = snapshot(project)

    code, applied = run("apply", "shopify", resource)

    assert code == 0
    assert applied["changed"] == [file]
    assert "shopify" in labels_of(project, resource)
    assert check_root(project) == []
    after = snapshot(project)
    assert {name for name in after if after[name] != before.get(name)} == {file}

    code, _ = run("remove", "shopify", resource)

    assert code == 0
    assert "shopify" not in labels_of(project, resource)
    assert check_root(project) == []


def test_apply_keeps_comments_and_the_other_labels(project: Path) -> None:
    run("apply", "shopify", "dbt_model:orders", "dbt_model:returns", "dataset:sales")

    models = (project / "transform/models/shop.yml").read_text()
    assert "# keep this comment" in models and "# the models" in models
    assert yaml.safe_load(models)["models"][2]["config"]["meta"]["labels"] == [
        "marketing",
        "shopify",
    ]
    aml = (project / "semantic/datasets/sales.dataset.aml").read_text()
    assert aml.startswith("// a dataset\n@tag('label:shopify')\n@tag('domain:sales')")
    assert (project / "terms/cohort.md").read_text().endswith("---\nBody text.\n")


def test_dry_run_shows_a_diff_and_writes_nothing(project: Path) -> None:
    before = snapshot(project)

    code, answer = run("apply", "shopify", "page:sales", "--dry-run")

    assert code == 0 and answer["dry_run"] is True
    assert "+labels: [shopify]" in answer["diff"]
    assert snapshot(project) == before


def test_a_failing_resource_leaves_every_file_as_it_was(project: Path) -> None:
    before = snapshot(project)

    code, answer = run("apply", "shopify", "page:sales", "dbt_model:flow")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert snapshot(project) == before


def test_refusals_carry_a_stable_code_and_a_suggestion(project: Path) -> None:
    code, unknown = run("apply", "shopfy", "page:sales")
    assert code == 1
    assert unknown["refusals"][0]["code"] == "labels.unknown"
    assert "shopify" in unknown["refusals"][0]["suggestion"]

    code, missing = run("apply", "shopify", "page:sale")
    assert code == 1
    assert missing["refusals"][0]["code"] == "labels.unknown_resource"
    assert "page:sales" in missing["refusals"][0]["suggestion"]


def test_a_bare_name_works_when_one_resource_has_it(project: Path) -> None:
    code, _ = run("apply", "shopify", "cohort")
    assert code == 0
    assert labels_of(project, "term:cohort") == ["shopify"]

    code, ambiguous = run("apply", "shopify", "shop")
    assert code == 1
    assert ambiguous["refusals"][0]["code"] == "labels.unknown_resource"


def test_apply_twice_changes_nothing_the_second_time(project: Path) -> None:
    run("apply", "shopify", "page:sales")
    code, again = run("apply", "shopify", "page:sales")

    assert code == 0 and again["changed"] == [] and again["diff"] == ""


def test_remove_cleans_up_a_label_no_longer_declared(project: Path) -> None:
    (project / "labels.yml").write_text(DECLARED.split("  marketing")[0])

    code, _ = run("remove", "marketing", "dbt_model:returns")

    assert code == 0
    assert labels_of(project, "dbt_model:returns") == []


def test_list_counts_by_kind_and_show_names_the_resources(project: Path) -> None:
    run("apply", "marketing", "page:sales")

    code, listed = run()
    marketing = next(row for row in listed["labels"] if row["name"] == "marketing")
    assert code == 0
    assert marketing["counts"] == {"dbt_model": 1, "page": 1, "sync": 1}

    _, shown = run("show", "marketing")
    assert {each["resource"] for each in shown["resources"]} == {
        "dbt_model:returns",
        "page:sales",
        "sync:daily",
    }
    assert run("show", "nope")[1]["refusals"][0]["code"] == "labels.unknown"


def test_a_report_shows_the_labels_of_its_folder(project: Path) -> None:
    (project / "semantic/apps/_meta.yaml").write_text(
        "folders:\n  sales:\n    labels: [marketing]\n"
        "apps:\n  sales/weekly:\n    title: W\n"
    )

    _, shown = run("show", "marketing")

    inherited = [
        each for each in shown["resources"] if each["resource"] == "report:sales/weekly"
    ]
    assert inherited and inherited[0]["inherited_from"] == "report_folder:sales"


@pytest.mark.parametrize(
    ("written", "after_remove"),
    [
        ("labels:\n  - marketing\n  - shopify\n", "labels:\n  - marketing\n"),
        ("labels:\n  - shopify\n", "labels: []\n"),
        ("labels: [shopify, marketing]  # why\n", "labels: [marketing]  # why\n"),
        ("labels: [shopify]\n", "labels: []\n"),
    ],
)
def test_remove_rewrites_a_block_or_flow_list_in_place(
    project: Path, written: str, after_remove: str
) -> None:
    (project / "pages/sales.yml").write_text(f"title: Sales\n{written}blocks: []\n")

    code, _ = run("remove", "shopify", "page:sales")

    assert code == 0
    assert (project / "pages/sales.yml").read_text() == (
        f"title: Sales\n{after_remove}blocks: []\n"
    )


def test_apply_appends_to_a_block_list_in_the_files_own_style(project: Path) -> None:
    (project / "pages/sales.yml").write_text("labels:\n  - marketing\ntitle: Sales\n")

    run("apply", "shopify", "page:sales")

    assert (project / "pages/sales.yml").read_text() == (
        "labels:\n  - marketing\n  - shopify\ntitle: Sales\n"
    )


def test_a_label_in_the_legacy_meta_key_is_edited_there(project: Path) -> None:
    (project / "transform/models/shop.yml").write_text(
        "models:\n  - name: orders\n    meta:\n      labels: [marketing]\n"
    )

    run("apply", "shopify", "dbt_model:orders")

    assert (project / "transform/models/shop.yml").read_text() == (
        "models:\n  - name: orders\n    meta:\n      labels: [marketing, shopify]\n"
    )


LAYERED = """anchors:
  - &layer
    materialized: view
    meta: {profile: true}

models:
  - name: merged
    config:
      <<: *layer
  - name: flowed
    config: { tags: [a] }
"""


def test_a_model_with_a_flow_config_gets_its_labels_under_its_own_meta(
    project: Path,
) -> None:
    (project / "transform/models/shop.yml").write_text(LAYERED)

    code, _ = run("apply", "shopify", "dbt_model:flowed")

    assert code == 0
    document = yaml.safe_load((project / "transform/models/shop.yml").read_text())
    node = next(each for each in document["models"] if each["name"] == "flowed")
    assert node["meta"] == {"labels": ["shopify"]}
    assert labels_of(project, "dbt_model:flowed") == ["shopify"]
    assert run("remove", "shopify", "dbt_model:flowed")[0] == 0
    assert labels_of(project, "dbt_model:flowed") == []


def test_a_config_that_merges_a_layer_is_refused_not_guessed(project: Path) -> None:
    (project / "transform/models/shop.yml").write_text(LAYERED)
    before = snapshot(project)

    code, answer = run("apply", "shopify", "dbt_model:merged")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert "layer_meta" in answer["refusals"][0]["rule"]
    assert snapshot(project) == before


def test_a_label_a_merged_layer_supplies_is_refused_on_removal(project: Path) -> None:
    (project / "transform/models/shop.yml").write_text(
        "anchors:\n  - &layer\n    meta: {labels: [shopify]}\n\n"
        "models:\n  - name: merged\n    config:\n      <<: *layer\n"
    )
    before = snapshot(project)

    code, answer = run("remove", "shopify", "dbt_model:merged")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert snapshot(project) == before


SHARED_CONFIG = """models:
  - name: first
    config: &shared
      meta:
        owner: me
  - name: second
    config: *shared
"""
SHARED_META = """models:
  - name: first
    meta: &m
      owner: me
  - name: second
    meta: *m
"""
SHARED_LABELS = """models:
  - name: first
    config:
      meta:
        labels: &list [marketing]
  - name: second
    config:
      meta:
        labels: *list
"""


@pytest.mark.parametrize(
    ("command", "label", "text"),
    [
        ("apply", "shopify", SHARED_CONFIG),
        ("apply", "shopify", SHARED_META),
        ("apply", "shopify", SHARED_LABELS),
        ("remove", "marketing", SHARED_LABELS),
    ],
)
def test_a_label_on_a_shared_yaml_node_is_refused_not_spread(
    project: Path, command: str, label: str, text: str
) -> None:
    (project / "transform/models/shop.yml").write_text(text)
    before = snapshot(project)

    code, answer = run(command, label, "dbt_model:first")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert snapshot(project) == before


def test_a_write_that_changes_another_resources_labels_is_undone(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import metrics_book.commands.labels as command

    real = command.edit_labels

    def spread(text: str, use: Any, labels: list[str], remove: str | None) -> str:
        # The edit also labels the next resource, as a shared node would.
        return real(text, use, labels, remove).replace(
            "        owner: me\n  - name: returns",
            "        owner: me\n        labels: [shopify]\n  - name: returns",
        )

    monkeypatch.setattr(command, "edit_labels", spread)
    before = snapshot(project)

    code, answer = run("apply", "shopify", "dbt_model:orders")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert "nothing was written" in answer["refusals"][0]["rule"]
    assert snapshot(project) == before


def test_a_failed_restore_names_each_file_relative_to_the_project(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = os.replace
    landed: list[Path] = []

    def replace(source: Any, target: Any, *args: Any, **kwargs: Any) -> None:
        if "/previous/" in str(source):
            raise PermissionError(13, "read-only", str(target))
        if Path(target).is_relative_to(project) and ".metrics_book" not in str(target):
            landed.append(Path(target))
            if len(landed) == 2:
                raise PermissionError(13, "disk full", str(target))
        real(source, target, *args, **kwargs)

    monkeypatch.setattr(os, "replace", replace)

    code, answer = run("apply", "shopify", "dbt_model:orders", "page:sales")

    assert code == 1
    [refusal] = answer["refusals"]
    assert refusal["code"] == "transaction.rollback_failed"
    assert refusal["field"] == landed[0].relative_to(project).as_posix()


def test_an_apply_that_changes_nothing_takes_no_lock_and_stages_nothing(
    project: Path,
) -> None:
    run("apply", "shopify", "page:sales")
    shutil.rmtree(project / ".metrics_book/state", ignore_errors=True)
    descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        code, again = run("apply", "shopify", "page:sales")
    finally:
        os.close(descriptor)

    assert code == 0, again
    assert again["changed"] == []
    assert not (project / ".metrics_book/state").exists()


def test_a_landing_that_fails_partway_leaves_every_file_as_it_was(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = os.replace
    landed: list[Path] = []

    def replace(source: Any, target: Any, *args: Any, **kwargs: Any) -> None:
        if Path(target).is_relative_to(project) and ".metrics_book" not in str(target):
            landed.append(Path(target))
            if len(landed) == 3:
                raise PermissionError(13, "disk full", str(target))
        real(source, target, *args, **kwargs)

    monkeypatch.setattr(os, "replace", replace)
    before = snapshot(project)

    code, answer = run(
        "apply",
        "shopify",
        "dbt_model:orders",
        "page:sales",
        "term:cohort",
        "sync:daily",
    )

    assert code != 0 and "shopify" not in json.dumps(answer.get("changed", []))
    assert len(landed) >= 3
    monkeypatch.setattr(os, "replace", real)
    now = {k: v for k, v in snapshot(project).items() if ".metrics_book" not in k}
    assert now == {k: v for k, v in before.items() if ".metrics_book" not in k}


def test_a_second_command_cannot_write_while_the_project_lock_is_held(
    project: Path,
) -> None:
    before = snapshot(project)
    descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        code, answer = run("apply", "shopify", "page:sales")
    finally:
        os.close(descriptor)

    assert code == 1
    assert answer["refusals"][0]["code"] == "transaction.busy"
    assert snapshot(project) == before


def test_a_dry_run_reads_the_change_back_and_refuses_one_that_would_spread(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import metrics_book.commands.labels as command

    real = command.edit_labels

    def spread(text: str, use: Any, labels: list[str], remove: str | None) -> str:
        return real(text, use, labels, remove).replace(
            "        owner: me\n  - name: returns",
            "        owner: me\n        labels: [shopify]\n  - name: returns",
        )

    monkeypatch.setattr(command, "edit_labels", spread)
    before = snapshot(project)

    code, answer = run("apply", "shopify", "dbt_model:orders", "--dry-run")

    assert code == 1
    assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
    assert snapshot(project) == before


def test_show_lists_what_carries_a_label_the_project_no_longer_declares(
    project: Path,
) -> None:
    (project / "labels.yml").write_text(
        DECLARED.replace("  marketing:", "  other:").replace(
            "Campaigns and attribution.", "Other."
        )
    )

    code, answer = run("show", "marketing")

    assert code == 0
    assert answer["declared"] is False
    assert "dbt_model:returns" in {each["resource"] for each in answer["resources"]}
    assert run("show", "nobody_has_this")[0] == 1


def test_remove_takes_a_malformed_label_off_a_resource_that_carries_it(
    project: Path,
) -> None:
    file = project / "semantic/datasets/sales.dataset.aml"
    file.write_text(
        DATASET.replace(
            "@tag('domain:sales')", "@tag('domain:sales')\n@tag('label:Odd')"
        )
    )

    code, _ = run("remove", "Odd", "dataset:sales")

    assert code == 0
    assert "label:Odd" not in file.read_text()
    assert run("apply", "Odd", "dataset:plain")[0] == 1


def test_a_labels_value_that_is_a_single_value_is_refused_for_that_reason(
    project: Path,
) -> None:
    (project / "syncs.yml").write_text("syncs:\n  - name: daily\n    labels: shopify\n")
    before = snapshot(project)

    for command, label in (("apply", "marketing"), ("remove", "shopify")):
        code, answer = run(command, label, "sync:daily")
        assert code == 1
        assert answer["refusals"][0]["code"] == "labels.edit_unsafe"
        assert "not a list" in answer["refusals"][0]["rule"]
        assert snapshot(project) == before


FIELDS = """@tag('domain:sales')
Dataset orders_ds {
  label: 'Orders'
  models: []

  @tag('label:marketing')
  @tag('unit:count')
  metric order_count {
    label: 'Order count'
    type: 'number'
  }

  dimension channel {
    label: 'Channel'
    type: 'text'
  }
}
"""


@pytest.mark.parametrize(
    "resource",
    ["metric:orders_ds.order_count", "dimension:orders_ds.channel"],
)
def test_an_aml_field_takes_and_loses_a_label_in_its_own_tags(
    project: Path, resource: str
) -> None:
    file = project / "semantic/datasets/orders.dataset.aml"
    file.write_text(FIELDS)

    code, _ = run("apply", "shopify", resource)

    assert code == 0
    assert "shopify" in labels_of(project, resource)
    assert "label:marketing" in file.read_text()

    code, _ = run("remove", "shopify", resource)

    assert code == 0
    assert "shopify" not in labels_of(project, resource)
    assert file.read_text() == FIELDS
