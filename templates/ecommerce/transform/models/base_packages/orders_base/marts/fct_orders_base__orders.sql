{%- set currency = amount_type() -%}
with
    orders as (
        select *
        from {{ ref("stg_orders_base__orders") }}
        -- No metric counts test orders, so they never enter a mart.
        where not is_test_order
    ),

    first_orders as (select * from {{ ref("int_orders_base__find_first_orders") }}),

    deliveries as (
        select * from {{ ref("int_orders_base__calculate_order_deliveries") }}
    ),

    order_lines as (
        select order_id, vat_rate from {{ ref("stg_orders_base__order_lines") }}
    ),

    refunds as (
        select order_id, shipping_refund_incl_vat_eur
        from {{ ref("stg_orders_base__refunds") }}
    ),

    discount_codes as (
        select * from {{ ref("stg_orders_base__order_discount_codes") }}
    ),

    -- Every line of an order has the same VAT rate, the order's.
    order_vat_rates as (
        select order_id, max(vat_rate) as vat_rate from order_lines group by 1
    ),

    refunded_shipping as (
        select
            order_id, sum(shipping_refund_incl_vat_eur) as shipping_refund_incl_vat_eur
        from refunds
        group by 1
    ),

    shipping_amounts as (
        select
            orders.order_id,
            cast(
                orders.shipping_price_incl_vat_eur
                / (1 + order_vat_rates.vat_rate) as {{ currency }}
            ) as shipping_price_excl_vat_eur,
            cast(
                coalesce(refunded_shipping.shipping_refund_incl_vat_eur, 0)
                / (1 + order_vat_rates.vat_rate) as {{ currency }}
            ) as shipping_refunds_excl_vat_eur
        from orders
        left join order_vat_rates on orders.order_id = order_vat_rates.order_id
        left join refunded_shipping on orders.order_id = refunded_shipping.order_id
    ),

    orders_with_discount_codes as (select order_id from discount_codes group by 1),

    orders_with_customers_and_deliveries as (
        select
            orders.order_id,
            orders.order_number,
            orders.customer_id,
            -- Marketplace orders and many store orders have no customer, so they
            -- are neither first nor repeat orders.
            orders.customer_id is not null as is_identified_customer,
            orders.order_created_timestamp,
            orders.order_created_date,
            orders.sales_channel,
            orders.is_online_shop_order,
            orders.location_id,
            orders.channel,
            orders.landing_utm_source,
            orders.landing_utm_medium,
            orders.landing_utm_campaign,
            orders.is_ad_order,
            orders.shipping_country_code,
            orders.shipping_city_id,
            orders.financial_status,
            orders.fulfillment_status,
            orders.is_cancelled_order,
            orders.order_cancelled_timestamp,
            orders.cancellation_reason,
            -- Any code counts, free shipping included.
            orders_with_discount_codes.order_id is not null as has_discount_code,
            -- A cancelled order is never the first order, so it is never early either.
            coalesce(
                orders.order_id = first_orders.first_order_id, false
            ) as is_first_order,
            -- A customer is new until their first order that went ahead, so a
            -- cancelled order before it, or with none yet, is new too.
            case
                when orders.customer_id is null
                then 'unidentified'
                when
                    first_orders.first_order_id is null
                    or orders.order_id = first_orders.first_order_id
                    or orders.order_created_timestamp
                    < first_orders.customer_first_order_timestamp
                then 'new'
                else 'returning'
            end as customer_type,
            first_orders.customer_first_order_date,
            coalesce(
                not orders.is_cancelled_order
                and orders.order_created_date
                <
                {{ dbt.dateadd("month", 12, "first_orders.customer_first_order_date") }},
                false
            ) as is_early_order,
            coalesce(
                first_orders.customer_second_order_date
                <=
                {{ dbt.dateadd("day", 90, "first_orders.customer_first_order_date") }},
                false
            ) as is_repeat_customer,
            deliveries.time_to_ship_in_hours,
            coalesce(deliveries.is_delivered_order, false) as is_delivered_order,
            coalesce(deliveries.is_delivered_on_time, false) as is_delivered_on_time,
            deliveries.time_to_deliver_in_days,
            coalesce(deliveries.is_failed_delivery, false) as is_failed_delivery,
            case
                when deliveries.order_id is null
                then 'no_parcel'
                when deliveries.is_failed_delivery
                then 'failed'
                when deliveries.is_delivered_on_time
                then 'on_time'
                when deliveries.is_delivered_order
                then 'late'
                else 'on_the_way'
            end as delivery_status,
            shipping_amounts.shipping_price_excl_vat_eur,
            shipping_amounts.shipping_refunds_excl_vat_eur,
            -- Taken from the two cast amounts, so the three always add up.
            cast(
                shipping_amounts.shipping_price_excl_vat_eur
                - shipping_amounts.shipping_refunds_excl_vat_eur as {{ currency }}
            ) as shipping_revenue_excl_vat_eur,
            orders.order_total_incl_vat_eur,
            orders.transaction_fee_excl_vat_eur
        from orders
        left join first_orders on orders.customer_id = first_orders.customer_id
        left join deliveries on orders.order_id = deliveries.order_id
        left join shipping_amounts on orders.order_id = shipping_amounts.order_id
        left join
            orders_with_discount_codes
            on orders.order_id = orders_with_discount_codes.order_id
    ),

    final as (select * from orders_with_customers_and_deliveries)

select *
from final {{ order_by_date("order_created_date") }}
