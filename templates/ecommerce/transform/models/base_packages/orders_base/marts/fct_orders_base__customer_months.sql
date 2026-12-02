with
    first_orders as (select * from {{ ref("int_orders_base__find_first_orders") }}),

    orders as (
        select customer_id, order_created_date, is_cancelled_order
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a mart.
        where not is_test_order
    ),

    first_order_months as (
        select
            customer_id,
            customer_first_order_date,
            cast(
                {{ dbt.date_trunc("month", "customer_first_order_date") }} as date
            ) as customer_first_order_month_start_date
        from first_orders
    ),

    first_month as (
        select
            cast(
                {{ dbt.date_trunc("month", "min(customer_first_order_date)") }} as date
            ) as first_month_start_date
        from first_orders
    ),

    last_month as (
        select
            cast(
                {{ dbt.date_trunc("month", "max(order_created_date)") }} as date
            ) as last_month_start_date
        from orders
    ),

    -- Every month from the first first order to the last month with an order,
    -- even a month in which nobody ordered.
    month_spine as (
        {{
            date_spine_without_queries(
                "month",
                "(select first_month.first_month_start_date from first_month)",
                "(select last_month.last_month_start_date from last_month)",
            )
        }}
    ),

    customer_months as (
        select
            first_order_months.customer_id,
            month_spine.date_month as month_start_date,
            first_order_months.customer_first_order_date,
            first_order_months.customer_first_order_month_start_date
        from first_order_months
        inner join
            month_spine
            on first_order_months.customer_first_order_month_start_date
            <= month_spine.date_month
    ),

    last_order_dates_per_customer_month as (
        select
            customer_id,
            cast(
                {{ dbt.date_trunc("month", "order_created_date") }} as date
            ) as month_start_date,
            max(order_created_date) as last_order_date_in_month
        from orders
        where not is_cancelled_order
        group by 1, 2
    ),

    customer_months_with_orders as (
        select
            customer_months.customer_id,
            customer_months.month_start_date,
            customer_months.customer_first_order_date,
            customer_months.customer_first_order_month_start_date,
            last_order_dates_per_customer_month.customer_id
            is not null as has_order_in_month,
            -- The latest order up to the end of the month, from this month or an
            -- earlier one.
            max(last_order_dates_per_customer_month.last_order_date_in_month) over (
                partition by customer_months.customer_id
                order by customer_months.month_start_date
            ) as last_order_date
        from customer_months
        left join
            last_order_dates_per_customer_month
            on customer_months.customer_id
            = last_order_dates_per_customer_month.customer_id
            and customer_months.month_start_date
            = last_order_dates_per_customer_month.month_start_date
    ),

    customer_months_with_flags as (
        select
            {{ dbt_utils.generate_surrogate_key(["customer_id", "month_start_date"]) }}
            as customer_month_sk,
            customer_id,
            month_start_date,
            customer_first_order_date,
            cast(
                {{
                    dbt.datediff(
                        "customer_first_order_month_start_date",
                        "month_start_date",
                        "month",
                    )
                }} as bigint
            ) as months_since_first_order,
            has_order_in_month,
            -- Recent means an order in the 365 days up to the month's last day.
            {{
                dbt.datediff(
                    "last_order_date",
                    dbt.last_day("month_start_date", "month"),
                    "day",
                )
            }} < 365 as is_active_customer
        from customer_months_with_orders
    ),

    final as (select * from customer_months_with_flags)

select *
from final {{ order_by_date("month_start_date") }}
