"""A model field's raw @sql cannot call a function that reads beyond its arguments.

The API's plan wall refuses such a call in every compiled plan, but anfra's
`show` reply holds no model field definitions, so the API cannot prove a plan
free of one before anfra runs it. `mb check` closes that at build time: the
semantic rules refuse the call, cast or bare session value in the field itself
(docs/security/threat_model.md, security review M1, 2026-12-06).

The deny list is the plan wall's own: `plan_wall.py` is generated from
`apps/api/src/semantic/masked-plan.ts`, and these tests fail when the two differ.
"""

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.output import codes
from metrics_book.semantic_rules.__main__ import main, run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.plan_wall import (
    READS_BEYOND_ARGUMENTS,
    READS_BEYOND_ARGUMENTS_FORMS,
)
from metrics_book.semantic_rules.raw_sql import SESSION_VALUES, refusals

from .semantic_rules_support import project_root

CHECKOUT = Path(__file__).resolve().parents[4]
SCRIPT = CHECKOUT / "apps/cli/scripts/sync_plan_wall.py"
TYPESCRIPT = CHECKOUT / "apps/api/src/semantic/masked-plan.ts"


def test_the_deny_list_is_the_plan_walls_own() -> None:
    """One list, two languages: the module is generated, never edited."""
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--check"],
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr


def test_the_generated_list_holds_what_the_typescript_holds() -> None:
    """Read the TypeScript here by its own pattern, not through the script."""
    text = TYPESCRIPT.read_text()
    block = re.search(
        r"export const READS_BEYOND_ARGUMENTS: \w+<string> = new Set\(\[(.*?)\]\)",
        text,
        re.S,
    )
    forms = re.search(r"READS_BEYOND_ARGUMENTS_FORMS =\s*/(.*?)/;", text, re.S)
    assert block and forms
    names = set(re.findall(r'^\s*"([^"]+)",', block[1], re.M))
    assert names == READS_BEYOND_ARGUMENTS
    assert len(names) > 90
    assert forms[1] == READS_BEYOND_ARGUMENTS_FORMS.pattern


def test_every_session_value_is_on_the_deny_list() -> None:
    """The bare values the check names are the ones the plan wall refuses."""
    assert SESSION_VALUES <= READS_BEYOND_ARGUMENTS


def fields(tmp_path: Path, body: str, *, owner: str = "model") -> Path:
    """A semantic root with one model whose `status` field has the given body."""
    semantic = project_root(tmp_path) / "semantic"
    semantic.mkdir(exist_ok=True)
    text = f"""Model orders {{
  table_name: 'marts.orders'
  dimension order_id {{ type: 'text' primary_key: true }}
  dimension status {{
    type: 'text'
    definition: @sql {body} ;;
  }}
}}
"""
    if owner == "dataset":
        text = f"""Dataset sales {{
  models: [orders]
  dimension status {{
    type: 'text'
    definition: @sql {body} ;;
  }}
}}
"""
        (semantic / "orders.aml").write_text(
            "Model orders {\n  table_name: 'marts.orders'\n"
            "  dimension order_id { type: 'text' primary_key: true }\n}\n"
        )
    (semantic / f"{owner}.aml").write_text(text)
    return semantic


def raw_sql_problems(root: Path) -> list[dict[str, object]]:
    return [
        {
            "code": problem.code,
            "field": problem.field,
            "value": problem.value,
            "line": problem.line,
        }
        for problem in run_rules(root)
        if problem.code == codes.SEMANTIC_RAW_SQL_READS_BEYOND_ARGUMENTS
    ]


REFUSED = [
    # The reported case: a setting read next to a field reference.
    ("current_setting('threads') || {{ #SOURCE.channel }}", "current_setting"),
    ("{{ #SOURCE.channel }} || getenv('HOME')", "getenv"),
    ("(SELECT 1)::text || nextval('s')::text", "nextval"),
    ("read_csv('/etc/passwd')", "read_csv"),
    ("pg_read_file('x')", "pg_read_file"),
    ("duckdb_settings()", "duckdb_settings"),
    ("to_regclass('t')::text", "to_regclass"),
    ("query_to_xml('select 1', true, true, '')::text", "query_to_xml"),
    ("table_to_xml('t', true, true, '')::text", "table_to_xml"),
    ("dblink('c', 'select 1')", "dblink"),
    ("crosstab('select 1')", "crosstab"),
    ("has_table_privilege('t', 'select')::text", "has_table_privilege"),
    ("set_config('a', 'b', false)", "set_config"),
    ("xpath('/a', x)", "xpath"),
    ("lo_import('/etc/passwd')::text", "lo_import"),
    ("version()", "version"),
    ("current_database()", "current_database"),
    # The name does not hide in a qualifier, a quote, a space or a comment.
    ("pg_catalog.current_setting('a')", "current_setting"),
    ("main.pg_catalog.current_setting('a')", "current_setting"),
    ("\"current_setting\"('a')", "current_setting"),
    ("\"CURRENT_SETTING\"('a')", "current_setting"),
    ("CURRENT_SETTING ('a')", "current_setting"),
    ("current_setting\n('a')", "current_setting"),
    ("current_setting/**/('a')", "current_setting"),
    ("current_setting/* a */ /* b */('a')", "current_setting"),
    ("current_setting -- x\n('a')", "current_setting"),
    # A comment or string that reads one way in one dialect and another in the other.
    ("/* /* */ current_setting('a') */ 'x'", "current_setting"),
    ("/* /* */ ' */ current_setting('a')", "current_setting"),
    ("'\\' || current_setting('a') || '\\'", "current_setting"),
    ("E'\\'' || current_setting('a')", "current_setting"),
    ("'--' || current_setting('a')", "current_setting"),
    ("'a' -- ' \n || current_setting('a')", "current_setting"),
    ("'--' -- ' \n || current_setting('a')", "current_setting"),
    ("$$ x $$ || current_setting('a')", "current_setting"),
    ("$t$ $$ $t$ || current_setting('a')", "current_setting"),
    # Inside any function, any cast, any expression.
    ("coalesce(upper(current_setting('a')), 'x')", "current_setting"),
    ("CASE WHEN 1 = 1 THEN current_setting('a') END", "current_setting"),
    # Bare session values and casts that read the catalog.
    ("current_user", "current_user"),
    ("session_user", "session_user"),
    ("current_role", "current_role"),
    ("current_catalog", "current_catalog"),
    ("current_schema", "current_schema"),
    ("system_user", "system_user"),
    ("user", "user"),
    ("USER || {{ #SOURCE.channel }}", "user"),
    ("'x' || current_schema()", "current_schema"),
    ("x::regclass", "cast to regclass"),
    ("x::pg_catalog.regclass", "cast to regclass"),
    ("x::regproc::text", "cast to regproc"),
    ('x::"regclass"', "cast to regclass"),
    ("CAST(x AS regclass)", "cast to regclass"),
    ("cast ( x as pg_catalog . regtype )", "cast to regtype"),
    ("TRY_CAST(x AS xml)", "cast to xml"),
    ("regclass 'pg_class'", "cast to regclass"),
    ("x::xml::text", "cast to xml"),
    # A U& quoted identifier decodes to a name the scan cannot read.
    (
        "U&\"!0063urrent_setting\" UESCAPE '!' ('server_version') || "
        "{{ #SOURCE.channel }}",
        "U& quoted identifier",
    ),
    ("U&\"\\0063urrent_setting\"('server_version')", "U& quoted identifier"),
    ('u&"abc"', "U& quoted identifier"),
    # A type called like a function, or written as a typed literal in any form.
    ("regrole('postgres')::text", "cast to regrole"),
    ("regnamespace('pg_catalog')::text", "cast to regnamespace"),
    ("regtype('int4')::text", "cast to regtype"),
    ("regclass('x')::text", "regclass"),
    ("REGPROCEDURE('x')::text", "cast to regprocedure"),
    ("pg_catalog.regrole('postgres')::text", "cast to regrole"),
    ("\"regrole\"('postgres')::text", "cast to regrole"),
    ("regclass /* c */ ('x')::text", "regclass"),
    ("xml('<a/>')::text", "xml"),
    ("pg_catalog.regclass 'pg_class'", "cast to regclass"),
    ("\"regclass\" 'pg_class'", "cast to regclass"),
    ("pg_catalog.\"regtype\" 'int4'", "cast to regtype"),
    ("TREAT('pg_class' AS regclass)", "cast to regclass"),
    ("treat ('pg_class' AS pg_catalog.regclass)", "cast to regclass"),
    ("x::pg_catalog.regrole", "cast to regrole"),
    ('x::pg_catalog."regrole"', "cast to regrole"),
    ('x::"pg_catalog"."regtype"[]', "cast to regtype"),
    # A typed literal whose string carries an E or U& prefix is still a literal.
    (
        "regclass E'pg_class'::oid || {{ #SOURCE.channel }}",
        "cast to regclass",
    ),
    ("regclass e'pg_class'", "cast to regclass"),
    ("regclass U&'pg_class'", "cast to regclass"),
    ("regclass u&'pg_class'", "cast to regclass"),
    ("pg_catalog.regrole E'postgres'", "cast to regrole"),
    ("xml E'<a/>'", "cast to xml"),
    ("regclass E'a\\'b'", "cast to regclass"),
    # Array types of reg and xml read the same way.
    ("'{pg_class}'::_regclass", "cast to _regclass"),
    ("_regclass '{pg_class}'", "cast to _regclass"),
    ("pg_catalog._regrole '{postgres}'", "cast to _regrole"),
    ("CAST('{pg_authid}' AS _regclass)", "cast to _regclass"),
    ("_regrole('{postgres}')", "cast to _regrole"),
    ("x::_xml", "cast to _xml"),
    ("_xml('{<a/>}')", "cast to _xml"),
    ("_regclass E'{pg_class}'", "cast to _regclass"),
    # As the wall: any type whose name starts with reg is refused.
    ("CAST({{ #SOURCE.channel }} AS region_label) IS NULL", "cast to region_label"),
]


@pytest.mark.parametrize(("body", "what"), REFUSED)
def test_a_field_that_reads_beyond_its_arguments_is_refused(
    tmp_path: Path, body: str, what: str
) -> None:
    problems = raw_sql_problems(fields(tmp_path, body))
    assert [problem["value"] for problem in problems].count(what) == 1, problems
    assert problems[0]["field"] == "orders.status"


def test_a_dimension_a_dataset_declares_is_refused_too(tmp_path: Path) -> None:
    problems = raw_sql_problems(
        fields(tmp_path, "current_setting('threads')", owner="dataset")
    )
    assert [problem["value"] for problem in problems] == ["current_setting"]
    assert problems[0]["field"] == "sales.status"


def test_the_refusal_names_the_rule_the_field_and_a_way_out(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = fields(tmp_path, "current_setting('threads') || {{ #SOURCE.channel }}")
    assert main([str(root / "orders.aml")]) == 1
    found = [
        json.loads(line)
        for line in capsys.readouterr().out.splitlines()
        if codes.SEMANTIC_RAW_SQL_READS_BEYOND_ARGUMENTS in line
    ]
    assert len(found) == 1
    refusal = found[0]
    assert refusal["code"] == "semantic.raw_sql_reads_beyond_arguments"
    assert refusal["field"] == "orders.status"
    assert refusal["value"] == "current_setting"
    assert "reads beyond its arguments" in refusal["rule"]
    assert "dbt model" in refusal["suggestion"]
    assert refusal["line"] == 6
    assert refusal["file"].endswith("model.aml")


ALLOWED = [
    "{{ #SOURCE.channel }}",
    "upper({{ #SOURCE.channel }})",
    "CASE WHEN {{ #SOURCE.channel }} = 'web' THEN 'Online' ELSE 'Store' END",
    "{{ #SOURCE.amount }}::decimal(18, 2)",
    "CAST({{ #SOURCE.amount }} AS decimal(18, 2))",
    "TRY_CAST({{ #SOURCE.created_at }} AS timestamp)",
    "{{ #SOURCE.created_at }}::date",
    "date_trunc('month', {{ #SOURCE.created_at }})",
    "coalesce({{ #SOURCE.region }}, 'unknown')",
    "regexp_replace({{ #SOURCE.channel }}, 'a', 'b')",
    "regr_slope({{ #SOURCE.amount }}, {{ #SOURCE.amount }})",
    # A U& string constant is data; only a U& quoted name is refused.
    "U&'d\\0061t\\+000061' || {{ #SOURCE.channel }}",
    "u & {{ #SOURCE.channel }}",
    "{{ #SOURCE.channel }} AS region",
    # Text is not code: the name sits in a string, a quoted name or a comment.
    "'current_setting(a)'",
    "'read_csv(''x'')'",
    "'user' || {{ #SOURCE.channel }}",
    "$$ current_setting('a') $$",
    "$t$ read_csv('a') $t$",
    "E'it\\'s current_setting(a)'",
    "{{ #SOURCE.channel }} /* current_setting('a') */",
    "{{ #SOURCE.channel }} -- current_setting('a')\n",
    # A column or a table alias that happens to share a name, not a bare value.
    "orders.user",
    "t.current_user",
    '"user"',
    '"current_schema"',
    "my_current_user",
    # A name on the list that no call or cast uses.
    "{{ #SOURCE.version }}",
    "version_label",
    "x AS version",
    "regions",
    "a + b",
    "-- nothing here\n{{ #SOURCE.channel }}",
]


@pytest.mark.parametrize("body", ALLOWED)
def test_a_field_that_reads_only_its_arguments_passes(
    tmp_path: Path, body: str
) -> None:
    assert raw_sql_problems(fields(tmp_path, body)) == []


def test_a_field_written_in_aql_is_not_raw_sql(tmp_path: Path) -> None:
    """Only @sql is read here: an @aql definition is typed and compiled by anfra,
    and the wall reads its plan."""
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "orders.aml").write_text(
        "Model orders {\n  table_name: 'marts.orders'\n"
        "  dimension order_id { type: 'text' primary_key: true }\n"
        "  dimension status {\n    type: 'text'\n"
        "    definition: @aql orders.order_id ;;\n  }\n}\n"
    )
    assert raw_sql_problems(semantic) == []


def test_a_metric_is_left_to_the_api(tmp_path: Path) -> None:
    """anfra shows a dataset's metric definitions, so the API reads them before
    the plan runs (and refuses a governed native on the list the same way)."""
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "orders.aml").write_text(
        "Model orders {\n  table_name: 'marts.orders'\n"
        "  dimension order_id { type: 'text' primary_key: true }\n}\n"
        "Dataset sales {\n  models: [orders]\n  metric n {\n"
        "    type: 'number'\n    definition: @sql current_setting('a') ;;\n  }\n}\n"
    )
    assert raw_sql_problems(semantic) == []


def test_one_refusal_for_each_call_in_a_field(tmp_path: Path) -> None:
    problems = raw_sql_problems(
        fields(tmp_path, "getenv('A') || getenv('B') || current_user")
    )
    assert [problem["value"] for problem in problems] == [
        "getenv",
        "getenv",
        "current_user",
    ]


def test_refusals_measure_where_the_call_sits() -> None:
    assert refusals("a || getenv('A')") == [("getenv", 5)]
    assert refusals("") == []


def test_every_name_on_the_deny_list_is_refused_as_a_call() -> None:
    missed = [
        name for name in sorted(READS_BEYOND_ARGUMENTS) if not refusals(f"{name}(1)")
    ]
    assert missed == []


@pytest.mark.parametrize(
    "name",
    [
        "read_csv_auto",
        "read_parquet",
        "parquet_scan",
        "iceberg_scan",
        "delta_scan",
        "sqlite_scan",
        "postgres_query",
        "http_get",
        "duckdb_tables",
        "pragma_database_list",
        "tpch_queries",
        "pg_ls_dir",
        "pg_stat_activity",
        "pg_sleep",
        "txid_current",
        "lo_export",
        "dblink_exec",
        "crosstab4",
        "brin_summarize_range",
        "pgstattuple",
        "bt_page_items",
        "xmlparse",
        "table_to_xml_and_xmlschema",
        "has_column_privilege",
    ],
)
def test_every_name_form_is_refused_as_a_call(name: str) -> None:
    assert [what for what, _ in refusals(f"{name}('x')")] == [name]


def test_the_ecommerce_template_still_passes() -> None:
    """None of its definitions calls a function on the deny list."""
    semantic = CHECKOUT / "templates/ecommerce/semantic"
    blocks = read_repo(semantic)
    assert [
        problem
        for problem in run_rules(semantic)
        if problem.code == codes.SEMANTIC_RAW_SQL_READS_BEYOND_ARGUMENTS
    ] == []
    assert sum(len(block.fields) for block in blocks) > 100
