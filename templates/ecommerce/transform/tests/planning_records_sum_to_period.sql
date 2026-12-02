{{ config(tags=["template:ecommerce"]) }}

with
    records as (
        select *
        from {{ ref("fct_planning_base__targets") }}
        where record_id is not null
    ),
    days as (select * from {{ ref("fct_planning_base__daily_targets") }}),
    totals as (
        select record_id, sum(target_value) as target_value, count(*) as planned_days
        from days
        where record_id is not null
        group by 1
    ),
    final as (
        select records.record_id
        from records
        left join totals on records.record_id = totals.record_id
        where
            totals.record_id is null
            or records.target_value != totals.target_value
            or totals.planned_days
            != {{ dbt.datediff("records.period_start_date", "records.period_end_date", "day") }}
            + 1
    )
select *
from final
