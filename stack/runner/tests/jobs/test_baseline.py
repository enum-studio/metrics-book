"""What the pinned dbt's state comparison sees, asked the way a run asks it, and
how two runs make one baseline. No service: dbt only parses here."""

import copy
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner import baseline, dbt_select
from metrics_book_runner.baseline import Saved

PROJECT = """name: shop
version: "1.0"
config-version: 2
profile: metrics_book
vars: {rate: 1}
models: {shop: {+materialized: table}}
"""
PROFILE = """metrics_book:
  target: prod
  outputs: {prod: {type: duckdb, path: ":memory:"}}
"""
MODELS = {
    "staging/stg_orders": "select {{ rate() }} as amount",
    "staging/stg_items": "select 1 as item_id",
    "marts/fct_orders": "select * from {{ ref('stg_orders') }}",
    "marts/fct_items": "select * from {{ ref('stg_items') }}",
}
MACROS = """{% macro rate() %}{{ inner_rate() }}{% endmacro %}
{% macro inner_rate() %}{{ var('rate') }}{% endmacro %}
"""
STG_ORDERS, STG_ITEMS = "model.shop.stg_orders", "model.shop.stg_items"
FCT_ORDERS, FCT_ITEMS = "model.shop.fct_orders", "model.shop.fct_items"
EVERY = {STG_ORDERS, STG_ITEMS, FCT_ORDERS, FCT_ITEMS}


class Shop:
    """A dbt project and the question a run asks about it."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.transform = root / "transform"
        for name, sql in MODELS.items():
            self.write(f"models/{name}.sql", sql)
        self.write("macros/rate.sql", MACROS)
        self.write("dbt_project.yml", PROJECT)
        (root / "profiles.yml").write_text(PROFILE)

    def write(self, name: str, text: str) -> None:
        path = self.transform / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def ask(
        self, select: str | None = None, state: dict[str, Any] | None = None
    ) -> tuple[list[str] | None, dict[str, Any]]:
        """The models a selector names, and the project's manifest."""
        flags = [] if select is None else ["--select", select]
        if state is not None:
            (self.root / "state").mkdir(exist_ok=True)
            (self.root / "state" / "manifest.json").write_text(json.dumps(state))
            flags += ["--state", str(self.root / "state")]
        request = {
            "argv": [
                *("--target", "prod", "--project-dir", str(self.transform)),
                *("--profiles-dir", str(self.root)),
                *("--target-path", str(self.root / "target")),
                *("--log-path", str(self.root / "logs")),
            ],
            "queries": {"asked": flags},
            "answer": str(self.root / "answer.json"),
        }
        (self.root / "request.json").write_text(json.dumps(request))
        subprocess.run(
            [sys.executable, "-I", dbt_select.__file__, self.root / "request.json"],
            check=True,
            capture_output=True,
        )
        answer = json.loads((self.root / "answer.json").read_text())["nodes"]["asked"]
        return answer, json.loads((self.root / "target" / "manifest.json").read_text())


@pytest.fixture(scope="module")
def parsed(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, Any]]:
    root = tmp_path_factory.mktemp("shop")
    models, manifest = Shop(root).ask()
    assert models is not None and set(models) == EVERY
    return root, manifest


@pytest.fixture
def shop(parsed: tuple[Path, dict[str, Any]], tmp_path: Path) -> Shop:
    # The parse is reused, as a build reuses the one its select step made.
    shutil.copytree(parsed[0] / "target", tmp_path / "target")
    return Shop(tmp_path)


def saved(run_id: str, manifest: dict[str, Any], **changes: Any) -> Saved:
    versions = {unique_id: "first" for unique_id in EVERY}
    return Saved(
        run_id,
        manifest,
        changes.get("stale", {}),
        versions | changes.get("versions", {}),
        {"vars": changes.get("vars", "v1")},
    )


def test_dbt_takes_a_composed_manifest_and_builds_what_is_left_out_of_it(
    shop: Shop, parsed: tuple[Path, dict[str, Any]]
) -> None:
    run = saved("first", parsed[1], stale={STG_ORDERS: None})
    start = baseline.compose(run, run, [], "v1")

    assert shop.ask("state:modified", dict(start.manifest))[0] == [STG_ORDERS]
    assert shop.ask("state:modified+", dict(start.manifest))[0] == [
        FCT_ORDERS,
        STG_ORDERS,
    ]


def test_dbt_compares_code_and_macros_but_no_var_dispatch_or_quoting(
    shop: Shop, parsed: tuple[Path, dict[str, Any]]
) -> None:
    """When dbt sees one of these itself, baseline.py's rule for it can go."""
    shop.write(
        "dbt_project.yml",
        PROJECT.replace("rate: 1", "rate: 2")
        + "quoting: {identifier: false}\n"
        + "dispatch: [{macro_namespace: dbt, search_order: [shop, dbt]}]\n",
    )
    assert shop.ask("state:modified", parsed[1])[0] == []

    shop.write("macros/rate.sql", MACROS.replace("var('rate')", "var('rate') + 0"))
    shop.write("models/staging/stg_items.sql", "select 2 as item_id")
    assert shop.ask("state:modified", parsed[1])[0] == [STG_ITEMS, STG_ORDERS]


def test_dbt_gives_no_answer_for_a_project_it_cannot_parse(shop: Shop) -> None:
    shop.write("models/staging/stg_items.sql", "select {{ ref( }}")
    assert shop.ask()[0] is None


def test_a_changed_var_leaves_out_only_what_reads_one_through_any_macro(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    run = saved("first", parsed[1])
    start = baseline.compose(run, run, [], "v2")
    assert set(start.stale) == {STG_ORDERS}


def test_a_cut_off_build_leaves_out_what_it_was_building_except_marts(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    run = saved("first", parsed[1])
    cut_off = [frozenset({STG_ORDERS, FCT_ORDERS, FCT_ITEMS})]
    assert set(baseline.compose(run, run, cut_off, "v1").stale) == {STG_ORDERS}
    # One that never said what it was building may have touched every table.
    assert set(baseline.compose(run, run, [None], "v1").stale) == {
        STG_ORDERS,
        STG_ITEMS,
    }


def test_a_served_mart_is_left_out_when_its_upstream_was_rewritten_since(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    latest = saved(
        "second", parsed[1], versions={STG_ORDERS: "second", FCT_ORDERS: "second"}
    )
    start = baseline.compose(saved("first", parsed[1]), latest, [], "v1")
    assert set(start.stale) == {FCT_ORDERS}
    assert (start.served, start.built) == ("first", "second")


def test_a_served_mart_is_left_out_when_a_macro_it_calls_changed_since(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    served, newer = copy.deepcopy(parsed[1]), copy.deepcopy(parsed[1])
    for manifest in (served, newer):
        manifest["nodes"][FCT_ITEMS]["depends_on"]["macros"] = ["macro.shop.rate"]
    newer["macros"]["macro.shop.inner_rate"]["macro_sql"] += " "
    start = baseline.compose(saved("first", served), saved("second", newer), [], "v1")
    assert set(start.stale) == {FCT_ITEMS}


def test_what_a_build_leaves_behind_is_what_changed_and_did_not_pass(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    run = saved("first", parsed[1])
    start = baseline.compose(run, run, [], "v1")

    def left(results: dict[str, str], building: set[str] | None) -> dict[str, Any]:
        return baseline.after_build(
            "second",
            parsed[1],
            results,
            {"vars": "v1"},
            start=start,
            building=building,
            changed={STG_ORDERS, FCT_ORDERS},
        )

    # Staging passed, the mart behind it was skipped: only the mart is behind.
    after = left(
        {STG_ORDERS: "success", FCT_ORDERS: "skipped"}, {STG_ORDERS, FCT_ORDERS}
    )
    assert set(after["stale"]) == {FCT_ORDERS}
    assert after["versions"][STG_ORDERS] == "second"
    assert after["versions"][STG_ITEMS] == "first"
    # An unchanged model that ran again keeps the version of its code, one that
    # was skipped still has its rows, and one that failed is in doubt.
    ran = {STG_ORDERS: "success", FCT_ORDERS: "success"}
    again = left({**ran, STG_ITEMS: "success", FCT_ITEMS: "skipped"}, EVERY)
    assert again["stale"] == {}
    assert again["versions"][STG_ITEMS] == again["versions"][FCT_ITEMS] == "first"
    assert set(left({**ran, STG_ITEMS: "error"}, EVERY)["stale"]) == {
        STG_ITEMS,
        FCT_ITEMS,
    }
    # No results at all: everything it was building is in doubt.
    assert set(left({}, None)["stale"]) == EVERY


def test_settings_are_digests_of_the_vars_dispatch_and_quoting(tmp_path: Path) -> None:
    project = tmp_path / "dbt_project.yml"
    package = tmp_path / "dbt_packages" / "tools" / "dbt_project.yml"
    package.parent.mkdir(parents=True)
    package.write_text("name: tools\nvars: {depth: 1}\n")
    project.write_text(PROJECT)
    before = baseline.project_settings(tmp_path)

    project.write_text(PROJECT + "# a comment\non-run-start: select 1\n")
    assert baseline.project_settings(tmp_path) == before
    package.write_text("name: tools\nvars: {depth: 2}\n")
    changed = baseline.project_settings(tmp_path)
    assert {name for name in before if changed[name] != before[name]} == {"vars"}
    # dbt reads vars.yml in place of the project file's vars.
    project.write_text(PROJECT.replace("vars: {rate: 1}\n", ""))
    (tmp_path / "vars.yml").write_text("vars: {rate: 1}\n")
    package.write_text("name: tools\nvars: {depth: 1}\n")
    assert baseline.project_settings(tmp_path) == before
