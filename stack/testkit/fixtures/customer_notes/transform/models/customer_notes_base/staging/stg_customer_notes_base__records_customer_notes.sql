{{ config(enabled=staging_adapters is defined and "stg_customers_base__customers" in staging_adapters()) }}
-- depends_on: {{ source("records", "customer_note") }}
{% if execute and adapter.get_relation(target.database, "raw_records", "customer_note") is not none %}
    select _record_id as customer_note_id, _entity_key as customer_id
    from {{ source("records", "customer_note") }}
{% else %}
    select
        cast(null as {{ dbt.type_string() }}) as customer_note_id,
        cast(null as {{ dbt.type_string() }}) as customer_id
    where false
{% endif %}
