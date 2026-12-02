{%- set currency = amount_type() -%}
with
    -- A row per customer and month, from the first order's to the last with orders.
    customer_months as (
        select
            customer_id,
            month_start_date,
            cast(
                {{ dbt.date_trunc("month", "customer_first_order_date") }} as date
            ) as cohort_month_start_date,
            months_since_first_order,
            has_order_in_month
        from {{ ref("fct_orders_base__customer_months") }}
    ),

    order_gross_profits as (
        select
            customer_id,
            order_created_date,
            net_sales_excl_vat_eur,
            gross_profit_excl_vat_eur
        from {{ ref("int_ecommerce_high_level__calculate_order_profits") }}
        where customer_id is not null
    ),

    dates as (
        select calendar_date
        from {{ ref("dim_ecommerce_high_level__dates") }}
        where is_within_order_history
    ),

    last_date as (select max(calendar_date) as data_end_date from dates),

    customer_month_amounts as (
        select
            customer_id,
            cast(
                {{ dbt.date_trunc("month", "order_created_date") }} as date
            ) as month_start_date,
            sum(net_sales_excl_vat_eur) as net_sales_excl_vat_eur,
            sum(gross_profit_excl_vat_eur) as gross_profit_excl_vat_eur
        from order_gross_profits
        group by 1, 2
    ),

    -- A month in which no customer of the cohort bought anything sold nothing.
    cohort_months as (
        select
            customer_months.cohort_month_start_date,
            customer_months.months_since_first_order,
            customer_months.month_start_date,
            count(*) as number_of_cohort_customers,
            count(
                case when customer_months.has_order_in_month then 1 end
            ) as number_of_ordering_customers,
            coalesce(
                sum(customer_month_amounts.net_sales_excl_vat_eur), 0
            ) as net_sales_excl_vat_eur,
            coalesce(
                sum(customer_month_amounts.gross_profit_excl_vat_eur), 0
            ) as gross_profit_excl_vat_eur
        from customer_months
        left join
            customer_month_amounts
            on customer_months.customer_id = customer_month_amounts.customer_id
            and customer_months.month_start_date
            = customer_month_amounts.month_start_date
        group by 1, 2, 3
    ),

    cohort_months_with_running_totals as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["cohort_months.cohort_month_start_date", "cohort_months.months_since_first_order"]
                )
            }}
            as cohort_month_sk,
            cohort_months.cohort_month_start_date,
            cohort_months.months_since_first_order,
            cohort_months.number_of_cohort_customers,
            cohort_months.number_of_ordering_customers,
            cast(
                cohort_months.net_sales_excl_vat_eur as {{ currency }}
            ) as net_sales_excl_vat_eur,
            cast(
                sum(cohort_months.gross_profit_excl_vat_eur) over (
                    partition by cohort_months.cohort_month_start_date
                    order by cohort_months.months_since_first_order
                    rows between unbounded preceding and current row
                ) as {{ double_type() }}
            )
            / cohort_months.number_of_cohort_customers
            as cumulative_gross_profit_per_customer_excl_vat_eur,
            -- The month still running has not been reached in full.
            cast({{ dbt.last_day("cohort_months.month_start_date", "month") }} as date)
            <= last_date.data_end_date as has_finished_month
        from cohort_months
        cross join last_date
    ),

    final as (select * from cohort_months_with_running_totals)

select *
from final {{ order_by_date("cohort_month_start_date") }}
