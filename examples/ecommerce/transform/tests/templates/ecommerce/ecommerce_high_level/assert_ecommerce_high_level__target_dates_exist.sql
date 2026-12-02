{{ config(tags=["template:ecommerce"]) }}

with
    -- Plan metrics read daily targets without joining the calendar, so an
    -- undated plan equals the sum of its dated buckets only while every day
    -- of every target period is a calendar day. Daily targets are exactly
    -- those days, and reading the periods keeps this test out of a build
    -- selected downstream of daily targets that leaves the calendar out.
    targets as (
        select target_sk, period_start_date, period_end_date
        from {{ ref("fct_planning_base__targets") }}
    ),

    dates as (select calendar_date from {{ ref("dim_ecommerce_high_level__dates") }}),

    covered as (
        select
            targets.target_sk,
            {{ dbt.datediff("targets.period_start_date", "targets.period_end_date", "day") }}
            + 1 as days_in_period,
            count(dates.calendar_date) as calendar_days
        from targets
        left join
            dates
            on dates.calendar_date
            between targets.period_start_date and targets.period_end_date
        group by 1, 2
    )

select target_sk, days_in_period, calendar_days
from covered
where calendar_days != days_in_period
