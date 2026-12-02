with
    refund_lines as (
        select * from "build"."tpl_ecommerce_intermediate"."int_orders_base__calculate_refund_line_amounts"
    ),

    -- The order line mart leaves out test orders, so their refunds drop out below.
    order_lines as (
        select order_line_id, order_created_date, is_cancelled_order, is_sold_item
        from "build"."tpl_ecommerce_marts"."fct_orders_base__order_lines"
    ),

    -- A refund counts against the order it belongs to, whenever it is paid.
    refund_lines_with_orders as (
        select
            refund_lines.refund_line_id,
            refund_lines.refund_id,
            refund_lines.order_id,
            refund_lines.order_line_id,
            refund_lines.refund_created_timestamp,
            refund_lines.refund_created_date,
            refund_lines.refund_reason,
            refund_lines.refunded_quantity,
            refund_lines.refund_excl_vat_eur,
            order_lines.order_created_date,
            order_lines.is_cancelled_order,
            order_lines.is_sold_item
        from refund_lines
        inner join order_lines on refund_lines.order_line_id = order_lines.order_line_id
    ),

    final as (select * from refund_lines_with_orders)

select *
from final
