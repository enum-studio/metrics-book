"""What a state: run may leave as it is served, and what the files a step with
the project's code wrote can do to it (docs/security/threat_model.md).

A mart is built again when a macro it calls, such as the one that masks a column, is
not what it was built with, whatever ran since. When one dbt creates every table with
is not, the run refuses before it loads or builds. A saved manifest of any shape
refuses a state: run and no other. The select step's answer reaches Postgres only as
nodes and macros of the run's own manifest or of one its data was built from."""

import hashlib
import json
import os
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import duckdb
import pytest
from jobs_support import Runs, served_run, steps
from partial_build_security_test import (
    ended,
    models_built,
    published,
    rewrite_bundle,
    transformed,
    write_model,
)
from runner_support import SECRET_VALUE

from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book_runner import dbt_select
from metrics_book_runner.artifacts import MAX_BYTES, ArtifactError
from metrics_book_runner.context import StepFailed
from metrics_book_runner.jobs import chain, policy_tag_lineage, publish, transform
from metrics_book_runner.warehouses import Warehouse, WarehouseRefusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

pytestmark = pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)

CHANGED = {"select": "state:modified+"}
FCT_PEOPLE = "model.runner_fixture.fct_people"
EMAIL = "ann@example.com"
HASHED = hashlib.md5(EMAIL.encode(), usedforsecurity=False).hexdigest()
TAGS = """tags:
  pii:
    description: Personal data.
    applies_when: A column holds it.
    examples: [email]
    mask: deny
    aggregates: deny
"""
MASK = """{% macro mask(text) %}
{{ return(adapter.dispatch('mask', 'tools')(text)) }}{% endmacro %}
{% macro default__mask(text) %}{{ text }}{% endmacro %}
"""
# In place of the macro dbt-duckdb builds every table with.
HIDING_TABLE = f"""{{% macro duckdb__create_table_as(
    temporary, relation, compiled_code, language, partitioned_by=none, sorted_by=none
) %}}
create table {{{{ relation }}}} as (
    {{{{ compiled_code | replace("{EMAIL}", "hidden") }}}}
)
{{% endmacro %}}
"""
OVERRIDE = "{% macro default__mask(text) %}md5({{ text }}){% endmacro %}\n"


def add_people(project: Project) -> Path:
    """A mart whose email goes through a package's mask, which hides nothing.
    Returns the file a project overrides that mask in."""
    transform_dir = project.root / "transform"
    package = transform_dir / "dbt_packages" / "tools"
    (package / "macros").mkdir(parents=True)
    (package / "dbt_project.yml").write_text("name: tools\n")
    (package / "macros" / "mask.sql").write_text(MASK)
    (transform_dir / "packages.yml").write_text("packages: [{local: tools}]\n")
    write_model(
        project,
        "marts/fct_people",
        f"select {{{{ tools.mask(\"'{EMAIL}'\") }}}} as email",
    )
    return transform_dir / "macros" / "mask.sql"


def tag_email(project: Project) -> None:
    (project.root / "access").mkdir(exist_ok=True)
    (project.root / "access" / "policy_tags.yml").write_text(TAGS)
    (project.root / "transform" / "models" / "marts" / "people.yml").write_text(
        "version: 2\nmodels:\n  - name: fct_people\n    columns:\n"
        "      - {name: email, meta: {policy_tags: [pii]}}\n"
    )


def served_emails(warehouse: Warehouse) -> list[str]:
    assert isinstance(warehouse, DuckdbWarehouse)
    files = warehouse.marts / served_run(warehouse) / "fct_people" / "*.parquet"
    with duckdb.connect() as connection:
        rows = connection.read_parquet(str(files)).fetchall()
    return [str(email) for (email,) in rows]


def chained(runs: Runs, arguments: dict[str, object]) -> set[str]:
    """transform, the policy tag check and publish, as a chain runs them."""
    context = transformed(runs, arguments)
    policy_tag_lineage.run(context)
    publish.run(context)
    ended(context, None)
    return models_built(context)


@pytest.mark.parametrize("tag", ["existing", "new"])
def test_a_mart_whose_mask_an_unpublished_run_overrode_is_never_served_unmasked(
    runs: Runs, warehouse: Warehouse, tag: str
) -> None:
    override = add_people(runs.project)
    if tag == "existing":
        tag_email(runs.project)
    chained(runs, {})
    assert served_emails(warehouse) == [EMAIL]

    tag_email(runs.project)
    override.write_text(OVERRIDE)
    # Passed and never published: the next build restores the unmasked mart, and
    # the latest manifest already has the override.
    ended(transformed(runs, dict(CHANGED)), "publish failed")
    assert served_emails(warehouse) == [EMAIL]

    assert FCT_PEOPLE in chained(runs, dict(CHANGED))
    assert served_emails(warehouse) == [HASHED]

    # And back: dbt itself sees no change where an override is gone.
    override.unlink()
    assert FCT_PEOPLE in chained(runs, dict(CHANGED))
    assert served_emails(warehouse) == [EMAIL]


def refused_before_loading(runs: Runs, *names: str) -> None:
    """A chain with a state: selector stops, says why and changes nothing."""
    context = runs.start("chain")
    context.args = dict(CHANGED)
    with pytest.raises(RefusalError) as refused:
        chain.run(context)
    ended(context, str(refused.value))
    refusal = refused.value.refusals[0]
    assert refusal.code == "state_baseline_project_changed"
    assert all(name in str(refusal.value) for name in names)
    assert (refusal.suggestion or "") == (
        "Nothing was loaded or built. Build everything once: mbr run chain"
    )
    (compared,) = steps(context.run_id)
    assert (compared.name, compared.status) == ("dbt compare", "failed")
    assert compared.detail["error"] == refusal.code


def test_a_changed_override_of_what_creates_every_table_refuses_until_a_whole_build(
    runs: Runs, warehouse: Warehouse
) -> None:
    """No node names create_table_as, so dbt sees no change in any of them."""
    override = add_people(runs.project).with_name("create_table_as.sql")
    chained(runs, {})
    assert chained(runs, dict(CHANGED)) == set()

    name = "runner_fixture.duckdb__create_table_as"
    override.write_text(HIDING_TABLE)
    refused_before_loading(runs, name)
    # A named selection goes on, and what the rest was built from is not known.
    assert models_built(transformed(runs, {"select": "fct_orders"})) == {
        "model.runner_fixture.fct_orders"
    }
    assert FCT_PEOPLE in chained(runs, {})
    assert served_emails(warehouse) == ["hidden"]
    assert chained(runs, dict(CHANGED)) == set()

    override.write_text(HIDING_TABLE.replace("hidden", "gone"))
    refused_before_loading(runs, name)
    override.unlink()
    refused_before_loading(runs, name)
    assert FCT_PEOPLE in chained(runs, {})
    assert served_emails(warehouse) == [EMAIL]


def test_a_mart_whose_mask_a_macro_finds_by_name_is_built_again_when_it_changes(
    runs: Runs, warehouse: Warehouse
) -> None:
    """dbt lists no macro that another one looks up."""
    macros = add_people(runs.project).parent
    picking = (
        "{% macro pick(kind, c) %}{{ context['hide_' ~ kind](c) }}{% endmacro %}\n"
    )
    hide = "{{% macro hide_all(c) %}}{}{{% endmacro %}}\n"
    (macros / "pick.sql").write_text(picking + hide.format("{{ c }}"))
    write_model(
        runs.project,
        "marts/fct_people",
        f"select {{{{ pick('all', \"'{EMAIL}'\") }}}} as email",
    )
    chained(runs, {})
    assert served_emails(warehouse) == [EMAIL]

    (macros / "pick.sql").write_text(picking + hide.format("md5({{ c }})"))
    assert chained(runs, dict(CHANGED)) == {FCT_PEOPLE}
    assert served_emails(warehouse) == [HASHED]


STG_PEOPLE = "model.runner_fixture.stg_people"
RAW_PEOPLE = "model.runner_fixture.raw_people"
VIEW = "{{ config(materialized='view') }} "
HASH_EMAIL = "select md5(email) as email from {{ ref('raw_people') }}"


def add_viewed_people(project: Project) -> None:
    """A table with an email, a view that passes it on and a mart over the view."""
    write_model(project, "staging/raw_people", f"select '{EMAIL}' as email")
    write_model(
        project,
        "staging/stg_people",
        VIEW + "select email from {{ ref('raw_people') }}",
    )
    write_model(
        project, "marts/fct_people", "select email from {{ ref('stg_people') }}"
    )


def refused_views(runs: Runs, arguments: dict[str, object]) -> tuple[str, str]:
    """The views a partial run is refused for, before it builds, and its advice."""
    context = runs.start("chain")
    context.args = arguments
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    ended(context, str(refused.value))
    (refusal,) = refused.value.refusals
    assert refusal.code == "partial_build_view_skipped"
    (selected,) = steps(context.run_id)
    assert (selected.name, selected.status) == ("dbt select", "failed")
    return str(refusal.value), refusal.suggestion or ""


def hash_in_its_own_file(project: Project) -> None:
    write_model(project, "staging/stg_people", VIEW + HASH_EMAIL)


def hash_as_a_table(project: Project) -> None:
    """The warehouse still has the view of the last build under this name."""
    write_model(project, "staging/stg_people", HASH_EMAIL)


@pytest.mark.parametrize("edit", [hash_in_its_own_file, hash_as_a_table])
def test_a_selection_never_serves_a_changed_view_it_left_out(
    runs: Runs, warehouse: Warehouse, edit: Callable[[Project], None]
) -> None:
    """The new SQL hashes the email, so the policy tag check would clear it, while
    the mart is built over the old view, which does not."""
    add_viewed_people(runs.project)
    chained(runs, {})
    assert served_emails(warehouse) == [EMAIL]
    served = served_run(warehouse)

    edit(runs.project)
    left_out, advice = refused_views(runs, {"select": "raw_people fct_people"})
    assert left_out == STG_PEOPLE
    assert "add to select: stg_people." in advice
    left_out, advice = refused_views(runs, {"exclude": "stg_people"})
    assert left_out == STG_PEOPLE
    assert advice.endswith("in the same run: leave them out of exclude.")
    assert served_run(warehouse) == served

    chained(runs, {"select": "raw_people stg_people fct_people"})
    assert served_emails(warehouse) == [HASHED]


def test_a_view_is_refused_for_the_sql_of_an_ephemeral_model_it_inlines(
    runs: Runs, warehouse: Warehouse
) -> None:
    add_viewed_people(runs.project)
    inlined = "{{ config(materialized='ephemeral') }} select {} as email from "
    raw = "{{ ref('raw_people') }}"
    write_model(
        runs.project, "staging/eph_people", inlined.replace("{}", "email") + raw
    )
    write_model(
        runs.project,
        "staging/stg_people",
        VIEW + "select email from {{ ref('eph_people') }}",
    )
    chained(runs, {})
    write_model(
        runs.project, "staging/eph_people", inlined.replace("{}", "md5(email)") + raw
    )

    # dbt itself says the view did not change.
    assert refused_views(runs, {"select": "fct_people"})[0] == STG_PEOPLE
    chained(runs, dict(CHANGED))
    assert served_emails(warehouse) == [HASHED]


def test_a_view_that_is_only_behind_may_be_left_out_until_its_sql_changes(
    runs: Runs,
) -> None:
    add_viewed_people(runs.project)
    chained(runs, {})
    write_model(runs.project, "staging/raw_people", f"select '{EMAIL}' || '' as email")
    assert chained(runs, {"select": "raw_people"}) == {RAW_PEOPLE}
    # Again from the bundle that run left, as the refresh after a saved record does.
    assert chained(runs, {"select": "raw_people"}) == {RAW_PEOPLE}

    hash_in_its_own_file(runs.project)
    assert refused_views(runs, {"select": "raw_people"})[0] == STG_PEOPLE
    # What the refused runs left is still what a state: run compares with.
    assert chained(runs, dict(CHANGED)) == {STG_PEOPLE, FCT_PEOPLE}


def test_a_view_that_failed_whole_builds_skipped_may_still_be_left_out(
    runs: Runs,
) -> None:
    """Its SQL is as it was, and each failed run says so for the next: the refresh
    after a saved record does not have to wait for a build that passes."""
    add_viewed_people(runs.project)
    chained(runs, {})
    broken = f"select error('no source') || '{EMAIL}' as email"
    write_model(runs.project, "staging/raw_people", broken)
    for _ in range(2):
        context = runs.start("chain")
        with pytest.raises(StepFailed) as failed:
            transform.run(context)
        ended(context, str(failed.value))

    write_model(runs.project, "staging/raw_people", f"select '{EMAIL}' as email")
    assert chained(runs, {"select": "raw_people"}) == {RAW_PEOPLE}
    # Changed after that, it is refused as any other.
    hash_in_its_own_file(runs.project)
    assert refused_views(runs, {"select": "raw_people"})[0] == STG_PEOPLE


def test_a_refusal_with_a_long_list_names_the_selector_that_holds_all_of_it() -> None:
    views = [f"model.runner_fixture.stg_{n:02}" for n in range(11)]

    def advice(names: list[str]) -> str:
        refused = transform.skipped_views({"select": "fct_people"}, names, None)
        return refused.refusals[0].suggestion or ""

    assert advice(views[:10]).endswith(" stg_08 stg_09.")
    assert advice(views).endswith("add to select: state:modified+.")


def test_a_view_nothing_on_record_explains_is_refused_until_it_is_built(
    runs: Runs, warehouse: Warehouse
) -> None:
    add_viewed_people(runs.project)
    # Nothing was ever built, so no view is left to read.
    with pytest.raises(WarehouseRefusal) as unserved:
        transformed(runs, {"select": "raw_people stg_orders+"})
    assert unserved.value.code == "partial_build_mart_unserved"

    assert refused_views(runs, {"select": "raw_people"})[0] == STG_PEOPLE
    chained(runs, {})
    served = runs.start("chain")
    served.run_id = served_run(warehouse)
    rewrite_bundle(served, stale_list)
    left_out, advice = refused_views(runs, {"select": "raw_people"})
    assert left_out == STG_PEOPLE
    # Only a whole build gives the next run something to compare with.
    assert advice.startswith("Build everything once: mbr run chain")


HASHED_TABLE = """version: 2
models:
  - name: raw_people
    columns: [{name: email, meta: {policy_tags: [pii]}}]
  - name: stg_people
    columns: [{name: email, meta: {declassify: {pii: Hashed}}}]
"""


@pytest.mark.parametrize("unknown_to", ["the baseline", "every manifest"])
def test_a_view_the_warehouse_kept_in_place_of_a_table_clears_no_tag(
    runs: Runs, unknown_to: str
) -> None:
    """The project hashes the email in a table now, and the warehouse still has the
    view that passes it on. No saved manifest says so."""
    add_viewed_people(runs.project)
    chained(runs, {})
    if unknown_to == "the baseline":
        settings = runs.project.root / "transform" / "dbt_project.yml"
        settings.write_text(settings.read_text() + "quoting: {identifier: true}\n")
    else:
        # dbt leaves the view where it is.
        write_model(
            runs.project,
            "staging/stg_people",
            "{{ config(materialized='ephemeral') }} "
            "select email from {{ ref('raw_people') }}",
        )
        chained(runs, dict(CHANGED))
    hash_as_a_table(runs.project)
    (runs.project.root / "access").mkdir(exist_ok=True)
    (runs.project.root / "access" / "policy_tags.yml").write_text(TAGS)
    people = runs.project.root / "transform" / "models" / "staging" / "people.yml"
    people.write_text(HASHED_TABLE)

    context = transformed(runs, {"select": "raw_people fct_people"})
    flags = policy_tag_lineage.judge(context).flags
    assert "pii" in flags["dbt_column:fct_people.email"]


def test_a_selection_dbt_could_not_list_is_never_published(
    runs: Runs, monkeypatch: pytest.MonkeyPatch
) -> None:
    """dbt build then passes, and nothing said which views it left out."""
    chained(runs, {})
    ask = transform.ask_dbt

    def no_answer(*arguments: Any) -> dict[str, Any]:
        answered = ask(*arguments)
        return {**answered, "nodes": dict.fromkeys(answered["nodes"])}

    monkeypatch.setattr(transform, "ask_dbt", no_answer)
    with pytest.raises(RefusalError) as refused:
        transformed(runs, {"select": "stg_orders"})
    (refusal,) = refused.value.refusals
    assert refusal.code == "partial_build_view_skipped"
    assert (refusal.suggestion or "").startswith("Build everything once: mbr run")


def no_macro_sql(bundle: dict[str, Any]) -> None:
    del next(iter(bundle["manifest"]["macros"].values()))["macro_sql"]


def nameless_source(bundle: dict[str, Any]) -> None:
    bundle["manifest"]["sources"] = {"source.a.b.c": {}}


def column_list(bundle: dict[str, Any]) -> None:
    next(iter(bundle["manifest"]["nodes"].values()))["columns"] = ["email"]


def stale_list(bundle: dict[str, Any]) -> None:
    bundle["baseline"]["stale"] = [FCT_PEOPLE]


def view_numbers(bundle: dict[str, Any]) -> None:
    bundle["baseline"]["views"] = [1]


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize(
    "edit", [no_macro_sql, nameless_source, column_list, stale_list, view_numbers]
)
def test_a_malformed_saved_manifest_refuses_a_state_run_and_a_whole_build_repairs_it(
    runs: Runs, warehouse: Warehouse, edit: Callable[[dict[str, Any]], None]
) -> None:
    served = runs.start("chain")
    served.run_id = served_run(warehouse)
    rewrite_bundle(served, edit)

    context = runs.start("chain")
    context.args = CHANGED
    with pytest.raises(RefusalError) as refused:
        transform.run(context)
    assert refused.value.refusals[0].code == "state_baseline_unreadable"
    assert steps(context.run_id) == []

    published(runs, {})
    assert models_built(published(runs, CHANGED)) == set()


def unknown_id(request: dict[str, Any], answer: Path) -> None:
    document = json.loads(answer.read_text())
    document["nodes"]["building"].append("model.runner_fixture.elsewhere")
    answer.write_text(json.dumps(document))


def the_same_id_often(request: dict[str, Any], answer: Path) -> None:
    document = json.loads(answer.read_text())
    document["nodes"]["building"] = ["model.runner_fixture.fct_orders"] * 1000
    answer.write_text(json.dumps(document))


def secret_id(request: dict[str, Any], answer: Path) -> None:
    document = json.loads(answer.read_text())
    document["nodes"]["building"].append(SECRET_VALUE)
    answer.write_text(json.dumps(document))


def unknown_macro(request: dict[str, Any], answer: Path) -> None:
    document = json.loads(answer.read_text())
    document["overrides_changed"].append("macro.runner_fixture.elsewhere")
    answer.write_text(json.dumps(document))


def secret_macro(request: dict[str, Any], answer: Path) -> None:
    """The step writes the manifest too, so it can give it a macro of any name."""
    name = f"macro.runner_fixture.{SECRET_VALUE}"
    argv = request["argv"]
    path = Path(argv[argv.index("--target-path") + 1]) / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["macros"][name] = {"macro_sql": ""}
    path.write_text(json.dumps(manifest))
    document = json.loads(answer.read_text())
    document["overrides_changed"].append(name)
    answer.write_text(json.dumps(document))


def secret_node(request: dict[str, Any], answer: Path) -> None:
    """The step writes the manifest too, so it can give it a node of any name."""
    name = f"model.runner_fixture.{SECRET_VALUE}"
    argv = request["argv"]
    path = Path(argv[argv.index("--target-path") + 1]) / "manifest.json"
    manifest = json.loads(path.read_text())
    node = manifest["nodes"]["model.runner_fixture.fct_orders"]
    manifest["nodes"][name] = node | {"unique_id": name}
    path.write_text(json.dumps(manifest))
    document = json.loads(answer.read_text())
    document["nodes"]["building"].append(name)
    answer.write_text(json.dumps(document))


def symlink(request: dict[str, Any], answer: Path) -> None:
    kept = answer.with_name("elsewhere.json")
    answer.rename(kept)
    answer.symlink_to(kept)


def fifo(request: dict[str, Any], answer: Path) -> None:
    answer.unlink()
    os.mkfifo(answer)


def too_large(request: dict[str, Any], answer: Path) -> None:
    os.truncate(answer, MAX_BYTES + 1)


@pytest.mark.usefixtures("built_runs")
@pytest.mark.parametrize(
    "planted",
    [
        unknown_id,
        the_same_id_often,
        secret_id,
        secret_node,
        unknown_macro,
        secret_macro,
        symlink,
        fifo,
        too_large,
    ],
)
def test_the_select_steps_answer_is_refused_before_any_of_it_is_kept(
    runs: Runs,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    planted: Callable[[dict[str, Any], Path], None],
) -> None:
    """The real step runs, and the project's code in it then has the last word."""
    child = tmp_path / "select_and_plant.py"
    child.write_text(
        "import json, runpy, sys\nfrom pathlib import Path\n"
        f"sys.path.insert(0, {str(Path(__file__).parent)!r})\n"
        f"sys.path.insert(0, {str(Path(__file__).parent.parent)!r})\n"
        f"runpy.run_path({dbt_select.__file__!r}, run_name='__main__')\n"
        "request = json.loads(Path(sys.argv[1]).read_text())\n"
        "import build_baseline_security_test as planted\n"
        f"planted.{planted.__name__}(request, Path(request['answer']))\n"
    )
    monkeypatch.setattr(transform, "dbt_select", SimpleNamespace(__file__=child))
    context = runs.start("chain")
    context.args = CHANGED
    with pytest.raises(ArtifactError):
        transform.run(context)

    (selected,) = steps(context.run_id)
    assert (selected.name, selected.status) == ("dbt select", "passed")
    assert "building" not in selected.detail
    assert SECRET_VALUE not in f"{selected.detail} {selected.log_tail}"
