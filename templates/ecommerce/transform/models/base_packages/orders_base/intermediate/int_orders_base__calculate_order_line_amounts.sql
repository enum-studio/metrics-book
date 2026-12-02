{%- set currency = amount_type() -%}
with
    order_lines as (select * from {{ ref("stg_orders_base__order_lines") }}),

    orders as (
        select
            order_id,
            customer_id,
            order_created_timestamp,
            order_created_date,
            sales_channel,
            shipping_country_code,
            is_cancelled_order
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a model.
        where not is_test_order
    ),

    order_lines_of_orders as (
        select
            order_lines.order_line_id,
            order_lines.order_id,
            orders.customer_id,
            order_lines.product_id,
            order_lines.variant_id,
            orders.order_created_timestamp,
            orders.order_created_date,
            orders.sales_channel,
            orders.shipping_country_code,
            orders.is_cancelled_order,
            order_lines.quantity,
            order_lines.vat_rate,
            order_lines.is_gift_card,
            order_lines.quantity
            * order_lines.list_unit_price_incl_vat_eur
            / (1 + order_lines.vat_rate) as gross_sales_excl_vat_eur,
            order_lines.quantity
            * order_lines.unit_price_incl_vat_eur
            / (1 + order_lines.vat_rate) as sales_at_sale_price_excl_vat_eur,
            (
                order_lines.quantity * order_lines.unit_price_incl_vat_eur
                - order_lines.discount_incl_vat_eur
            )
            / (1 + order_lines.vat_rate) as net_sales_excl_vat_eur
        from order_lines
        inner join orders on order_lines.order_id = orders.order_id
    ),

    -- The amounts are cast before they are subtracted, so they always add up: gross
    -- sales less markdowns is sales at the sale price, and that less promotional
    -- discounts is net sales.
    order_line_amounts as (
        select
            order_line_id,
            order_id,
            customer_id,
            product_id,
            variant_id,
            order_created_timestamp,
            order_created_date,
            sales_channel,
            shipping_country_code,
            is_cancelled_order,
            quantity,
            vat_rate,
            is_gift_card,
            cast(
                gross_sales_excl_vat_eur as {{ currency }}
            ) as gross_sales_excl_vat_eur,
            cast(
                sales_at_sale_price_excl_vat_eur as {{ currency }}
            ) as sales_at_sale_price_excl_vat_eur,
            cast(net_sales_excl_vat_eur as {{ currency }}) as net_sales_excl_vat_eur
        from order_lines_of_orders
    ),

    order_line_amounts_with_discounts as (
        select
            order_line_id,
            order_id,
            customer_id,
            product_id,
            variant_id,
            order_created_timestamp,
            order_created_date,
            sales_channel,
            shipping_country_code,
            is_cancelled_order,
            quantity,
            vat_rate,
            is_gift_card,
            gross_sales_excl_vat_eur,
            net_sales_excl_vat_eur,
            cast(
                gross_sales_excl_vat_eur - net_sales_excl_vat_eur as {{ currency }}
            ) as discounts_excl_vat_eur,
            cast(
                gross_sales_excl_vat_eur
                - sales_at_sale_price_excl_vat_eur as {{ currency }}
            ) as markdowns_excl_vat_eur,
            cast(
                sales_at_sale_price_excl_vat_eur
                - net_sales_excl_vat_eur as {{ currency }}
            ) as promotional_discounts_excl_vat_eur
        from order_line_amounts
    ),

    final as (select * from order_line_amounts_with_discounts)

select *
from final
