with
    orders as (
        select
            order_id,
            order_created_date,
            is_cancelled_order,
            transaction_fee_excl_vat_eur
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a mart.
        where not is_test_order
    ),

    deliveries as (
        select * from {{ ref("int_orders_base__calculate_order_deliveries") }}
    ),

    -- Only an order with a parcel costs shipping and packaging; every order pays
    -- the payment provider.
    order_costs_by_type as (
        select
            order_id,
            'shipping_out' as order_cost_type,
            shipping_cost_excl_vat_eur as order_cost_excl_vat_eur
        from deliveries
        union all
        select
            order_id,
            'packaging' as order_cost_type,
            packaging_cost_excl_vat_eur as order_cost_excl_vat_eur
        from deliveries
        union all
        select
            order_id,
            'payment_fees' as order_cost_type,
            transaction_fee_excl_vat_eur as order_cost_excl_vat_eur
        from orders
    ),

    order_costs_with_orders as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["order_costs_by_type.order_id", "order_costs_by_type.order_cost_type"]
                )
            }}
            as order_cost_sk,
            order_costs_by_type.order_id,
            orders.order_created_date,
            orders.is_cancelled_order,
            order_costs_by_type.order_cost_type,
            order_costs_by_type.order_cost_excl_vat_eur
        from order_costs_by_type
        inner join orders on order_costs_by_type.order_id = orders.order_id
    ),

    final as (select * from order_costs_with_orders)

select *
from final {{ order_by_date("order_created_date") }}
