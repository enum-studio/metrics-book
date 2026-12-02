with
    targets as (select * from {{ ref("fct_planning_base__targets") }}),
    planned_days as (
        {{ date_spine_without_queries("day", "(select min(targets.period_start_date) from targets)", "(select max(targets.period_end_date) from targets)") }}
    ),
    shares as (
        select
            targets.*,
            planned_days.date_day as target_date,
            {{ dbt.datediff("targets.period_start_date", "targets.period_end_date", "day") }}
            + 1 as days_in_period,
            {{ planning_daily_share("targets.target_value", dbt.datediff("targets.period_start_date", "targets.period_end_date", "day") ~ " + 1") }}
            as day_target_value
        from targets
        inner join
            planned_days
            on planned_days.date_day
            between targets.period_start_date and targets.period_end_date
    ),
    daily_targets as (
        select
            target_sk,
            metric_name,
            series,
            target_date,
            dimension_name,
            dimension_value,
            record_id,
            cast(
                case
                    when target_date = period_end_date
                    then target_value - day_target_value * (days_in_period - 1)
                    else day_target_value
                end as {{ amount_type() }}
            ) as target_value
        from shares
    ),
    -- Precedence applies before dimensions: split records replace a source total.
    preferred_targets as (
        select daily_targets.*
        from daily_targets
        where
            record_id is not null
            or not exists (
                select 1
                from daily_targets as records
                where
                    records.metric_name = daily_targets.metric_name
                    and records.target_date = daily_targets.target_date
                    and records.record_id is not null
            )
    ),
    final as (
        select
            {{ dbt_utils.generate_surrogate_key(["metric_name", "series", "target_date", "dimension_name", "dimension_value"]) }}
            as daily_target_sk,
            target_sk,
            metric_name,
            series,
            target_date,
            dimension_name,
            dimension_value,
            record_id,
            case
                when dimension_name = 'country' then dimension_value
            end as shipping_country_code,
            case when dimension_name = 'channel' then dimension_value end as channel,
            target_value
        from preferred_targets
    )
select *
from final {{ order_by_date("target_date") }}
