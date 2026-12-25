{{
    config(
        materialized="incremental",
        incremental_strategy="microbatch",
        event_time="happened_on",
        begin=var("e2e_begin"),
        batch_size="day",
        lookback=3,
        partition_by=e2e_by_day(),
    )
}}

select event_id, shop, happened_on, happened_timestamp, updated_timestamp, amount, note
from {{ ref("stg_e2e__events") }}
