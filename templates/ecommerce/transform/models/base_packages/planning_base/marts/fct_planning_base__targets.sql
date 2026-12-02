with
    targets as (select * from {{ ref("stg_planning_base__budget") }}),
    final as (
        select
            target_sk,
            metric_name,
            series,
            month_start_date,
            coalesce(period_start_date, month_start_date) as period_start_date,
            coalesce(
                period_end_date,
                cast({{ dbt.last_day("month_start_date", "month") }} as date)
            ) as period_end_date,
            dimension_name,
            dimension_value,
            record_id,
            target_value
        from targets
    )
select *
from final {{ order_by_date("period_start_date") }}
