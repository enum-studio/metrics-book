{{ config(tags=["template:ecommerce"]) }}

with
    records as (
        select *
        from {{ ref("fct_planning_base__targets") }}
        where record_id is not null
    ),
    days as (select * from {{ ref("fct_planning_base__daily_targets") }}),
    final as (
        select days.daily_target_sk
        from days
        inner join
            records
            on days.metric_name = records.metric_name
            and days.target_date
            between records.period_start_date and records.period_end_date
        where days.record_id is null
    )
select *
from final
