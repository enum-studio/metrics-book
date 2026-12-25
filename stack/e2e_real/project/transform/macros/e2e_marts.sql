{# A partition for each day on BigQuery. The lake of a duckdb project needs none. #}
{% macro e2e_by_day(copy_partitions=false) -%}
    {%- set by_day = {
        "field": "happened_on",
        "data_type": "date",
        "granularity": "day",
        "copy_partitions": copy_partitions,
    } -%}
    {{ return(by_day if target.type == "bigquery" else none) }}
{%- endmacro %}

{# The events that are new or changed since the mart was last built. #}
{% macro e2e_changed_events() -%}
    select
        event_id, shop, happened_on, happened_timestamp, updated_timestamp, amount, note
    from {{ ref("stg_e2e__events") }}
    {% if is_incremental() %}
        where updated_timestamp > (select max(updated_timestamp) from {{ this }})
    {% endif %}
{%- endmacro %}

{# The days from the third last one the mart has: each is replaced as a whole. #}
{% macro e2e_last_days() -%}
    select
        event_id, shop, happened_on, happened_timestamp, updated_timestamp, amount, note
    from {{ ref("stg_e2e__events") }}
    {% if is_incremental() %}
        where
            happened_on >= (
                select cast({{ dbt.dateadd("day", -3, "max(happened_on)") }} as date)
                from {{ this }}
            )
    {% endif %}
{%- endmacro %}

{# A post-hook: deletes the mart's oldest day, whose date stands in the statement, so
   that BigQuery drops the partition and reads no row. #}
{% macro e2e_delete_oldest_day() -%}
    {%- if execute -%}
        {%- set oldest = run_query("select min(happened_on) from " ~ this) -%}
        delete from {{ this }}
        where happened_on = date '{{ oldest.columns[0].values()[0] }}'
    {%- endif -%}
{%- endmacro %}

{# A post-hook: dbt's own grant, to the account that builds. The account is asked for as
   the hook runs: a `grants` config would put its address, which is part of the key, in
   the manifest, and the runner keeps no manifest that holds a secret. #}
{% macro e2e_grant_to_itself() -%}
    {%- if execute and target.type == "bigquery" -%}
        {%- set account = run_query("select session_user()").columns[0].values()[0] -%}
        {%- do apply_grants(
            this.incorporate(type="table"),
            {"roles/bigquery.dataViewer": ["serviceAccount:" ~ account]},
            should_revoke=false,
        ) -%}
    {%- endif -%}
{%- endmacro %}
