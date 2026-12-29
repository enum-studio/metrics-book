{#
    A pre-hook: DuckDB's JSON profile of the statement that builds a model, at
    MB_RUN_PROFILES_DIR/<unique_id>.json, for the runner to record with the
    model's run step (docs/decisions/runner.md).

    DuckDB writes the file again for each later statement on the connection
    that reads data. A mart's create table as is the last one, so its file holds
    the build. A table in the build file has one on its first build: after a
    later one dbt-duckdb 1.12 lists the old table's indexes, and the runner
    leaves out a profile that is not of a new table or an insert. With
    persist_docs on it describes the table last, so there is none. An external
    model's row count and copy to Parquet come after its create table as, so it
    is not profiled, and the runner records its execution time only.

    Nothing is profiled where the runner has not set MB_RUN_PROFILES_DIR: a dev
    build or a parse is no run to record a profile with.
#}
{% macro start_profiling() -%}
    {%- set profiles_dir = env_var("MB_RUN_PROFILES_DIR", "") -%}
    {%- if target.type == "duckdb"
        and profiles_dir
        and config.get("materialized") == "table" -%}
        {%- set path = profiles_dir ~ "/" ~ model.unique_id ~ ".json" -%}
        {%- set quoted_path = "'" ~ path | replace("'", "''") ~ "'" -%}
        pragma enable_profiling = 'json'
        ;
        pragma profiling_output = {{ quoted_path }}
        ;
    {%- endif -%}
{%- endmacro %}
