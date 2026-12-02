{{ config(tags=["template:ecommerce"]) }}

with
    records as (
        select *
        from {{ ref("fct_planning_base__targets") }}
        where record_id is not null and dimension_name is not null
    ),
    days as (select * from {{ ref("fct_planning_base__daily_targets") }}),
    members as (
        select
            record_id,
            case
                when dimension_name = 'country'
                then shipping_country_code
                when dimension_name = 'channel'
                then channel
            end as dimension_value,
            sum(target_value) as target_value
        from days
        where record_id is not null
        group by 1, 2
    ),
    totals as (
        select
            records.metric_name,
            records.series,
            records.period_start_date,
            records.period_end_date,
            records.dimension_name,
            sum(records.target_value) as expected_value,
            sum(members.target_value) as member_value,
            count(*) as expected_members,
            count(members.record_id) as planned_members
        from records
        left join
            members
            on records.record_id = members.record_id
            and records.dimension_value = members.dimension_value
        group by 1, 2, 3, 4, 5
    ),
    final as (
        select *
        from totals
        where expected_value != member_value or expected_members != planned_members
    )
select *
from final
