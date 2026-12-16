select
    cast({{ adapter_id('awkward', "order_id") }} as varchar) as order_id,
    cast(order_number as bigint) as order_number,
    cast({{ adapter_id('awkward', "customer_id") }} as varchar) as customer_id,
    cast('2026-10-01 12:00:00' as timestamp) as order_created_timestamp,
    cast('2026-10-01' as date) as order_created_date,
    cast('2026-10-01 12:00:00' as timestamp) as order_updated_timestamp,
    cast(sales_channel as varchar) as sales_channel,
    cast(is_online as boolean) as is_online_shop_order,
    cast(
        {{ adapter_id('awkward', "case when not is_online then 'loc_unknown' end") }}
        as varchar
    ) as location_id,
    cast(case when is_online then 'invented' end as varchar) as landing_utm_source,
    cast(medium as varchar) as landing_utm_medium,
    cast(
        case when medium = 'CPC' then 'campaign_1' end as varchar
    ) as landing_utm_campaign,
    cast('EUR' as varchar) as currency_code,
    cast(case when is_online then 'DK' end as varchar) as shipping_country_code,
    cast(null as varchar) as shipping_city_id,
    cast(null as varchar) as shipping_city,
    cast(null as double precision) as shipping_latitude,
    cast(null as double precision) as shipping_longitude,
    cast('authorized' as varchar) as financial_status,
    cast('awaiting_pickup' as varchar) as fulfillment_status,
    cast(
        case
            when order_number = 4 then cast('2026-10-01 13:00:00' as timestamp)
        end as timestamp
    ) as order_cancelled_timestamp,
    cast(order_number = 4 as boolean) as is_cancelled_order,
    cast(
        case when order_number = 4 then 'changed_mind' end as varchar
    ) as cancellation_reason,
    cast(false as boolean) as is_test_order,
    cast(0 as decimal(18, 4)) as subtotal_incl_vat_eur,
    cast(0 as decimal(18, 4)) as discounts_incl_vat_eur,
    cast(0 as decimal(18, 4)) as shipping_price_incl_vat_eur,
    cast(0 as decimal(18, 4)) as vat_eur,
    cast(0 as decimal(18, 4)) as order_total_incl_vat_eur,
    cast(0 as decimal(18, 4)) as transaction_fee_excl_vat_eur,
    cast({{ channel_from_utm_medium("medium", "is_online") }} as varchar) as channel,
    cast(coalesce(medium = 'CPC', false) as boolean) as is_ad_order
from
    (
        values
            ('ord_1', 1, null, 'web', true, 'CPC'),
            ('ord_2', 2, 'customer_1', 'store', false, null),
            ('ord_3', 3, 'customer_1', 'web', true, 'newsletter2'),
            ('ord_4', 4, 'customer_1', 'web', true, null)
    ) as invented(order_id, order_number, customer_id, sales_channel, is_online, medium)
