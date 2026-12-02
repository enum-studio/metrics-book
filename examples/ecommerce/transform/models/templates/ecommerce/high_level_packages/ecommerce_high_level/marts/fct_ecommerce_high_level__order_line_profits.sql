{%- set currency = amount_type() -%}
with
    -- The order line's own columns, its category and its unit cost, from one model.
    order_lines as (
        select * from {{ ref("int_ecommerce_high_level__find_order_line_unit_costs") }}
    ),

    expected_return_rates as (
        select
            product_category,
            shipping_country_code,
            month_start_date,
            expected_return_rate
        from {{ ref("int_ecommerce_high_level__calculate_expected_return_rates") }}
    ),

    dates as (
        select calendar_date
        from {{ ref("dim_ecommerce_high_level__dates") }}
        where is_within_order_history
    ),

    -- The last order day, not today, so a build on the same data gives the same
    -- numbers.
    last_date as (select max(calendar_date) as data_end_date from dates),

    order_lines_with_rates as (
        select
            order_lines.order_line_id,
            order_lines.order_id,
            order_lines.customer_id,
            order_lines.customer_type,
            order_lines.is_first_order,
            order_lines.product_id,
            order_lines.variant_id,
            order_lines.order_created_date,
            -- Returns may still come for an order placed in the 60 days up to and
            -- including the last day.
            {{ dbt.datediff("order_lines.order_created_date", "last_date.data_end_date", "day") }}
            < 60 as is_return_window_open,
            order_lines.is_cancelled_order,
            order_lines.is_sold_item,
            order_lines.product_category,
            order_lines.net_sales_excl_vat_eur,
            order_lines.refunds_excl_vat_eur,
            order_lines.quantity,
            order_lines.unsent_quantity,
            order_lines.returned_quantity,
            order_lines.unit_cost_excl_vat_eur,
            expected_return_rates.expected_return_rate
        from order_lines
        cross join last_date
        left join
            expected_return_rates
            on order_lines.product_category = expected_return_rates.product_category
            and order_lines.shipping_country_code
            = expected_return_rates.shipping_country_code
            and cast(
                {{ dbt.date_trunc("month", "order_lines.order_created_date") }} as date
            )
            = expected_return_rates.month_start_date
    ),

    order_line_profits as (
        select
            order_line_id,
            order_id,
            customer_id,
            customer_type,
            is_first_order,
            product_id,
            variant_id,
            order_created_date,
            is_return_window_open,
            is_cancelled_order,
            is_sold_item,
            product_category,
            net_sales_excl_vat_eur,
            refunds_excl_vat_eur,
            unit_cost_excl_vat_eur,
            unit_cost_excl_vat_eur is not null as has_cost_recorded,
            -- Only the units the customer kept were bought in for good.
            cast(
                unit_cost_excl_vat_eur
                * (quantity - unsent_quantity - returned_quantity) as {{ currency }}
            ) as cost_of_goods_sold_excl_vat_eur,
            expected_return_rate,
            /* Once the window has closed, every return has come and gone: nothing
            more is expected back and the goods sold are the goods kept. While it
            is open, a line already refunded has less left to expect back. */
            cast(
                case
                    when is_return_window_open
                    then
                        (net_sales_excl_vat_eur - refunds_excl_vat_eur)
                        * expected_return_rate
                    else 0
                end as {{ currency }}
            ) as expected_returns_excl_vat_eur,
            cast(
                unit_cost_excl_vat_eur
                * (quantity - unsent_quantity - returned_quantity)
                * case
                    when is_return_window_open then 1 - expected_return_rate else 1
                end as {{ currency }}
            ) as expected_cost_of_goods_kept_excl_vat_eur
        from order_lines_with_rates
    ),

    -- The goods coming back go on the shelf again, so a return loses its sales
    -- less their cost. A closed window expects none, with or without a unit cost.
    order_line_profits_with_return_losses as (
        select
            *,
            cast(
                case
                    when is_return_window_open
                    then
                        expected_returns_excl_vat_eur - (
                            cost_of_goods_sold_excl_vat_eur
                            - expected_cost_of_goods_kept_excl_vat_eur
                        )
                    else 0
                end as {{ currency }}
            ) as expected_return_losses_excl_vat_eur
        from order_line_profits
    ),

    final as (select * from order_line_profits_with_return_losses)

select *
from final {{ order_by_date("order_created_date") }}
