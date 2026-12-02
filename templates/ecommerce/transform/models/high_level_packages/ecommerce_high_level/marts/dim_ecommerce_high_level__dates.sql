with
    orders as (select order_created_date from {{ ref("fct_orders_base__orders") }}),
    targets as (
        select period_start_date, period_end_date
        from {{ ref("fct_planning_base__targets") }}
    ),
    bounds as (
        select order_created_date as calendar_date
        from orders
        union all
        select period_start_date as calendar_date
        from targets
        union all
        select period_end_date as calendar_date
        from targets
    ),
    -- Future plan days must be queryable before the first actual arrives.
    planned_days as (
        {{ date_spine_without_queries("day", "(select min(bounds.calendar_date) from bounds)", "(select max(bounds.calendar_date) from bounds)") }}
    ),
    final as (
        select
            date_day as calendar_date,
            case
                when
                    date_day
                    between (select min(orders.order_created_date) from orders) and (
                        select max(orders.order_created_date) from orders
                    )
                then true
                else false
            end as is_within_order_history
        from planned_days
    )
select *
from final
