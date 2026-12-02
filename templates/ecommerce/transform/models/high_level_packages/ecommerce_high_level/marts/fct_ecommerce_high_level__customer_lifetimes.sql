{%- set currency = amount_type() -%}
with
    -- A lifetime counts the orders that went ahead of a known customer.
    orders as (
        select
            order_id,
            customer_id,
            order_created_date,
            customer_first_order_date,
            is_first_order,
            channel
        from {{ ref("fct_orders_base__orders") }}
        where customer_id is not null and not is_cancelled_order
    ),

    first_order_lines as (
        select order_id, product_category, net_sales_excl_vat_eur, refunds_excl_vat_eur
        from {{ ref("fct_ecommerce_high_level__order_line_profits") }}
        where is_sold_item and is_first_order
    ),

    order_gross_profits as (
        select order_id, net_sales_excl_vat_eur, gross_profit_excl_vat_eur
        from {{ ref("int_ecommerce_high_level__calculate_order_profits") }}
    ),

    dates as (
        select calendar_date
        from {{ ref("dim_ecommerce_high_level__dates") }}
        where is_within_order_history
    ),

    /* The last order day, not today, so a build on the same data gives the same
    numbers. A day N days before it is within N days. */
    last_dates as (
        select
            cast(
                {{ dbt.dateadd("day", -90, "max(calendar_date)") }} as date
            ) as date_90_days_before_end,
            cast(
                {{ dbt.dateadd("day", -180, "max(calendar_date)") }} as date
            ) as date_180_days_before_end,
            cast(
                {{ dbt.dateadd("day", -365, "max(calendar_date)") }} as date
            ) as date_365_days_before_end
        from dates
    ),

    -- A tie on net sales goes to the first category by name, the same every build.
    first_order_categories as (
        select
            order_id,
            product_category,
            row_number() over (
                partition by order_id
                order by
                    sum(net_sales_excl_vat_eur - refunds_excl_vat_eur) desc,
                    product_category
            ) as category_rank
        from first_order_lines
        group by 1, 2
    ),

    -- An order with no sold item, such as a gift card alone, has no sales.
    orders_with_amounts as (
        select
            orders.customer_id,
            orders.order_created_date,
            orders.is_first_order,
            orders.channel,
            first_order_categories.product_category as first_order_product_category,
            coalesce(
                order_gross_profits.net_sales_excl_vat_eur, 0
            ) as net_sales_excl_vat_eur,
            coalesce(
                order_gross_profits.gross_profit_excl_vat_eur, 0
            ) as gross_profit_excl_vat_eur,
            {{
                dbt.datediff(
                    "orders.customer_first_order_date",
                    "orders.order_created_date",
                    "day",
                )
            }} as days_after_first_order
        from orders
        left join order_gross_profits on orders.order_id = order_gross_profits.order_id
        left join
            first_order_categories
            on orders.order_id = first_order_categories.order_id
            and first_order_categories.category_rank = 1
    ),

    -- Within N days of the first order includes day N. The first order is always
    -- inside both windows, so no window sum is empty.
    customers as (
        select
            customer_id,
            min(order_created_date) as customer_first_order_date,
            min(
                case when not is_first_order then order_created_date end
            ) as customer_second_order_date,
            max(order_created_date) as last_order_date,
            max(case when is_first_order then channel end) as acquisition_channel,
            max(first_order_product_category) as first_order_main_product_category,
            count(*) as number_of_orders,
            count(
                case when days_after_first_order <= 90 then 1 end
            ) as number_of_orders_within_90_days,
            count(
                case when days_after_first_order <= 365 then 1 end
            ) as number_of_orders_within_365_days,
            cast(
                sum(
                    case
                        when days_after_first_order <= 90 then net_sales_excl_vat_eur
                    end
                ) as {{ currency }}
            ) as net_sales_within_90_days_excl_vat_eur,
            cast(
                sum(
                    case
                        when days_after_first_order <= 365 then net_sales_excl_vat_eur
                    end
                ) as {{ currency }}
            ) as net_sales_within_365_days_excl_vat_eur,
            cast(
                sum(
                    case
                        when days_after_first_order <= 90 then gross_profit_excl_vat_eur
                    end
                ) as {{ currency }}
            ) as gross_profit_within_90_days_excl_vat_eur,
            cast(
                sum(
                    case
                        when days_after_first_order <= 365
                        then gross_profit_excl_vat_eur
                    end
                ) as {{ currency }}
            ) as gross_profit_within_365_days_excl_vat_eur,
            cast(
                sum(net_sales_excl_vat_eur) as {{ currency }}
            ) as lifetime_net_sales_excl_vat_eur
        from orders_with_amounts
        group by 1
    ),

    /* Recency and value score by tertile of identified customers; cume_dist gives
    ties the same share, so they share a score. Frequency is fixed bands: most
    customers order once, and a tertile cannot split them. */
    customers_with_scores as (
        select
            customers.*,
            cast(
                {{
                    dbt.datediff(
                        "customers.customer_first_order_date",
                        "customers.customer_second_order_date",
                        "day",
                    )
                }} as bigint
            ) as days_to_second_order,
            customers.customer_first_order_date
            <= last_dates.date_90_days_before_end as has_finished_90_days,
            customers.customer_first_order_date
            <= last_dates.date_365_days_before_end as has_finished_365_days,
            cast(
                ceil(
                    3 * cume_dist() over (order by customers.last_order_date)
                ) as bigint
            ) as rfm_recency_score,
            cast(least(customers.number_of_orders, 3) as bigint) as rfm_frequency_score,
            cast(
                ceil(
                    3 * cume_dist() over (
                        order by customers.lifetime_net_sales_excl_vat_eur
                    )
                ) as bigint
            ) as rfm_value_score,
            -- The first stage that holds.
            case
                when
                    customers.customer_first_order_date
                    >= last_dates.date_90_days_before_end
                then 'new'
                when customers.last_order_date >= last_dates.date_180_days_before_end
                then 'active'
                when customers.last_order_date >= last_dates.date_365_days_before_end
                then 'at_risk'
                else 'lapsed'
            end as lifecycle_stage
        from customers
        cross join last_dates
    ),

    customer_lifetimes as (
        select
            *,
            case
                when rfm_recency_score = 3 and rfm_frequency_score = 3
                then 'champions'
                when rfm_recency_score = 2 and rfm_frequency_score = 3
                then 'loyal'
                when rfm_recency_score = 3 and rfm_frequency_score = 2
                then 'potential_loyal'
                when rfm_recency_score = 3 and rfm_frequency_score = 1
                then 'recent'
                when rfm_recency_score = 2 and rfm_frequency_score in (1, 2)
                then 'needs_attention'
                when rfm_recency_score = 1 and rfm_frequency_score in (2, 3)
                then 'at_risk'
                when rfm_recency_score = 1 and rfm_frequency_score = 1
                then 'inactive'
            end as rfm_segment
        from customers_with_scores
    ),

    final as (select * from customer_lifetimes)

select *
from final {{ order_by_date("customer_first_order_date") }}
