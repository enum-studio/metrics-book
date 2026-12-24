"""What the select step leaves out of the state manifest, asked of the pinned dbt
the way a run asks it. No service: dbt only parses or compiles here."""

import copy
import json
import subprocess
import sys
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import pytest
import testkit
from testkit.dbt import run_dbt

from metrics_book.dbt_profile import duckdb_target, write_profile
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
STAGING = {STG_ORDERS, STG_ITEMS, STG_PEOPLE}
CHANGED = ("--select", "state:modified+")
Manifest = dict[str, Any]


class Shop:
    """A dbt project and the question a run asks about it."""

    def __init__(self, root: Path, transform: Path | None = None) -> None:
        self.root = root
        self.asked = 0
        # What the last answer said of the macros dbt can build any node with.
        self.overrides: list[str] = []
        self.transform = transform or root / "transform"
        if transform is not None:
            return
        for name, sql in MODELS.items():
            self.write(f"models/{name}.sql", sql)
        self.write("macros/rate.sql", MACROS)
        self.write("dbt_packages/tools/macros/mask.sql", MASK)
        self.write("dbt_packages/tools/dbt_project.yml", "name: tools\n")
        self.write("packages.yml", "packages: [{local: tools}]\n")
        self.write("dbt_project.yml", PROJECT)
        (root / "profiles.yml").write_text(PROFILE)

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
        self.overrides = document["overrides_changed"]
        return document["nodes"]["asked"], document["hooks_changed"]

    def changed(self, start: Baseline) -> set[str]:
        nodes, hooks = self.answer(start)
        assert nodes is not None
        assert hooks is False
        assert self.overrides == []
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
        views=frozenset(changes.get("views", ())),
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


def macro(name: str, body: str = "md5({{ text }})") -> str:
    return f"{{% macro {name}(text) %}}{body}{{% endmacro %}}\n"


@pytest.mark.parametrize("name", ["default__mask", "duckdb__mask"])
def test_a_macro_override_counts_against_the_run_that_built_each_node(
    shop: Shop, parsed: Manifest, name: str
) -> None:
    expected = {STG_PEOPLE, FCT_PEOPLE}
    shop.write("macros/override.sql", macro(name))
    assert shop.changed(after(parsed)) == expected
    overridden = shop.manifest()

    # Added by a run that was never published: the marts come from the first.
    unpublished = baseline.compose(
        saved("first", parsed), saved("second", overridden), [], "v1"
    )
    marts = expected - STAGING
    assert left_out(unpublished, overridden) == marts
    # Taken back out again: only what that run left in the build file differs.
    assert left_out(unpublished, parsed) == expected - marts
    # Removed after it was published.
    assert left_out(after(overridden), parsed) == expected


def test_the_macros_of_the_warehouse_a_project_left_are_no_override(shop: Shop) -> None:
    """The first run on DuckDB failed after one in BigQuery was served, so half of
    what is known was built with the other adapter's macros. The project overrides one
    of dbt's that both adapters have their own version of behind it."""
    name = "macro.shop.get_incremental_shop_sql"
    calls = "{{ get_columns_in_relation(text) }}"
    shop.write("macros/override.sql", macro(name.rsplit(".", 1)[-1], calls))
    hook = "select {{ dbt.current_timestamp() }}"
    shop.write("dbt_project.yml", PROJECT.replace("{{ started() }}", hook))
    shop.answer()
    parsed = shop.manifest()
    served = copy.deepcopy(parsed)
    served["macros"] = {
        name.replace("duckdb", "bigquery"): {**macro, "macro_sql": "select 1"}
        if name.startswith("macro.dbt_duckdb.")
        else macro
        for name, macro in served["macros"].items()
    }
    assert "macro.dbt_bigquery.bigquery__get_columns_in_relation" in served["macros"]
    assert "macro.dbt_bigquery.materialization_table_bigquery" in served["macros"]
    failed = baseline.compose(saved("first", served), saved("second", parsed), [], "v1")
    assert compared(failed, parsed)[1:] == (False, [])
    # The project's own still counts.
    edited = copy.deepcopy(parsed)
    edited["macros"][name]["macro_sql"] += " "
    assert compared(failed, edited)[2] == [name]


def left_out(start: Baseline, manifest: Manifest) -> set[str]:
    """What one half was built from and this run's manifest says otherwise."""
    state, hooks, overrides = compared(start, manifest)
    assert (hooks, overrides) == (False, [])
    return set(start.kept) - set(state["nodes"])


def compared(start: Baseline, manifest: Manifest) -> tuple[Manifest, bool, list[str]]:
    request = json.loads(json.dumps(baseline.state_request(start, Path("state"))))
    return dbt_select.state_manifest(request, manifest)


# In place of one of dbt's own, or beside it for one adapter. dbt can build every
# node with these, and no node names one.
OVERRIDES = {
    name: macro(name)
    for name in (
        *("hash", "create_table_as", "duckdb__create_table_as"),
        *("default__create_table_as", "duckdb__create_schema"),
        "get_incremental_shop_sql",
    )
} | {
    "materialization_table_duckdb": (
        "{% materialization table, adapter='duckdb' %}select 1{% endmaterialization %}"
    )
}


@pytest.mark.parametrize(
    ("name", "owner"),
    [*((name, "shop") for name in OVERRIDES), ("duckdb__create_table_as", "tools")],
)
def test_a_changed_override_of_dbts_own_macro_is_named_and_selects_nothing(
    shop: Shop, parsed: Manifest, name: str, owner: str
) -> None:
    folder = "macros" if owner == "shop" else "dbt_packages/tools/macros"
    shop.write(f"{folder}/override.sql", OVERRIDES[name])
    start = after(parsed)
    # fct_hashed calls hash itself.
    assert shop.answer(start) == ([FCT_HASHED] if name == "hash" else [], False)
    expected = [f"macro.{owner}.{name}"]
    assert shop.overrides == expected
    overridden = shop.manifest()
    edited = copy.deepcopy(overridden)
    edited["macros"][expected[0]]["macro_sql"] += " "

    # Edited, and removed after it was published.
    for now in (edited, parsed):
        assert compared(after(overridden), now)[2] == expected
    assert compared(after(overridden), overridden)[2] == []
    # Added by a run that was never published: one of the two halves differs
    # whether it stays or is gone.
    unpublished = baseline.compose(
        saved("first", parsed), saved("second", overridden), [], "v1"
    )
    for now in (overridden, parsed):
        assert compared(unpublished, now)[2] == expected


def test_what_an_override_of_dbts_macro_calls_and_reads_is_named_instead(
    shop: Shop,
) -> None:
    """The override itself stays as it is."""
    override = macro("duckdb__create_table_as", "{{ shown(text) }}")
    shop.write("macros/override.sql", override + macro("shown"))
    shop.answer()
    before = shop.manifest()
    assert shop.changed(after(before)) == set()
    shop.write("macros/override.sql", override + macro("shown", "{{ text }}"))
    assert shop.answer(after(before)) == ([], False)
    assert shop.overrides == ["macro.shop.shown"]

    shop.write(
        "macros/override.sql", override + macro("shown", "{{ var('rate') }}{{ text }}")
    )
    shop.answer()
    run = saved("first", shop.manifest())
    other_vars = baseline.compose(run, run, [], "v2")
    # inner_rate too: shown holds the word rate, which is a macro's name.
    assert compared(other_vars, shop.manifest())[2] == [
        "macro.shop.inner_rate",
        "macro.shop.shown",
    ]


EXECUTING = "{% if execute %}{{ CALL }}{% else %}1{% endif %}"
LOOKUPS = {
    "a name put together": "{{ context['mask_' ~ kind](c) }}",
    "context.get": "{{ context.get('mask_' ~ kind)(c) }}",
    "a variable": "{% set f = mask_x %}{{ f(c) }}",
    "an argument": "{{ apply(mask_x, c) }}",
    "a package": "{{ shop['mask_' ~ kind](c) }}",
    "a package held in a variable": "{% set ns = shop %}{{ ns['mask_' ~ kind](c) }}",
    "a dispatch": EXECUTING.replace("CALL", "adapter.dispatch('mask_x', 'shop')(c)"),
}


@pytest.mark.parametrize("lookup", LOOKUPS)
def test_a_macro_another_macro_finds_without_naming_a_call_counts(
    shop: Shop, lookup: str
) -> None:
    """dbt lists none of these as a macro the first one calls."""
    helpers = (
        f"{{% macro pick(kind, c) %}}{LOOKUPS[lookup]}{{% endmacro %}}\n"
        "{% macro apply(f, c) %}{{ f(c) }}{% endmacro %}\n"
    )
    name = "default__mask_x" if lookup == "a dispatch" else "mask_x"
    mask = "{{% macro {}(c) %}}{}{{% endmacro %}}\n"
    shop.write(
        "models/marts/fct_items.sql",
        "select {{ pick('x', 'item_id') }} as item_id from {{ ref('stg_items') }}",
    )
    shop.write("macros/masks.sql", helpers + mask.format(name, "{{ c }}"))
    shop.answer()
    start = after(shop.manifest())
    assert shop.changed(start) == set()
    shop.write("macros/masks.sql", helpers + mask.format(name, "md5({{ c }})"))
    assert shop.changed(start) == {FCT_ITEMS}


@pytest.mark.parametrize(
    "call",
    [
        "context['mask_' ~ 'x']('item_id')",
        "context.get('mask_' ~ 'x')('item_id')",
        "shop['mask_' ~ 'x']('item_id')",
        "adapter.dispatch('mask_' ~ 'x', 'shop')('item_id')",
        "[mask_x][0]('item_id')",
    ],
)
def test_a_macro_a_model_finds_only_while_dbt_executes_counts(
    shop: Shop, call: str
) -> None:
    name = "default__mask_x" if "dispatch" in call else "mask_x"
    mask = "{{% macro {}(c) %}}{}{{% endmacro %}}\n"
    shop.write(
        "models/marts/fct_items.sql",
        "select " + EXECUTING.replace("CALL", call) + " from {{ ref('stg_items') }}",
    )
    shop.write("macros/masks.sql", mask.format(name, "{{ c }}"))
    shop.answer()
    start = after(shop.manifest())
    shop.write("macros/masks.sql", mask.format(name, "md5({{ c }})"))
    assert shop.changed(start) == {FCT_ITEMS}


@pytest.mark.parametrize(
    ("code", "every"),
    [
        ("{{ context['x'] }}", True),
        ("{{ tools['x'] }}", True),
        ("{{ apply(tools, 'x') }}", True),
        ("{{ tools.get('x') }}", True),
        ("{{ adapter.dispatch(name, 'tools') }}", True),
        ("{{ adapter.dispatch(macro_name='mask' ~ x) }}", True),
        ("{% set d = adapter.dispatch %}", True),
        ("{{ adapter['dispatch']('mask')(x) }}", True),
        ("{{ render('{{ x }}') }}", True),
        ("{{ builtins.render('{{ x }}') }}", True),
        ("{{ builtins.ref('x') }}", False),
        ("describe {{ relation.render() }}", False),
        ("{{ adapter.dispatch('mask')(x) }}", False),
        ("{{ tools.mask(x) }} {{ adapter.dispatch('mask', 'tools')(x) }}", False),
        ("{{ adapter.dispatch(macro_name='mask', macro_namespace='tools') }}", False),
        ("select shops, my_context, raw.tools from {{ ref('x') }}", False),
    ],
)
def test_only_code_that_can_put_a_name_together_may_call_any_macro(
    parsed: Manifest, code: str, every: bool
) -> None:
    request = baseline.state_request(after(parsed), Path("state"))
    comparison = dbt_select.Comparison(request["halves"][0], parsed)  # type: ignore[index]
    mentioned = comparison.mentioned(code)
    assert ("macro.shop.rate" in mentioned) is every
    assert not any(name.startswith("macro.dbt.create_table") for name in mentioned)


@pytest.mark.parametrize("name", ["alias", "schema", "database"])
def test_a_changed_naming_macro_builds_the_models_it_names_anew(
    shop: Shop, parsed: Manifest, name: str
) -> None:
    usual = {
        "alias": "node.name",
        "schema": "target.schema",
        "database": "target.database",
    }[name]
    generate = (
        f"{{% macro generate_{name}_name(custom, node) -%}}{{{{ 'other' if "
        f"node.name == 'stg_items' else {usual} }}}}{{%- endmacro %}}"
    )
    shop.write("macros/naming.sql", generate)
    assert shop.changed(after(parsed)) == {STG_ITEMS, FCT_ITEMS}
    # Other code that gives every model the name it has.
    start = after(shop.manifest())
    shop.write("macros/naming.sql", generate.replace("custom", "custom_name"))
    assert shop.changed(start) == set()


COLUMNS = """version: 2
models:
  - name: stg_items
    columns:
      - {name: item_id, data_type: integer, description: The item.}
      - {name: label, data_type: varchar}
  - name: fct_items
    columns: [{name: item_id}]
  - name: stg_orders
    columns: [{name: amount}]
"""


def test_columns_count_for_code_that_reads_them_and_no_other(shop: Shop) -> None:
    """fct_items takes its columns from its parent's, through a macro and graph."""
    shop.write(
        "macros/columns.sql",
        "{% macro declared(name) %}{% for node in graph.get('nodes', {}).values() "
        "if node.name == name %}{{ node.columns | join(', ') }}{% endfor %}"
        "{% endmacro %}",
    )
    shop.write(
        "models/marts/fct_items.sql",
        "select {{ declared('stg_items') }} from {{ ref('stg_items') }}",
    )
    shop.write("models/columns.yml", COLUMNS)
    shop.answer()
    start = after(shop.manifest())
    # Prose, and a column no code reads.
    shop.write(
        "models/columns.yml",
        COLUMNS.replace("The item.", "An item.").replace("name: amount", "name: paid"),
    )
    assert shop.changed(start) == set()
    shop.write("models/columns.yml", COLUMNS.replace("label, data", "title, data"))
    assert shop.changed(start) == {FCT_ITEMS}


def reordered(columns: dict[str, Any]) -> None:
    columns["item_id"] = columns.pop("item_id")


COLUMN_EDITS: dict[str, Callable[[dict[str, Any]], object]] = {
    "name": lambda columns: columns.update(title=columns.pop("label")),
    "type": lambda columns: columns["label"].update(data_type="text"),
    "meta": lambda columns: columns["label"].update(meta={"policy_tags": ["pii"]}),
    "config": lambda columns: columns["label"].update(config={"meta": {"mask": 1}}),
    "tags": lambda columns: columns["label"].update(tags=["pii"]),
    "order": reordered,
}


@pytest.mark.parametrize("edit", COLUMN_EDITS)
@pytest.mark.parametrize("owner", ["model", "source"])
def test_every_edit_to_a_declared_column_counts_but_prose(
    parsed: Manifest, edit: str, owner: str
) -> None:
    before = copy.deepcopy(parsed)
    raw = "source.shop.raw.items"
    before["sources"] = {raw: {"unique_id": raw}}
    before["nodes"][STG_ITEMS]["raw_code"] = "select {{ model.columns }}"
    before["nodes"][STG_ITEMS]["depends_on"]["nodes"] = [raw]
    section, unique_id = ("sources", raw) if owner == "source" else ("nodes", STG_ITEMS)
    before[section][unique_id]["columns"] = {
        "item_id": {"name": "item_id", "description": "The item."},
        "label": {"name": "label", "doc_blocks": ["label"]},
    }
    now = copy.deepcopy(before)
    columns = now[section][unique_id]["columns"]
    columns["item_id"]["description"] = "An item."
    columns["label"]["doc_blocks"] = []
    assert left_out(after(before), now) == set()
    COLUMN_EDITS[edit](columns)
    assert left_out(after(before), now) == {STG_ITEMS}


@pytest.mark.parametrize(
    ("code", "read"),
    [
        ("{{ model.columns }}", True),
        ("{{ model['columns'] }}", True),
        ("{% set node = model %}", True),
        ("{% set node = model if execute else none %}", True),
        ("{{ get_columns(model) }}", True),
        ("{{ context['model'].columns }}", True),
        ("{% for node in graph.nodes.values() %}", True),
        ("{{ model.unique_id }} {{ model . name }}", False),
        ("{{ model.name_of_mine }}", True),
        ("-- The columns the model gives.", False),
        ("{{ my_model }} {{ models }} {{ paragraph }}", False),
    ],
)
def test_only_code_that_can_read_declared_columns_is_compared_on_them(
    code: str, read: bool
) -> None:
    assert dbt_select.names_in([code], dbt_select.COLUMNS_READ) is read


@pytest.mark.parametrize(
    ("hook", "reads"),
    [
        ('{{ log(config.get("tags")) }}', "tags"),
        ("{{ log(\nvar('unit', 1)) }}", "var"),
        ("{% if execute %}{{ log(\nrate()) }}{% endif %}", "macro"),
        ("select 1", ""),
    ],
)
def test_a_hook_in_yaml_is_read_as_dbt_renders_it(
    shop: Shop, hook: str, reads: str
) -> None:
    shop.write(
        "dbt_project.yml",
        PROJECT.replace(
            "shop: {", f"shop: {{marts: {{+post-hook: {json.dumps(hook)}}}, "
        ),
    )
    shop.answer()
    parsed = shop.manifest()
    assert left_out(after(parsed), parsed) == set()

    tagged = copy.deepcopy(parsed)
    tagged["nodes"][FCT_ITEMS]["tags"] = ["finance"]
    assert (FCT_ITEMS in left_out(after(tagged), parsed)) is (reads == "tags")

    run = saved("first", parsed)
    other_vars = baseline.compose(run, run, [], "v2")
    assert (FCT_ITEMS in left_out(other_vars, parsed)) is (reads in ("var", "macro"))


@pytest.mark.parametrize(
    ("code", "read"),
    [
        ("{{ model.tags }}", True),
        ("{{ config.get('tags') }}", True),
        ("{{ config.get(name='tags') }}", True),
        ("{{ config.get(default=[], name='tags') }}", True),
        ("{{ context['config'].get('tags') }}", True),
        ("{{ config.get('materialized') }} {{ f('tags') }}", False),
        ("{{ config.get('materialized') }}", False),
        ("{{ config(materialized='table') }}", False),
        ("select 1", False),
    ],
)
def test_a_changed_tag_counts_for_code_that_reads_it_and_no_other(
    parsed: Manifest, code: str, read: bool
) -> None:
    before = copy.deepcopy(parsed)
    before["nodes"][STG_ITEMS]["raw_code"] = code
    now = copy.deepcopy(before)
    now["nodes"][STG_ITEMS]["tags"] = ["pii"]
    assert left_out(after(before), now) == ({STG_ITEMS} if read else set())


@pytest.mark.parametrize(
    ("code", "read"),
    [
        ("{% set v = var %}", True),
        ("{{ render('{{ var(x) }}') }}", True),
        ("{{ context['var']('x') }}", True),
        ("{{ builtins['va' ~ 'r']('x') }}", True),
        ("select variance, my_var", False),
        ("describe {{ relation.render() }}", False),
    ],
)
def test_code_that_can_reach_a_var_without_calling_it_reads_one(
    code: str, read: bool
) -> None:
    assert dbt_select.names_in([code], dbt_select.VAR_CALL) is read


def test_an_unchanged_template_project_has_nothing_to_build(
    tmp_path: Path, template_semantic_state: Path
) -> None:
    """The template as dbt built it beside the same files, parsed again. Its
    staging models read their columns, and a strategy and the two naming macros
    are its own, so each comparison has something to compare."""
    built = json.loads((template_semantic_state / "build/manifest.json").read_text())
    baseline.validate(built)
    project = testkit.project(
        tmp_path / "project", built["metadata"]["project_name"], template="ecommerce"
    )
    run_dbt("deps", "--project-dir", str(project / "transform"))
    # The build file's name is the database of every model but the marts.
    write_profile(tmp_path, duckdb_target(tmp_path / "build.duckdb"), "prod")
    shop = Shop(tmp_path, project / "transform")
    start = after(built)
    assert len(start.kept) > 400
    assert shop.changed(start) == set()

    now = shop.manifest()
    name = built["metadata"]["project_name"]
    staging, mart = (
        f"model.{name}.{model}"
        for model in ("stg_orders_base__orders", "fct_orders_base__order_lines")
    )
    for unique_id in (staging, mart):
        columns = now["nodes"][unique_id]["columns"]
        next(iter(columns.values()))["meta"] = {"policy_tags": ["pii"]}
    tagged = left_out(start, now)
    assert staging in tagged
    assert mart not in tagged
    now["macros"][f"macro.{name}.get_incremental_changed_rows_sql"]["macro_sql"] += " "
    strategy = f"macro.{name}.get_incremental_changed_rows_sql"
    assert compared(start, now)[2] == [strategy]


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
    assert compared(start, parsed)[1] is True


def test_an_edit_to_a_seed_over_dbts_limit_is_seen(shop: Shop) -> None:
    row = "a" * 1023 + "\n"
    shop.write("seeds/wide.csv", "name\n" + row * 1100)
    shop.answer()
    start = after(shop.manifest())
    assert shop.changed(start) == set()
    shop.write("seeds/wide.csv", "name\n" + row * 1099 + "b" * 1023 + "\n")
    assert shop.changed(start) == {"seed.shop.wide"}


@pytest.mark.parametrize(
    ("flags", "quiet"),
    [
        ("{warn_error: true}", "warn_error"),
        ("{warn_error_options: {error: all}}", "warn_error_options"),
        ("{warn_error: false}", "neither"),
        ("{warn_error_options: {error: []}}", "neither"),
    ],
)
def test_a_project_that_sets_how_warnings_count_gets_an_empty_answer(
    shop: Shop, flags: str, quiet: str
) -> None:
    shop.write("dbt_project.yml", PROJECT + f"flags: {flags}\n")
    assert set(shop.answer()[0] or ()) == EVERY
    assert shop.changed(after(shop.manifest())) == set()
    # A build of no node gets the same way out, so dbt's warning that nothing
    # matches stays a warning.
    answer = json.loads((shop.root / "answer.json").read_text())
    assert answer["quiet"] == quiet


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


def viewed(parsed: Manifest, *views: str) -> Manifest:
    manifest = copy.deepcopy(parsed)
    for unique_id in views:
        manifest["nodes"][unique_id]["config"]["materialized"] = "view"
    return manifest


def test_a_build_says_which_views_behind_still_hold_the_sql_of_its_manifest(
    parsed: Manifest,
) -> None:
    manifest = viewed(parsed, FCT_ORDERS, FCT_ITEMS)

    def views(
        results: Mapping[str, str], building: set[str], changed_sql: set[str] | None
    ) -> object:
        return baseline.after_build(
            "second",
            manifest,
            results,
            {"vars": "v1"},
            start=after(manifest),
            building=building,
            changed=EVERY,
            changed_sql=changed_sql,
        )["views"]

    # The mart over items changed itself, and the table is no view.
    assert views({}, set(), {FCT_ITEMS}) == [FCT_ORDERS]
    # Skipped is not built. Failed, cut off or without dbt's answer is not known.
    orders = {FCT_ORDERS}
    assert views({FCT_ORDERS: "skipped"}, orders, {FCT_ITEMS}) == [FCT_ORDERS]
    assert views({FCT_ORDERS: "error"}, orders, {FCT_ITEMS}) == []
    assert views({}, orders, {FCT_ITEMS}) == []
    assert views({}, set(), None) == []


def test_a_view_behind_is_known_until_a_run_was_cut_off_or_another_is_served(
    parsed: Manifest,
) -> None:
    both = {STG_ITEMS, FCT_ITEMS}
    manifest = viewed(parsed, *both)
    behind = dict.fromkeys(both, True)
    run = saved("first", manifest, stale=behind, views=both)
    assert set(baseline.compose(run, run, [], "v1").views) == both
    # A mart is restored from the served run, whatever was cut off since.
    for cut_off in (both, None):
        assert set(baseline.compose(run, run, [cut_off], "v1").views) == {FCT_ITEMS}
    # A served mart may inline what the latest build has other SQL of.
    latest = saved("second", manifest, stale=behind, views=both)
    assert set(baseline.compose(run, latest, [], "v1").views) == {STG_ITEMS}


def test_a_view_behind_is_compared_on_its_own_sql_alone(
    shop: Shop,
) -> None:
    config = "{{ config(materialized='view') }} "
    shop.write("models/marts/fct_items.sql", config + MODELS["marts/fct_items"])
    shop.answer()
    run = saved("first", shop.manifest(), stale={FCT_ITEMS: True}, views={FCT_ITEMS})
    start = baseline.compose(run, run, [], "v1")

    def own_changes() -> list[str] | None:
        folder = shop.root / f"state{shop.asked + 1}" / dbt_select.VIEWS_FOLDER
        flags = ("--select", "state:modified", "--state", str(folder))
        return shop.answer(start, *flags)[0]

    # For a state: selector it is behind, and its own SQL is the same.
    assert shop.changed(start) == {FCT_ITEMS}
    assert own_changes() == []
    shop.write("models/marts/fct_items.sql", config + "select 2 as item_id")
    assert own_changes() == [FCT_ITEMS]


def test_a_parent_with_another_table_or_other_inlined_sql_changes_a_nodes_sql(
    parsed: Manifest,
) -> None:
    start = after(parsed)
    assert baseline.with_changed_sql(start, parsed, set()) == set()
    # A changed table is read as before. One under another name is not.
    assert baseline.with_changed_sql(start, parsed, {STG_ORDERS}) == {STG_ORDERS}
    renamed = copy.deepcopy(parsed)
    renamed["nodes"][STG_ORDERS]["relation_name"] = '"other"."stg_orders"'
    assert baseline.with_changed_sql(start, renamed, set()) == {FCT_ORDERS}
    inlined = copy.deepcopy(parsed)
    inlined["nodes"][STG_ORDERS]["config"]["materialized"] = "ephemeral"
    assert baseline.with_changed_sql(start, inlined, set()) == {FCT_ORDERS}
    assert baseline.with_changed_sql(after(inlined), parsed, set()) == {FCT_ORDERS}
    # Through one ephemeral model into the next.
    inlined["nodes"][FCT_ORDERS]["config"]["materialized"] = "ephemeral"
    inlined["nodes"][FCT_ITEMS]["depends_on"]["nodes"] = [FCT_ORDERS]
    everything = {STG_ORDERS, FCT_ORDERS, FCT_ITEMS}
    start = after(inlined)
    assert baseline.with_changed_sql(start, inlined, {STG_ORDERS}) == everything


def test_only_a_view_the_warehouse_may_still_have_is_left_out_with_other_sql(
    parsed: Manifest,
) -> None:
    start = after(viewed(parsed, STG_ITEMS, STG_PEOPLE))
    now = viewed(parsed, STG_ORDERS)
    now["nodes"][STG_PEOPLE]["config"]["materialized"] = "ephemeral"
    # A view now, and one that was a view and is a table now. Not a table, nor
    # what nothing reads a relation of any more.
    assert baseline.left_out_views(start, now, set(), EVERY) == [STG_ITEMS, STG_ORDERS]
    assert baseline.left_out_views(start, now, {STG_ITEMS}, EVERY) == [STG_ORDERS]
    assert baseline.left_out_views(start, now, set(), {STG_ITEMS}) == [STG_ITEMS]
    # A seed that takes the name of a view reads as that view until it is built.
    # A unit test's name is free text, and it is no view.
    seeded = copy.deepcopy(now)
    seed = seeded["nodes"].pop(STG_ITEMS)
    seed["config"]["materialized"] = "seed"
    seeded["nodes"]["seed.shop.stg_items"] = seed
    seeded["unit_tests"] = {
        "unit_test.shop.stg_items.any text": {"config": {"materialized": "view"}}
    }
    assert baseline.left_out_views(start, seeded, {STG_ORDERS}, None) == [
        "seed.shop.stg_items"
    ]
    # A function keeps its SQL as a view does.
    function = "function.shop.newest"
    seeded["functions"] = {function: {"config": {"materialized": "function"}}}
    assert baseline.left_out_views(start, seeded, {STG_ORDERS}, {function}) == [
        function
    ]
    assert baseline.left_out_views(start, seeded, {function}, {function}) == []
    assert baseline.left_out_views(start, seeded, set(), set()) == []
    # Without an answer or a baseline every view is in doubt.
    assert baseline.left_out_views(None, now, set(), None) == [STG_ORDERS]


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


def test_a_package_with_no_hook_or_var_is_no_change_to_the_settings(
    tmp_path: Path,
) -> None:
    (tmp_path / "dbt_project.yml").write_text(PROJECT)
    before = baseline.project_settings(tmp_path)
    plain = tmp_path / "dbt_packages" / "plain" / "dbt_project.yml"
    plain.parent.mkdir(parents=True)
    plain.write_text("name: plain\n")
    assert baseline.project_settings(tmp_path) == before
    plain.write_text("name: plain\nvars: {depth: 1}\n")
    assert baseline.project_settings(tmp_path)["vars"] != before["vars"]
    plain.write_text("name: plain\non-run-start: select 1\n")
    now = baseline.project_settings(tmp_path)
    assert now["on-run-start"] != before["on-run-start"]
    assert now["vars"] == before["vars"]


def test_aliases_share_settings_and_cannot_exhaust_the_worker(tmp_path: Path) -> None:
    def settings(text: str) -> dict[str, str]:
        (tmp_path / "dbt_project.yml").write_text(text)
        return baseline.project_settings(tmp_path)

    assert settings("a: &a {rate: 1}\nvars: {<<: *a, b: *a}\n") == settings(
        "vars: {rate: 1, b: {rate: 1}}\n"
    )
    # Ten of each in the next, twelve times; by merge keys it is PyYAML that
    # writes them out.
    listed, merged = ["x0: &x0 [1]"], ["x0: &x0 {k: 1}"]
    for level in range(1, 13):
        ten = ", ".join([f"*x{level - 1}"] * 10)
        listed.append(f"x{level}: &x{level} [{ten}]")
        merged.append(f"x{level}: &x{level} {{<<: [{ten}]}}")
    for text in (
        "\n".join([*listed, "vars: *x12"]),
        "\n".join([*merged, "vars: *x12"]),
        "vars: &itself [*itself]",
        "vars: " + "[" * 5000 + "]" * 5000,
    ):
        with pytest.raises(ArtifactError):
            settings(text)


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
        ("nodes", "relation_name", 1),
        ("nodes", "columns", []),
        ("nodes", "columns", {"item_id": None}),
        ("sources", "columns", {"item_id": []}),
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
