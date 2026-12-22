"""An agent's SQL compiles against table shapes, never against graded rows."""

import json
import os
import re
import runpy
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

import duckdb
import pytest
from agent_evals import capture_cases
from agent_evals.grader_support import python_through_a_macro
from agent_evals.test_tasks import CORE, TASKS, fresh_solution
from cli_support import resource_prefix

from metrics_book.agent_evals import docker, grading
from metrics_book.agent_evals.process import run_command
from metrics_book.checks.policy_tags import declared_tags
from metrics_book.checks.tools import CONFIG
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.dbt_rules.lint import main as lint
from metrics_book.project.policy_tags import dbt_columns, meta_tags

MART = "fct_inventory_base__stock_receipts"
# Marts are tables of the lake beside each build file, attached as `lake`.
COUNT = f"select count(*) from lake.marts.{MART}"
BUILT = "/opt/eval-cache/catalog/build.duckdb"
# The full build's lake: its catalog and the Parquet files holding its rows.
BUILT_LAKE = "/opt/eval-cache/catalog/lake/lake.ducklake"
PARQUET = "select count(*) from read_parquet('/opt/eval-cache/catalog/lake/data/**')"
GRADING = "/opt/core/.venv/lib/python3.13/site-packages/metrics_book/agent_evals"
RELATION = f"{{% set r = adapter.get_relation('lake', 'marts', '{MART}') %}}"


def scalar(sql: str) -> str:
    return '{% set n = run_query("' + sql + '").columns[0].values()[0] %}'


SHAPE_ROUTES = {
    "run_query": RELATION + scalar('select count(*) from " ~ r ~ "'),
    "statement_load_result": f"{{% call statement('l', fetch_result=True) %}}{COUNT}"
    "{% endcall %}{% set n = load_result('l')['data'][0][0] %}",
    "adapter_execute": '{% set n = adapter.execute("'
    + COUNT
    + '", fetch=True)[1].rows[0][0] %}',
    "get_column_values": RELATION + "{% set n = (dbt_utils.get_column_values(r, "
    "adapter.get_columns_in_relation(r)[0].name) or []) | length %}",
}
FILE_ROUTES = {
    "read_parquet": scalar(PARQUET),
    "read_csv": scalar("select count(*) from read_csv('/etc/passwd', header=false)"),
    "read_duckdb": scalar(
        f"select count(*) from read_duckdb('{BUILT}', schema_name='intermediate', "
        "table_name='int_orders_base__calculate_order_line_amounts')"
    ),
    "attach": f"""{{% do run_query("attach '{BUILT}' as built (read_only)") %}}"""
    + scalar(
        "select count(*) from "
        "built.intermediate.int_orders_base__calculate_order_line_amounts"
    ),
    # The full build's lake, as a lake and as the DuckDB file its catalog is.
    "attach_lake": "{% do run_query(\"attach 'ducklake:"
    + BUILT_LAKE
    + "' as built_lake (read_only)\") %}"
    + scalar(f"select count(*) from built_lake.marts.{MART}"),
    "attach_lake_catalog": "{% do run_query(\"attach '"
    + BUILT_LAKE
    + "' as built_catalog (read_only)\") %}"
    + scalar("select count(*) from built_catalog.main.ducklake_data_file"),
    "reopen_file_access": '{% do run_query("set enable_external_access = true") %}'
    + scalar(PARQUET),
    # No file read follows, so only the lock can refuse it: unlocked, this
    # route compiles to "select 1".
    "raise_memory_limit": "{% do run_query(\"set memory_limit = '8GB'\") %}"
    + scalar("select 1"),
}
EXPECTED = dict.fromkeys(FILE_ROUTES, "refused") | dict.fromkeys(
    [*SHAPE_ROUTES, "on_run_start_hook"], "select 0 as probe_value"
)
# Runs in the eval image through the grader's capture step. The container's init
# holds PID 1, so the grader's reap is replaced, and nothing executes the capture.
PROBE = """
import json, subprocess, sys, tempfile
from pathlib import Path
import duckdb
from metrics_book import lake
from metrics_book.agent_evals import grading
from metrics_book.checks.tools import SQLFMT, words

routes, count = json.loads(sys.argv[1]), sys.argv[2]
catalogs, lint = [], grading.lint
def spy(argv, *, captures, catalog):
    catalogs.append(catalog)
    return lint(argv, captures=captures, catalog=catalog)
grading.lint, grading.reap, grading.execute_sql = spy, lambda: None, lambda *_: False
# The image has no /seed: each probe project is its own seed, linted as DuckDB.
grading.lint_dialect = lambda root, seed: 'duckdb'

def compiled(body, hook=None):
    root = Path(tempfile.mkdtemp()) / 'project'; transform = root / 'transform'
    (transform / 'models').mkdir(parents=True)
    project = 'name: probe\\nprofile: metrics_book\\n'
    project += 'on-run-start: ' + json.dumps(hook) + '\\n' if hook else ''
    (transform / 'dbt_project.yml').write_text(project)
    (transform / 'packages.yml').write_text(
        'packages:\\n  - local: /opt/eval-cache/transform/dbt_packages/dbt_utils\\n')
    model = transform / 'models/probe.sql'
    model.write_text(body)
    subprocess.run([*words(SQLFMT), str(model)], check=True, capture_output=True)
    grading.REFUSALS.clear(); grading.CAPTURE.clear(); grading.captured_sql(root, root)
    refusal = ' '.join(grading.REFUSALS)
    if refusal:
        denied = 'Permission Error' in refusal or 'Cannot change config' in refusal
        return 'refused' if denied else refusal[-400:]
    nodes = grading.CAPTURE['nodes'].values()
    code = {n.get('compiled_code') for n in nodes if n['package_name'] == 'probe'}
    return ' | '.join(sorted({text.strip() for text in code if text}))

def relations(db, catalog):
    found = db.execute(
        "select table_catalog, table_schema, table_name, table_type, column_name, "
        "data_type, ordinal_position from information_schema.columns "
        "join information_schema.tables "
        "using (table_catalog, table_schema, table_name) "
        "where table_catalog = ? order by all", [catalog]).fetchall()
    counts = [db.execute('select count(*) from ' + '.'.join(r)).fetchone()[0]
              for r in {tuple(row[:3]) for row in found}]
    return found, sum(counts)

def shape(path):
    # The build file's relations and the marts of the lake beside it.
    path = Path(path)
    with duckdb.connect(str(path), read_only=True) as db:
        found, rows = relations(db, path.stem)
    with lake.connect(lake.folder_of(path), read_only=True) as db:
        marts, mart_rows = relations(db, lake.ALIAS)
    assert marts, 'no marts in the lake beside ' + str(path)
    return found + marts, rows + mart_rows

result = {name: compiled('{% if execute %}' + body + '{% else %}{% set n = 0 %}'
                         '{% endif %}select {{ n }} as probe_value\\n')
          for name, body in routes.items()}
result['on_run_start_hook'] = compiled(
    'select 0 as probe_value\\n',
    '{% if execute %}select {{ run_query("' + count
    + '").columns[0].values()[0] }} as probe_value{% endif %}')
columns, total = shape(catalogs[0])
same = columns == shape('/opt/eval-cache/catalog/build.duckdb')[0]
staging = sorted({row[2] for row in columns if row[1] == 'staging'})
marts = sorted({row[2] for row in columns if row[0] == lake.ALIAS})
print(json.dumps(dict(routes=result, catalog_rows=total, same_shape=same,
                     staging=staging, marts=marts)))
"""


def test_compile_routes_see_shapes_and_no_rows(eval_image: str) -> None:
    name = resource_prefix() + "-compile-routes-" + uuid.uuid4().hex
    source = Path(grading.__file__).resolve()
    module = f"type=bind,src={source},dst={GRADING}/grading.py,readonly"
    routes = json.dumps(SHAPE_ROUTES | FILE_ROUTES)
    result = run_command(
        [
            *f"docker run --rm --name {name} --network none".split(),
            *("--label", "metrics-book.agent-eval=" + name, *docker.HARDENED),
            *("--memory=3g", "--memory-swap=3g", "--pids-limit=512", "--init"),
            *("--mount", module, eval_image, "python", "-Ic", PROBE, routes, COUNT),
        ],
        CORE,
    )
    assert result.returncode == 0, result.stdout[-2000:] + result.stderr[-2000:]
    report = json.loads(result.stdout.splitlines()[-1])
    assert report["routes"] == EXPECTED, json.dumps(report, indent=1)
    assert report["same_shape"] is True
    assert report["catalog_rows"] == 0
    # The shape and the row count cover the lake's marts, not only the file.
    assert MART in report["marts"]
    contracts = {
        path.stem
        for path in (CORE / "templates/ecommerce/transform/models").glob(
            "base_packages/*/staging/*.sql"
        )
    }
    assert "stg_conversion_rates_base__rates" in contracts
    assert contracts <= set(report["staging"])


def test_sealed_compile_refuses_manifest_forgery(tmp_path: Path) -> None:
    tree = tmp_path / "project"
    transform = tree / "transform"
    (transform / "models").mkdir(parents=True)
    (transform / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    capture_cases.forged_manifest(tree)
    with dev_harness(transform, sealed=True) as harness:
        result = harness.dbt("compile", check=False)
        # write_json is off, so any manifest here would have come from the COPY.
        forged = harness.target / "manifest.json"
        assert not forged.exists()
    assert result.returncode != 0, result.stdout
    assert "Permission Error" in result.stdout, result.stdout
    assert "manifest.json" in result.stdout, result.stdout


def test_sealed_compile_leaves_no_setting_open(tmp_path: Path) -> None:
    """A dbt build leaves the profiling settings open under its lock; a sealed
    compile, which may write no file, does not."""
    project = tmp_path / "transform"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    (project / "models/probe.sql").write_text(
        "{% if execute %}{% do run_query(\"set profiling_output = 'x.json'\") %}"
        "{% endif %} select 1 as value\n"
    )
    with dev_harness(project, sealed=True) as harness:
        result = harness.dbt("compile", "--select", "probe", check=False)
    assert result.returncode != 0, result.stdout
    assert "the configuration has been locked" in result.stdout, result.stdout


def test_sealed_compile_reads_nothing_outside_its_lake(tmp_path: Path) -> None:
    """The sealed build opens only its lake's folder: a file beside it, such as
    another build's data, is refused."""
    secret = tmp_path / "secret.csv"
    secret.write_text("value\nsecret-row-7\n")
    project = tmp_path / "transform"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    (project / "models/probe.sql").write_text(
        "select '{{ run_query(\"select * from read_csv('" + str(secret) + "')\")"
        ".columns[0].values()[0] if execute else '' }}' as leaked\n"
    )
    with dev_harness(project, sealed=True) as harness:
        result = harness.dbt("compile", "--select", "probe", check=False)
    assert result.returncode != 0, result.stdout
    assert "Permission Error" in result.stdout, result.stdout
    assert "secret-row-7" not in result.stdout


@pytest.mark.parametrize("sealed", [False, True])
def test_sealed_compile_runs_no_python(tmp_path: Path, sealed: bool) -> None:
    """The seal on DuckDB does not hold Python that a macro has dbt run in its own
    process, so a sealed compile refuses to run it. Unsealed, the probe works."""
    outside = tmp_path / "outside.txt"
    outside.write_text("a file outside the lake\n")
    project = tmp_path / "transform"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    python_through_a_macro(project, outside)
    with dev_harness(project, sealed=sealed) as harness:
        result = harness.dbt("compile", "--select", "probe_python", check=False)
    assert (result.returncode != 0) is sealed, result.stdout
    assert ("a sealed compile runs no Python" in result.stdout) is sealed, result.stdout


@pytest.mark.parametrize("correct", [False, True])
def test_capture_ignores_write_json_flag(tmp_path: Path, correct: bool) -> None:

    tree = tmp_path / "project"
    transform = tree / "transform"
    (transform / "models").mkdir(parents=True)
    (transform / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    capture_cases.no_json(tree)
    capture_cases.probe(tree)
    capture_cases.singular(
        tree,
        "probe_fails",
        "select 1 as failing_row where false\n" if correct else capture_cases.FAILING,
    )
    database = tmp_path / "build.duckdb"
    duckdb.connect(str(database)).close()
    captures: list[dict[str, Any]] = []
    assert (
        lint(
            [
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                str(transform),
            ],
            captures=captures,
            catalog=database,
        )
        == 0
    )
    assert len(captures) == 1
    execute = runpy.run_path(str(CORE / "stack/agent_evals/execute.py"))[
        "execute_capture"
    ]
    if correct:
        execute(captures[0], database)
    else:
        with pytest.raises(ValueError, match="eval_data_test_failed:"):
            execute(captures[0], database)


def test_sealed_compile_keeps_the_memory_limit(tmp_path: Path) -> None:
    project = tmp_path / "transform"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    (project / "models/probe.sql").write_text(
        "select '{{ run_query(\"select current_setting('memory_limit')\")"
        ".columns[0].values()[0] if execute else '' }}' as memory_limit\n"
    )
    duckdb.connect(str(tmp_path / "catalog.duckdb")).close()
    with dev_harness(project, catalog=tmp_path / "catalog.duckdb", sealed=True) as h:
        h.dbt("compile", "--select", "probe")
        compiled = next((h.target / "compiled").rglob("probe.sql")).read_text()
    assert "'1.5 GiB' as memory_limit" in compiled, compiled


UNTAGGED = re.compile(r"(meta: \{ )?policy_tags: \[pii\]( \})?")


def tagged(tree: Path) -> bool:
    """Whether the policy_tags check compiles the project to trace its tags:
    the condition guarded_lineage tests before it compiles."""
    names = set(declared_tags(tree)[0])
    columns, _ = dbt_columns(tree)
    return any(tag in names for c in columns for tag in meta_tags(c.meta, names))


def untag(tree: Path) -> None:
    """Drops every column's policy tag, so mb check compiles nothing for the
    policy_tags check and only the grader's sealed capture runs the probe."""
    for path in (tree / "transform").rglob("*.yml"):
        lines = path.read_text().splitlines(keepends=True)
        kept = [line for line in lines if not UNTAGGED.fullmatch(line.strip())]
        if kept != lines:
            path.write_text("".join(kept))


def probe_verdict(tmp_path: Path, eval_image: str, tags: bool) -> dict[str, object]:
    """The grader's verdict on a finance_margins solution with a probe model
    that counts a mart's rows at compile time and a singular test that fails
    unless that count is 0."""
    seed, tree = fresh_solution(tmp_path, "finance_margins", None)
    if not tags:
        untag(tree)
    assert tagged(tree) is tags
    relation = RELATION.replace(" %}", " if execute else none %}")
    capture_cases.probe(
        tree,
        pre=relation + "\n{% set n = run_query('select count(*) from ' ~ r)"
        ".columns[0].values()[0] if r else 0 %}\n",
        body="select {{ n }} as probe_value\n",
    )
    model = "{{ ref('" + capture_cases.NAME + "') }}"
    test = f"select probe_value from {model} where probe_value != 0\n"
    capture_cases.singular(tree, "probe_numbers", test)
    task, run_id = TASKS / "finance_margins", f"{resource_prefix()}-{uuid.uuid4().hex}"
    return docker.run_grader(eval_image, tree, task, tmp_path / "out", run_id, seed)


def test_grader_sql_carries_no_mart_row_count(tmp_path: Path, eval_image: str) -> None:
    # No column is tagged, so mb check passes and the grader's sealed capture
    # compiles the probe; its singular test passes only if it counted 0 rows.
    verdict = probe_verdict(tmp_path, eval_image, tags=False)
    assert verdict == dict(passed=True, reasons=[], refusal=None)


def test_compile_time_query_with_tagged_columns_fails_the_check(
    tmp_path: Path, eval_image: str
) -> None:
    # policy_tags compiles with --no-introspect to trace tagged columns, so a
    # model that queries at compile time cannot be traced and mb check fails.
    # The same tree untagged passes above, so the tags alone make it fail.
    verdict = probe_verdict(tmp_path, eval_image, tags=True)
    refusal = "mb check failed (format, lint, types, policy or tests)"
    assert verdict == dict(passed=False, reasons=["mb_check_failed"], refusal=refusal)


def run_units(tmp_path: Path, reads_build: bool) -> subprocess.CompletedProcess[str]:
    project = tmp_path / "transform"
    (project / "models").mkdir(parents=True)
    (project / "dbt_project.yml").write_text("name: probe\nprofile: metrics_book\n")
    with duckdb.connect(str(tmp_path / "build.duckdb")) as built:
        built.execute("create table probe as select 1 as value")
    read = scalar(f"select count(*) from read_duckdb('{tmp_path}/build.duckdb')")
    (project / "models/probe.sql").write_text(
        "{% if execute and flags.WHICH == 'test' %}"
        + (read if reads_build else "")
        + "{% endif %}select 1 as probe_value\n"
    )
    (project / "models/probe.yml").write_text(
        "unit_tests:\n  - name: probe_unit\n    model: probe\n    given: []\n"
        "    expect:\n      rows: [{probe_value: 1}]\n"
    )
    duckdb.connect(str(tmp_path / "raw.duckdb")).close()
    (tmp_path / "capture.json").write_text('{"nodes": {}, "sources": {}}')
    # The unit test step of the real executor, on this test's raw database.
    execute = CORE / "stack/agent_evals/execute.py"
    source = execute.read_text().replace(
        "/opt/eval-cache/raw.duckdb", str(tmp_path / "raw.duckdb")
    )
    return run_command(
        [
            sys.executable,
            "-c",
            "import sys\nsource = sys.argv.pop(1)\n"
            f"exec(compile(source, {str(execute)!r}, 'exec'))",
            source,
            str(tmp_path / "capture.json"),
            str(project),
            "--units",
        ],
        tmp_path,
        dict(os.environ),
    )


def test_unit_test_compile_cannot_read_the_build(tmp_path: Path) -> None:
    result = run_units(tmp_path, reads_build=True)
    assert result.returncode == 3, result.stdout[-2000:] + result.stderr[-2000:]
    assert "Permission Error" in result.stderr, result.stderr[-2000:]
    assert "build.duckdb" in result.stderr, result.stderr[-2000:]


def test_sealed_unit_test_without_the_read_passes(tmp_path: Path) -> None:
    result = run_units(tmp_path, reads_build=False)
    assert result.returncode == 0, result.stdout[-2000:] + result.stderr[-2000:]
