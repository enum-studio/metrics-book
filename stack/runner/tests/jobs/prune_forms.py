def string_query(literal: str) -> dict[str, str]:
    return {
        "postgres": "select query_to_xml(" + literal + ", true, true, '')::text as v",
        "duckdb": "select * from query(" + literal + ")",
    }


NAME_FORMS: dict[str, str | dict[str, str]] = {
    "nested_comment": "select * from staging./* a /* b */ c */person_old",
    "literal_comment": "select '--' as m, x.* from staging./* c */person_old x",
    "unicode_identifier": 'select * from staging.U&"person\\005fold"',
    "unicode_schema": 'select * from U&"st\\0061ging".person_old',
    "concat": (
        "{% if execute %}{% set c = run_query('select count(*) from staging.' ~ "
        "'person_old') %}{% endif %} select 1 as id"
    ),
    "relation": (
        "{% if execute %}{% set c = run_query('select count(*) from ' ~ "
        "api.Relation.create(schema='staging', identifier='person_old')) "
        "%}{% endif %} select 1 as id"
    ),
    "search_path": (
        '{{ config(pre_hook="set search_path to staging") }} select * from person_old'
    ),
    "backticks": "select 1 as id -- `PERSON_OLD`",
    "split_quotes": 'select 1 as id -- pers"on_"old',
    "split_backticks": "select 1 as id -- pers`on_`old",
    "unicode_literal": "select 1 as id -- U&'unrelated'",
    "dollar_tail": string_query("$$select count(*) from staging.person_old$$"),
    "dollar_tag": string_query("$q$select count(*) from staging.person_old$q$"),
    "dollar_bare": {
        "postgres": "{{ config(pre_hook='set search_path to staging') }} "
        "select to_regclass($$person_old$$)::text as v",
        "duckdb": "{{ config(pre_hook='set search_path to staging') }} "
        "select * from query_table($$person_old$$)",
    },
    "dollar_schema_head": {
        "postgres": "select to_regclass($$raw_sample_ecommerce.orders$$)::text as v",
        "duckdb": "select * from query_table($$raw_sample_ecommerce.orders$$)",
    },
    "quote_tail_keyword": 'select * from staging."person_old"where 1 = 1',
    "quote_head_keyword": '{{ config(pre_hook="set search_path to staging") }} '
    'select*from"person_old"',
    "quote_alias": 'select x.* from staging."person_old"x',
    "quote_schema_head": 'select*from"raw_sample_ecommerce"."orders"',
    "e_newline_bare": {
        key: "{{ config(pre_hook='set search_path to staging') }} " + value
        for key, value in string_query(r"E'select count(*) from\nperson_old'").items()
    },
    "e_newline_schema": string_query(
        r"E'select count(*) from\nraw_sample_ecommerce.orders'"
    ),
    "jinja_newline_schema": (
        r'{% if execute %}{% set c = run_query("select count(*) '
        r'from\nraw_sample_ecommerce.orders") %}{% endif %} select 1 as id'
    ),
    "e_hex": string_query(r"E'select count(*) from staging.person\x5fold'"),
    "e_unicode_escape": string_query(
        r"E'select count(*) from staging.person\u005fold'"
    ),
    "compiled_only": "select * from staging.{{ 'person' ~ '_old' }}",
    "dollar_nonascii": string_query("$é$select count(*) from staging.person_old$é$"),
    "dollar_nonascii_schema": {
        "postgres": "select to_regclass($é$raw_sample_ecommerce.orders$é$)::text as v",
        "duckdb": "select * from query_table($é$raw_sample_ecommerce.orders$é$)",
    },
    "e_doubled_quote": string_query(
        r"E'select count(*) /*''*/ from staging.person\x5fold'"
    ),
    "e_continued_literal": string_query(
        "E''\n" + r"'select count(*) from staging.person\x5fold'"
    ),
    "jinja_comment_hook": (
        '{{ config(pre_hook="select count(*) from '
        'staging.person_{# c #}old") }} select 1 as id'
    ),
    "jinja_comment_statement": (
        "{% if execute %}{% call statement('counted', fetch_result=True) %}"
        "select count(*) from staging.person_{# c #}old"
        "{% endcall %}{% endif %} select 1 as id"
    ),
    "space_dot": "select * from staging . person_old",
    "newline_dot": "select * from staging\n.person_old",
    "quoted_dot": 'select * from "staging" . "person_old"',
    "comment_dot": "select * from staging./* c */person_old",
    "schema_word": "select 1 as id -- RAW_SAMPLE_ECOMMERCE",
    "large_whitespace": "select 1 as id -- " + " " * 200_000 + "PERSON_OLD",
}


SCHEMA_FORMS = {
    "dollar_schema_head",
    "dollar_nonascii_schema",
    "quote_schema_head",
    "e_newline_schema",
    "jinja_newline_schema",
    "schema_word",
}


def form_text(form: str, dialect: str) -> str:
    value = NAME_FORMS[form]
    text = value[dialect] if isinstance(value, dict) else value
    # DuckDB lacks these escapes; their text still belongs to a live node.
    if dialect == "duckdb" and form in {
        "unicode_identifier",
        "unicode_schema",
        "e_unicode_escape",
    }:
        return "select 1 as id -- " + text
    return text


def form_reason(form: str) -> str:
    if form.startswith(("unicode_", "e_")):
        return "prune_unicode_identifier"
    return "prune_current_sql"
