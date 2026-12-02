with

    -- Import CTEs
    complaints as (select * from {{ ref("stg_service_base__complaints") }}),

    -- Both times run from the moment the case was opened, so they compare. A
    -- time is null until its event has happened.
    complaints_with_handling_times as (
        select
            complaint_id,
            order_id,
            complaint_created_timestamp,
            complaint_created_date,
            complaint_category,
            contact_channel,
            complaint_first_responded_timestamp,
            complaint_resolved_timestamp,
            cast(
                {{
                    dbt.datediff(
                        "complaint_created_timestamp",
                        "complaint_first_responded_timestamp",
                        "second",
                    )
                }} as {{ double_type() }}
            )
            / 3600 as time_to_first_response_in_hours,
            cast(
                {{
                    dbt.datediff(
                        "complaint_created_timestamp",
                        "complaint_resolved_timestamp",
                        "second",
                    )
                }} as {{ double_type() }}
            )
            / 3600 as time_to_resolve_in_hours
        from complaints
    ),

    final as (select * from complaints_with_handling_times)

select *
from final {{ order_by_date("complaint_created_date") }}
