{%- set currency = amount_type() -%}
with
    returns as (select * from {{ ref("stg_orders_base__returns") }}),

    -- The order line mart leaves out test orders, so their returns drop out below.
    order_lines as (
        select
            order_line_id,
            product_id,
            variant_id,
            order_created_date,
            is_sold_item,
            quantity,
            gross_sales_excl_vat_eur
        from {{ ref("fct_orders_base__order_lines") }}
    ),

    refund_lines as (
        select * from {{ ref("int_orders_base__calculate_refund_line_amounts") }}
    ),

    -- A refund names order lines, never a return, so a line's return refunds are
    -- split over its returns that make a refund, by returned units.
    return_refunds as (
        select
            order_line_id,
            min(refund_created_timestamp) as refund_created_timestamp,
            sum(refund_excl_vat_eur) as refund_excl_vat_eur
        from refund_lines
        where refund_reason = 'return'
        group by 1
    ),

    -- Only a received return the customer chose a refund for is paid back.
    refunded_returns as (
        select
            return_id,
            order_line_id,
            sum(returned_quantity) over (
                partition by order_line_id
            ) as line_refunded_returned_quantity
        from returns
        where return_status = 'received' and return_resolution = 'refund'
    ),

    returns_with_order_lines as (
        select
            returns.return_id,
            returns.order_id,
            returns.order_line_id,
            order_lines.product_id,
            order_lines.variant_id,
            order_lines.order_created_date,
            order_lines.is_sold_item,
            returns.return_requested_timestamp,
            returns.return_requested_date,
            returns.return_received_timestamp,
            returns.return_reason,
            returns.return_status,
            returns.return_status = 'received' as is_returned_item,
            returns.return_resolution,
            returns.returned_quantity,
            cast(
                order_lines.gross_sales_excl_vat_eur
                * returns.returned_quantity
                / order_lines.quantity as {{ currency }}
            ) as returned_gross_sales_excl_vat_eur,
            cast(
                returns.return_shipping_cost_excl_vat_eur
                + returns.return_handling_cost_excl_vat_eur as {{ currency }}
            ) as return_costs_excl_vat_eur,
            cast(
                coalesce(
                    return_refunds.refund_excl_vat_eur
                    * returns.returned_quantity
                    / refunded_returns.line_refunded_returned_quantity,
                    0
                ) as {{ currency }}
            ) as refunded_excl_vat_eur,
            cast(
                {{
                    dbt.datediff(
                        "returns.return_received_timestamp",
                        "return_refunds.refund_created_timestamp",
                        "second",
                    )
                }} as {{ double_type() }}
            )
            / 86400 as time_to_refund_in_days
        from returns
        inner join order_lines on returns.order_line_id = order_lines.order_line_id
        left join refunded_returns on returns.return_id = refunded_returns.return_id
        left join
            return_refunds
            on refunded_returns.order_line_id = return_refunds.order_line_id
    ),

    final as (select * from returns_with_order_lines)

select *
from final {{ order_by_date("order_created_date") }}
