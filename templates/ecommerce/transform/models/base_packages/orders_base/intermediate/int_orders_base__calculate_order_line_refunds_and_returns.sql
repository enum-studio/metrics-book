{%- set currency = amount_type() -%}
{%- set amount = amount_type(indent=20) -%}
with
    refund_lines as (
        select * from {{ ref("int_orders_base__calculate_refund_line_amounts") }}
    ),

    orders as (
        select order_id
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a model.
        where not is_test_order
    ),

    returns as (select * from {{ ref("stg_orders_base__returns") }}),

    -- Refunds and returns are summed per line before they are joined, so
    -- neither repeats the other.
    refunds_per_order_line as (
        select
            order_line_id,
            cast(sum(refunded_quantity) as bigint) as refunded_quantity,
            cast(
                sum(
                    case
                        when refund_reason = 'cancellation'
                        then refunded_quantity
                        else 0
                    end
                ) as bigint
            ) as unsent_quantity,
            cast(sum(refund_excl_vat_eur) as {{ currency }}) as refunds_excl_vat_eur
        from refund_lines
        group by 1
    ),

    -- Only a received return has come back; one on its way or rejected has not.
    returns_per_order_line as (
        select
            returns.order_line_id,
            cast(
                sum(
                    case
                        when returns.return_status = 'received'
                        then returns.returned_quantity
                        else 0
                    end
                ) as bigint
            ) as returned_quantity
        from returns
        inner join orders on returns.order_id = orders.order_id
        group by 1
    ),

    refunds_and_returns as (
        select
            coalesce(
                refunds_per_order_line.order_line_id,
                returns_per_order_line.order_line_id
            ) as order_line_id,
            coalesce(refunds_per_order_line.refunded_quantity, 0) as refunded_quantity,
            coalesce(refunds_per_order_line.unsent_quantity, 0) as unsent_quantity,
            -- A computed money column: the coalesce with 0 changes the type, so it
            -- is cast back to the contract's decimal(18, 4).
            cast(
                coalesce(refunds_per_order_line.refunds_excl_vat_eur, 0) as {{ amount }}
            ) as refunds_excl_vat_eur,
            coalesce(returns_per_order_line.returned_quantity, 0) as returned_quantity
        from refunds_per_order_line
        full outer join
            returns_per_order_line
            on refunds_per_order_line.order_line_id
            = returns_per_order_line.order_line_id
    ),

    final as (select * from refunds_and_returns)

select *
from final
