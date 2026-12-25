{{ config(materialized="table") }}

{#- One row with a value of every type the lake holds, and one of nulls. BigQuery
    casts to no type with a size, such as numeric(10, 2). -#}
{%- set on_bigquery = target.type == "bigquery" -%}
{%- set values = [
    ("whole_number", "bigint", "int64", "9007199254740993"),
    ("fraction", "double", "float64", "0.1"),
    ("flag", "boolean", "bool", "true"),
    ("label", "varchar", "string", "'æ \"quoted\" ✓'"),
    ("day", "date", "date", "'2024-02-29'"),
    ("clock", "time", "time", "'23:59:59.123456'"),
    ("local_moment", "timestamp", "datetime", "'2024-02-29 23:59:59.123456'"),
    ("moment", "timestamptz", "timestamp", "'2024-02-29 23:59:59.123456+00'"),
    ("amount", "decimal(38, 9)", "numeric", "'-12345678901234567890.123456789'"),
    ("small_amount", "decimal(10, 2)", "numeric", "'-0.01'"),
] %}

select
    1 as row_number,
    {% for name, duckdb_type, bigquery_type, value in values -%}
        cast(
            {{ value }} as {{ bigquery_type if on_bigquery else duckdb_type }}
        ) as {{ name }},
    {% endfor %}
    {{ "from_hex('00ff10')" if on_bigquery else "from_hex('00ff10')" }} as raw_bytes,
    {{ "parse_json" if on_bigquery else "json" }} (
        '{"a": [1, 2.5, null], "b": "x"}'
    ) as document,
    {{ "['one', 'two']" }} as words
union all
select
    2 as row_number,
    {% for name, duckdb_type, bigquery_type, value in values -%}
        cast(null as {{ bigquery_type if on_bigquery else duckdb_type }}) as {{ name }},
    {% endfor %}
    cast(null as {{ "bytes" if on_bigquery else "blob" }}) as raw_bytes,
    cast(null as json) as document,
    {# BigQuery stores a null array as an empty one, so both have the empty one. #}
    {{ "cast([] as array<string>)" if on_bigquery else "cast([] as varchar[])" }}
    as words
