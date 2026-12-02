{%- set currency = amount_type() -%}
with
    -- The model leaves out the lines of test orders and carries the order's own
    -- columns, so no test order reaches the mart.
    order_line_amounts as (
        select * from {{ ref("int_orders_base__calculate_order_line_amounts") }}
    ),

    refunds_and_returns as (
        select *
        from {{ ref("int_orders_base__calculate_order_line_refunds_and_returns") }}
    ),

    -- The orders mart decides who is a new customer, so every line agrees with it.
    orders as (
        select order_id, customer_type from {{ ref("fct_orders_base__orders") }}
    ),

    order_lines_with_refunds_and_returns as (
        select
            order_line_amounts.order_line_id,
            order_line_amounts.order_id,
            order_line_amounts.customer_id,
            orders.customer_type,
            order_line_amounts.product_id,
            order_line_amounts.variant_id,
            order_line_amounts.order_created_timestamp,
            order_line_amounts.order_created_date,
            order_line_amounts.sales_channel,
            order_line_amounts.shipping_country_code,
            order_line_amounts.is_cancelled_order,
            order_line_amounts.is_gift_card,
            -- A gift card is a way to pay later, not a sale.
            not order_line_amounts.is_gift_card
            and not order_line_amounts.is_cancelled_order as is_sold_item,
            order_line_amounts.quantity,
            order_line_amounts.vat_rate,
            order_line_amounts.gross_sales_excl_vat_eur,
            order_line_amounts.discounts_excl_vat_eur,
            order_line_amounts.markdowns_excl_vat_eur,
            order_line_amounts.promotional_discounts_excl_vat_eur,
            order_line_amounts.net_sales_excl_vat_eur,
            coalesce(refunds_and_returns.refunded_quantity, 0) as refunded_quantity,
            coalesce(refunds_and_returns.unsent_quantity, 0) as unsent_quantity,
            coalesce(refunds_and_returns.returned_quantity, 0) as returned_quantity,
            -- A computed money column: the coalesce with 0 changes the type, so it
            -- is cast back to the contract's decimal(18, 4).
            cast(
                coalesce(refunds_and_returns.refunds_excl_vat_eur, 0) as {{ currency }}
            ) as refunds_excl_vat_eur
        from order_line_amounts
        left join orders on order_line_amounts.order_id = orders.order_id
        left join
            refunds_and_returns
            on order_line_amounts.order_line_id = refunds_and_returns.order_line_id
    ),

    order_lines_with_returned_sales as (
        select
            *,
            -- A code may still apply to a full-price item; only a sale price takes
            -- it off full price.
            is_sold_item and markdowns_excl_vat_eur = 0 as is_full_price_item,
            cast(
                gross_sales_excl_vat_eur
                * returned_quantity
                / quantity as {{ currency }}
            ) as returned_gross_sales_excl_vat_eur
        from order_lines_with_refunds_and_returns
    ),

    final as (select * from order_lines_with_returned_sales)

select *
from final {{ order_by_date("order_created_date") }}
