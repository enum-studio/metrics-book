{{
    config(
        materialized="incremental",
        incremental_strategy="merge",
        unique_key="event_id",
        partition_by=e2e_by_day(),
        partition_expiration_days=400,
    )
}}

{{ e2e_changed_events() }}
