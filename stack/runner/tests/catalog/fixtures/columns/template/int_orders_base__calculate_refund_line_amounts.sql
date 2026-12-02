with
    refund_lines as (
        select *
        from "build"."tpl_ecommerce_staging"."stg_orders_base__sample_ecommerce_refund_lines"
    ),

    refunds as (select * from "build"."tpl_ecommerce_staging"."stg_orders_base__sample_ecommerce_refunds"),

    orders as (
        select order_id
        from "build"."tpl_ecommerce_staging"."stg_orders_base__sample_ecommerce_orders"
        -- No metric counts test orders, so they never enter a model.
        where not is_test_order
    ),

    refund_lines_with_refunds as (
        select
            refund_lines.refund_line_id,
            refunds.refund_id,
            refunds.order_id,
            refund_lines.order_line_id,
            refunds.refund_created_timestamp,
            refunds.refund_created_date,
            refunds.refund_reason,
            refund_lines.refunded_quantity,
            cast(
                refund_lines.refund_incl_vat_eur
                - refund_lines.refund_vat_eur as decimal(18, 4)
            ) as refund_excl_vat_eur
        from refund_lines
        inner join refunds on refund_lines.refund_dlt_id = refunds.refund_dlt_id
        inner join orders on refunds.order_id = orders.order_id
    ),

    final as (select * from refund_lines_with_refunds)

select *
from final
