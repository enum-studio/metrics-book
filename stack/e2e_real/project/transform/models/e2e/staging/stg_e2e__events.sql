{{ config(materialized="view", event_time="happened_on") }}

select
    cast(
        event_id as {{ "int64" if target.type == "bigquery" else "bigint" }}
    ) as event_id,
    cast(shop as {{ dbt.type_string() }}) as shop,
    cast(happened_on as date) as happened_on,
    {{ utc_timestamp("happened_at") }} as happened_timestamp,
    {{ utc_timestamp("updated_at") }} as updated_timestamp,
    cast(amount as {{ amount_type() }}) as amount,
    cast(note as {{ dbt.type_string() }}) as note
from {{ source("e2e_events", "events") }}
