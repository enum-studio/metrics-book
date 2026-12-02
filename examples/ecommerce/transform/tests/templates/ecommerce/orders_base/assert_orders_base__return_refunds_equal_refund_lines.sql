{{ config(tags=["template:ecommerce"]) }}

-- A line's return refunds are split over its returns that make a refund, so on
-- every line with such a return, the returns' refunded value sums to the line's
-- return refunds, to the cent. A return taking the whole line's refunds would
-- count them twice here.
with
    refunded_returns as (
        select order_line_id, sum(refunded_excl_vat_eur) as refunded_excl_vat_eur
        from {{ ref("fct_orders_base__returns") }}
        where return_status = 'received' and return_resolution = 'refund'
        group by 1
    ),

    return_refund_lines as (
        select order_line_id, sum(refund_excl_vat_eur) as refund_excl_vat_eur
        from {{ ref("fct_orders_base__refund_lines") }}
        where refund_reason = 'return'
        group by 1
    ),

    differences as (
        select
            refunded_returns.order_line_id,
            refunded_returns.refunded_excl_vat_eur,
            coalesce(
                return_refund_lines.refund_excl_vat_eur, 0
            ) as return_refund_excl_vat_eur
        from refunded_returns
        left join
            return_refund_lines
            on refunded_returns.order_line_id = return_refund_lines.order_line_id
        where
            abs(
                refunded_returns.refunded_excl_vat_eur
                - coalesce(return_refund_lines.refund_excl_vat_eur, 0)
            )
            >= 0.005
    )

select *
from differences
