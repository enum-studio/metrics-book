{%- set currency = amount_type() -%}
with
    orders as (
        select order_id, order_created_timestamp
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a model.
        where not is_test_order
    ),

    fulfillments as (select * from {{ ref("stg_orders_base__fulfillments") }}),

    -- An order is delivered when every parcel is, and on time when every parcel
    -- arrived on or before its promised day. One failed parcel fails the delivery.
    parcels_per_order as (
        select
            order_id,
            min(fulfillment_created_timestamp) as first_fulfillment_created_timestamp,
            max(
                fulfillment_delivered_timestamp
            ) as last_fulfillment_delivered_timestamp,
            {{ bool_and_of("delivery_status = 'delivered'") }} as is_delivered_order,
            {{ bool_or_of("delivery_status = 'failed'") }} as is_failed_delivery,
            {{ bool_and_of("\n                delivery_status = 'delivered'\n                and fulfillment_delivered_date <= fulfillment_promised_delivery_date\n            ") ~ " " -}}
            as is_delivered_on_time,
            cast(
                sum(shipping_cost_excl_vat_eur) as {{ currency }}
            ) as shipping_cost_excl_vat_eur,
            cast(
                sum(packaging_cost_excl_vat_eur) as {{ currency }}
            ) as packaging_cost_excl_vat_eur
        from fulfillments
        group by 1
    ),

    order_deliveries as (
        select
            orders.order_id,
            cast(
                {{
                    dbt.datediff(
                        "orders.order_created_timestamp",
                        "parcels_per_order.first_fulfillment_created_timestamp",
                        "second",
                    )
                }} as {{ double_type() }}
            )
            / 3600 as time_to_ship_in_hours,
            parcels_per_order.is_delivered_order,
            parcels_per_order.is_delivered_on_time,
            -- The customer has the order when its last parcel arrives.
            case
                when parcels_per_order.is_delivered_order
                then
                    cast(
                        {{
                            dbt.datediff(
                                "orders.order_created_timestamp",
                                "parcels_per_order.last_fulfillment_delivered_timestamp",
                                "second",
                            )
                        }}
                        as {{ double_type() }}
                    )
                    / 86400
            end as time_to_deliver_in_days,
            parcels_per_order.is_failed_delivery,
            parcels_per_order.shipping_cost_excl_vat_eur,
            parcels_per_order.packaging_cost_excl_vat_eur
        from orders
        inner join parcels_per_order on orders.order_id = parcels_per_order.order_id
    ),

    final as (select * from order_deliveries)

select *
from final
