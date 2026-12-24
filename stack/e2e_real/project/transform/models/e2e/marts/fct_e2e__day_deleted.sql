{{
    config(
        materialized="incremental",
        incremental_strategy="merge",
        unique_key="event_id",
        partition_by=e2e_by_day(),
        post_hook="{{ e2e_delete_oldest_day() }}",
    )
}}

{{ e2e_changed_events() }}
