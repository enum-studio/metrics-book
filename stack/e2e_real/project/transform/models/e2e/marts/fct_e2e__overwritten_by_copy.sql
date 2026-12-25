{{
    config(
        materialized="incremental",
        incremental_strategy="insert_overwrite"
        if target.type == "bigquery"
        else "delete+insert",
        unique_key=none if target.type == "bigquery" else "happened_on",
        partition_by=e2e_by_day(copy_partitions=true),
    )
}}

{{ e2e_last_days() }}
