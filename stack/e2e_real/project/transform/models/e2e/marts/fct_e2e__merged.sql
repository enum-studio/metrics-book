{{
    config(
        materialized="incremental",
        incremental_strategy="merge",
        unique_key="event_id",
        partition_by=e2e_by_day(),
        cluster_by=["shop"] if target.type == "bigquery" else none,
    )
}}

{{ e2e_changed_events() }}
