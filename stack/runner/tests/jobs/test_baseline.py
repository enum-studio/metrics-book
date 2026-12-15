"""What the select step leaves out of the state manifest, asked of the pinned dbt
the way a run asks it. No service: dbt only parses or compiles here."""

import copy
import json
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

from metrics_book_runner import baseline, dbt_select
from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.baseline import Baseline, Saved

PROJECT = """name: shop
version: "1.0"
config-version: 2
profile: metrics_book
vars: {rate: 1}
models: {shop: {+materialized: table}}
on-run-start: "{{ started() }}"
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
    "staging/stg_people": "select {{ tools.mask(\"'a'\") }} as name",
    "marts/fct_people": "select {{ tools.mask(\"'a'\") }} as name",
    "marts/fct_hashed": "select {{ hash(\"'a'\") }} as name",
}
MACROS = """{% macro rate() %}{{ inner_rate() }}{% endmacro %}
{% macro inner_rate() %}{{ var('rate') }}{% endmacro %}
{% macro started() %}select 1{% endmacro %}
"""
MASK = """{% macro mask(text) %}
{{ return(adapter.dispatch('mask', 'tools')(text)) }}{% endmacro %}
{% macro default__mask(text) %}{{ text }}{% endmacro %}
"""
STG_ORDERS, STG_ITEMS = "model.shop.stg_orders", "model.shop.stg_items"
FCT_ORDERS, FCT_ITEMS = "model.shop.fct_orders", "model.shop.fct_items"
STG_PEOPLE, FCT_PEOPLE = "model.shop.stg_people", "model.shop.fct_people"
FCT_HASHED = "model.shop.fct_hashed"
EVERY = {f"model.shop.{name.split('/')[1]}" for name in MODELS}
CHANGED = ("--select", "state:modified+")
Manifest = dict[str, Any]


class Shop:
    """A dbt project and the question a run asks about it."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.transform = root / "transform"
        for name, sql in MODELS.items():
            self.write(f"models/{name}.sql", sql)
        self.write("macros/rate.sql", MACROS)
        self.write("dbt_packages/tools/macros/mask.sql", MASK)
        self.write("dbt_packages/tools/dbt_project.yml", "name: tools\n")
        self.write("packages.yml", "packages: [{local: tools}]\n")
        self.write("dbt_project.yml", PROJECT)
        (root / "profiles.yml").write_text(PROFILE)
        self.asked = 0

    def write(self, name: str, text: str) -> None:
        path = self.transform / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def shared(self) -> list[str]:
        # A run parses in a folder of its own, so every parse here is whole too.
        self.asked += 1
        return [
            *("--target", "prod", "--project-dir", str(self.transform)),
            *("--profiles-dir", str(self.root)),
            *("--target-path", str(self.root / f"target{self.asked}")),
            *("--log-path", str(self.root / "logs")),
            *("--maximum-seed-size-mib", "0"),
        ]

    def manifest(self) -> Manifest:
        path = self.root / f"target{self.asked}" / "manifest.json"
        parsed: Manifest = json.loads(path.read_text())
        return parsed

    def answer(
        self, start: Baseline | None = None, *flags: str
    ) -> tuple[list[str] | None, bool]:
        """The select step's answer: the nodes the flags name, and whether a
        hook changed. Without flags, what differs from the baseline."""
        shared = self.shared()
        state = self.root / f"state{self.asked}"
        if start is not None and not flags:
            flags = (*CHANGED, "--state", str(state))
        request = {
            "argv": shared,
            "queries": {"asked": flags},
            "answer": str(self.root / "answer.json"),
            "state": None if start is None else baseline.state_request(start, state),
        }
        (self.root / "request.json").write_text(json.dumps(request))
        ran = subprocess.run(
            [sys.executable, "-I", dbt_select.__file__, self.root / "request.json"],
            check=False,
            capture_output=True,
            text=True,
        )
        assert ran.returncode == 0, ran.stderr
        document = json.loads((self.root / "answer.json").read_text())
        return document["nodes"]["asked"], document["hooks_changed"]

    def changed(self, start: Baseline) -> set[str]:
        nodes, hooks = self.answer(start)
        assert nodes is not None
        assert hooks is False
        return set(nodes)


@pytest.fixture(scope="module")
def parsed(tmp_path_factory: pytest.TempPathFactory) -> Manifest:
    shop = Shop(tmp_path_factory.mktemp("shop"))
    models, _ = shop.answer()
    assert models is not None
    assert set(models) == EVERY
    return shop.manifest()


@pytest.fixture
def shop(tmp_path: Path) -> Shop:
    return Shop(tmp_path)


def saved(run_id: str, manifest: Manifest, **changes: Any) -> Saved:
    return Saved(
        run_id,
        manifest,
        changes.get("stale", {}),
        dict.fromkeys(EVERY, "first") | changes.get("versions", {}),
        {"vars": changes.get("vars", "v1")},
    )


def after(manifest: Manifest) -> Baseline:
    """The baseline one published run leaves."""
    run = saved("first", manifest)
    return baseline.compose(run, run, [], "v1")


def test_dbt_builds_what_is_left_out_of_the_state_manifest(
    shop: Shop, parsed: Manifest
) -> None:
    run = saved("first", parsed, stale={STG_ORDERS: True})
    assert shop.changed(baseline.compose(run, run, [], "v1")) == {
        FCT_ORDERS,
        STG_ORDERS,
    }


def test_dbt_compares_no_var_dispatch_quoting_hook_or_override_that_is_gone(
    shop: Shop,
) -> None:
    """When dbt sees one of these itself, the runner's own rule for it can go."""
    override = "{% macro default__mask(text) %}md5({{ text }}){% endmacro %}"
    shop.write("macros/mask.sql", override)
    shop.answer()
    (shop.root / "state").mkdir()
    (shop.root / "state/manifest.json").write_text(json.dumps(shop.manifest()))
    (shop.transform / "macros/mask.sql").unlink()
    shop.write(
        "dbt_project.yml",
        PROJECT.replace("rate: 1", "rate: 2").replace("started()", "started() ~ ' '")
        + "quoting: {identifier: false}\n"
        + "dispatch: [{macro_namespace: dbt, search_order: [shop, dbt]}]\n",
    )
    flags = (*CHANGED, "--state", str(shop.root / "state"))
    assert shop.answer(None, *flags)[0] == []


OVERRIDES = {
    "default__mask": {STG_PEOPLE, FCT_PEOPLE},
    "duckdb__mask": {STG_PEOPLE, FCT_PEOPLE},
    # In place of dbt's own macro of that name.
    "hash": {FCT_HASHED},
}


@pytest.mark.parametrize("name", OVERRIDES)
def test_a_macro_override_counts_against_the_run_that_built_each_node(
    shop: Shop, parsed: Manifest, name: str
) -> None:
    shop.write(
        "macros/override.sql",
        f"{{% macro {name}(text) %}}md5({{{{ text }}}}){{% endmacro %}}",
    )
    expected = OVERRIDES[name]
    assert shop.changed(after(parsed)) == expected
    overridden = shop.manifest()

    # Added by a run that was never published: the marts come from the first.
    unpublished = baseline.compose(
        saved("first", parsed), saved("second", overridden), [], "v1"
    )
    marts = expected - {STG_PEOPLE}
    assert left_out(unpublished, overridden) == marts
    # Taken back out again: only what that run left in the build file differs.
    assert left_out(unpublished, parsed) == expected - marts
    # Removed after it was published.
    assert left_out(after(overridden), parsed) == expected


def left_out(start: Baseline, manifest: Manifest) -> set[str]:
    """What one half was built from and this run's manifest says otherwise."""
    state, hooks = dbt_select.state_manifest(
        json.loads(json.dumps(baseline.state_request(start, Path("state")))), manifest
    )
    assert hooks is False
    return set(start.kept) - set(state["nodes"])


def test_a_macro_called_only_while_dbt_executes_counts(shop: Shop) -> None:
    """dbt names it in the manifest of a build, and not in that of a parse."""
    guarded = "select {% if execute %}{{ tools.mask(\"'a'\") }}{% else %}1{% endif %}"
    shop.write("models/marts/fct_people.sql", guarded + " as name")
    dbt = Path(sys.executable).with_name("dbt")
    subprocess.run([dbt, "compile", *shop.shared()], check=True, capture_output=True)
    built = shop.manifest()
    calls = built["nodes"][FCT_PEOPLE]["depends_on"]["macros"]
    assert calls == ["macro.tools.mask"]
    assert shop.changed(after(built)) == set()
    only_parsed = shop.manifest()
    assert only_parsed["nodes"][FCT_PEOPLE]["depends_on"]["macros"] == []

    override = "{% macro default__mask(text) %}md5({{ text }}){% endmacro %}"
    shop.write("macros/mask.sql", override)
    expected = {STG_PEOPLE, FCT_PEOPLE}
    assert shop.changed(after(built)) == expected
    # A run that did not build the mart saved it as it was parsed.
    assert left_out(after(only_parsed), shop.manifest()) == expected


def test_a_node_that_reads_other_parents_or_sources_is_left_out(
    parsed: Manifest,
) -> None:
    before, now = copy.deepcopy(parsed), copy.deepcopy(parsed)
    orders = {"unique_id": "source.shop.raw.orders", "identifier": "orders"}
    for manifest in (before, now):
        manifest["sources"] = {orders["unique_id"]: dict(orders)}
        manifest["nodes"][STG_ITEMS]["depends_on"]["nodes"] = [orders["unique_id"]]
    assert left_out(after(before), now) == set()
    now["sources"][orders["unique_id"]]["identifier"] = "orders_v2"
    now["nodes"][FCT_ORDERS]["depends_on"]["nodes"] = [STG_ITEMS]
    assert left_out(after(before), now) == {STG_ITEMS, FCT_ORDERS}


def test_a_changed_var_leaves_out_only_what_reads_one_through_any_macro(
    parsed: Manifest,
) -> None:
    run = saved("first", parsed)
    start = baseline.compose(run, run, [], "v2")
    assert left_out(start, parsed) == {STG_ORDERS}


@pytest.mark.parametrize("edit", ["text", "macro", "var"])
def test_a_changed_hook_is_reported(shop: Shop, parsed: Manifest, edit: str) -> None:
    manifest = copy.deepcopy(parsed)
    variables = "v1"
    if edit == "text":
        hook = manifest["nodes"]["operation.shop.shop-on-run-start-0"]
        hook["raw_code"] = "{{ started() }} "
    elif edit == "macro":
        manifest["macros"]["macro.shop.started"]["macro_sql"] += " "
    else:
        started = manifest["macros"]["macro.shop.started"]
        started["macro_sql"] = started["macro_sql"].replace("1", "{{ var('rate') }}")
        shop.write(
            "macros/rate.sql", MACROS.replace("select 1", "select {{ var('rate') }}")
        )
        shop.answer()
        parsed, variables = shop.manifest(), "v2"
        manifest = copy.deepcopy(parsed)
    run = saved("first", manifest)
    start = baseline.compose(run, run, [], variables)
    request = baseline.state_request(start, Path("state"))
    assert dbt_select.state_manifest(request, parsed)[1] is True


def test_an_edit_to_a_seed_over_dbts_limit_is_seen(shop: Shop) -> None:
    row = "a" * 1023 + "\n"
    shop.write("seeds/wide.csv", "name\n" + row * 1100)
    shop.answer()
    start = after(shop.manifest())
    assert shop.changed(start) == set()
    shop.write("seeds/wide.csv", "name\n" + row * 1099 + "b" * 1023 + "\n")
    assert shop.changed(start) == {"seed.shop.wide"}


@pytest.mark.parametrize(
    "flags", ["{warn_error: true}", "{warn_error_options: {error: all}}"]
)
def test_a_project_that_turns_warnings_into_errors_gets_an_empty_answer(
    shop: Shop, flags: str
) -> None:
    shop.write("dbt_project.yml", PROJECT + f"flags: {flags}\n")
    assert set(shop.answer()[0] or ()) == EVERY
    assert shop.changed(after(shop.manifest())) == set()


def test_dbt_gives_no_answer_for_a_project_it_cannot_parse(shop: Shop) -> None:
    shop.write("models/staging/stg_items.sql", "select {{ ref( }}")
    assert shop.answer() == (None, False)


def test_the_worker_loads_no_dbt() -> None:
    """dbt runs the project's code, which the worker's own process never does."""
    code = (
        "import sys, metrics_book_runner.jobs.chain\n"
        "print(sorted(n for n in sys.modules if n.split('.')[0] == 'dbt'))"
    )
    ran = subprocess.run(
        [sys.executable, "-I", "-c", code], check=True, capture_output=True, text=True
    )
    assert ran.stdout.strip() == "[]"


def test_a_cut_off_build_leaves_out_what_it_was_building_except_marts(
    parsed: Manifest,
) -> None:
    run = saved("first", parsed)
    new = "model.shop.stg_new"
    cut_off = [frozenset({STG_ORDERS, FCT_ORDERS, FCT_ITEMS, new})]
    start = baseline.compose(run, run, cut_off, "v1")
    # The new model's table may be there, though no bundle has heard of it.
    assert start.stale == {STG_ORDERS: True, new: True}
    # One that never said what it was building may have touched every table.
    assert set(baseline.compose(run, run, [None], "v1").stale) == {
        STG_ORDERS,
        STG_ITEMS,
        STG_PEOPLE,
    }


def test_a_served_mart_is_left_out_when_its_upstream_was_rewritten_since(
    parsed: Manifest,
) -> None:
    latest = saved(
        "second", parsed, versions={STG_ORDERS: "second", FCT_ORDERS: "second"}
    )
    start = baseline.compose(saved("first", parsed), latest, [], "v1")
    assert set(start.stale) == {FCT_ORDERS}
    assert (start.served, start.built) == ("first", "second")


def test_what_a_build_leaves_behind_is_what_changed_and_did_not_pass(
    parsed: Manifest,
) -> None:
    start = after(parsed)

    def left(results: Mapping[str, str], building: set[str] | None) -> dict[str, Any]:
        return baseline.after_build(
            "second",
            parsed,
            results,
            {"vars": "v1"},
            start=start,
            building=building,
            changed={STG_ORDERS, FCT_ORDERS},
        )

    # Staging passed, the mart behind it was skipped: only the mart is behind.
    behind = left(
        {STG_ORDERS: "success", FCT_ORDERS: "skipped"}, {STG_ORDERS, FCT_ORDERS}
    )
    assert behind["stale"] == {FCT_ORDERS: True}
    assert behind["versions"][STG_ORDERS] == "second"
    assert behind["versions"][STG_ITEMS] == "first"
    # An unchanged model that ran again keeps the version of its code, one that
    # was skipped still has its rows, and one that failed is in doubt.
    ran = {STG_ORDERS: "success", FCT_ORDERS: "success"}
    orders = {STG_ORDERS, FCT_ORDERS, STG_ITEMS, FCT_ITEMS}
    again = left({**ran, STG_ITEMS: "success", FCT_ITEMS: "skipped"}, orders)
    assert again["stale"] == {}
    assert again["versions"][STG_ITEMS] == again["versions"][FCT_ITEMS] == "first"
    assert set(left({**ran, STG_ITEMS: "error"}, orders)["stale"]) == {
        STG_ITEMS,
        FCT_ITEMS,
    }
    # No results at all: everything it was building is in doubt.
    assert set(left({}, None)["stale"]) == EVERY


def test_old_rows_are_named_for_every_changed_incremental_model_that_has_some(
    parsed: Manifest,
) -> None:
    manifest = copy.deepcopy(parsed)
    for unique_id in (FCT_ORDERS, FCT_ITEMS, STG_ITEMS, STG_PEOPLE):
        manifest["nodes"][unique_id]["config"]["materialized"] = "incremental"
    run = saved("first", manifest, stale={STG_PEOPLE: False})
    start = baseline.compose(run, run, [], "v1")
    changed = {STG_ORDERS, FCT_ORDERS, FCT_ITEMS, STG_PEOPLE}
    # Its own code is the same: what it reads changed. STG_PEOPLE never passed.
    building = {STG_ORDERS, FCT_ORDERS, STG_PEOPLE, STG_ITEMS}
    assert baseline.old_rows(start, manifest, building, changed) == [FCT_ORDERS]


def test_settings_are_digests_of_what_dbt_does_not_compare(tmp_path: Path) -> None:
    project = tmp_path / "dbt_project.yml"
    package = tmp_path / "dbt_packages" / "tools" / "dbt_project.yml"
    package.parent.mkdir(parents=True)
    package.write_text("name: tools\nvars: {depth: 1}\n")
    project.write_text(PROJECT)
    before = baseline.project_settings(tmp_path)

    def changed() -> set[str]:
        now = baseline.project_settings(tmp_path)
        return {name for name in before if now[name] != before[name]}

    project.write_text(PROJECT + "# a comment\non-run-end: select 1\n")
    assert changed() == set()
    package.write_text("name: tools\nvars: {depth: 2}\non-run-start: select 1\n")
    assert changed() == {"vars", "on-run-start"}
    # dbt reads vars.yml in place of the project file's vars.
    project.write_text(PROJECT.replace("vars: {rate: 1}\n", ""))
    (tmp_path / "vars.yml").write_text("vars: {rate: 1}\n")
    package.write_text("name: tools\nvars: {depth: 1}\n")
    assert changed() == set()


def test_vars_with_keys_of_two_types_have_a_digest() -> None:
    mixed = {1: "a", "b": {"c": 1, 2: None}}
    assert baseline.digest(mixed) == baseline.digest({"b": {2: None, "c": 1}, 1: "a"})
    assert baseline.digest({1: "a"}) != baseline.digest({"1": "a"})


@pytest.mark.parametrize(
    ("section", "field", "value"),
    [
        ("macros", "macro_sql", None),
        ("macros", "depends_on", []),
        ("macros", "depends_on", {"macros": [{}]}),
        ("sources", "unique_id", None),
        ("nodes", "depends_on", {"nodes": "model.shop.x"}),
        ("nodes", "raw_code", 1),
        ("nodes", "config", []),
    ],
)
def test_a_manifest_the_baseline_could_not_read_is_refused(
    parsed: Manifest, section: str, field: str, value: object
) -> None:
    manifest = copy.deepcopy(parsed)
    manifest["sources"] = {"source.shop.a.b": {"unique_id": "source.shop.a.b"}}
    baseline.validate(manifest)
    next(iter(manifest[section].values()))[field] = value
    with pytest.raises(ArtifactError):
        baseline.validate(manifest)
    manifest[section] = []
    with pytest.raises(ArtifactError):
        baseline.validate(manifest)
